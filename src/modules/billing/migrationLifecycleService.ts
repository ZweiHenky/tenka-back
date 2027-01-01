import { randomUUID } from 'node:crypto';
import { env } from '../../config/env';
import { prisma } from '../../config/database';
import type { BillingAuditAction, BillingEnvironment, Prisma, PrismaClient } from '../../generated/prisma/client';
import { AppError, NotFoundError } from '../../utils/errors';
import { configureRawQuerySchema } from '../../utils/rawDatabaseSchema';
import { acquireBillingAccountLock } from './service';
import { resolvePaidAccessShadowInTransaction } from './paidAccessShadow';
import { permitsPurchasedMigrationFallback } from './migrationFallbackPolicy';

export function currentBillingEnvironment(): BillingEnvironment {
  return env.APP_ENV === 'production' ? 'PRODUCTION' : 'PREVIEW';
}

async function audit(
  tx: Prisma.TransactionClient,
  input: {
    action: BillingAuditAction;
    migrationId: string;
    actorType: 'USER' | 'SYSTEM';
    actorUserIdSnapshot: string;
    requestId: string;
    reason?: string;
    metadata?: Prisma.InputJsonObject;
  },
) {
  await tx.billingAuditLog.create({
    data: {
      action: input.action,
      actorType: input.actorType,
      actorUserId: input.actorType === 'USER' ? input.actorUserIdSnapshot : undefined,
      actorUserIdSnapshot: input.actorUserIdSnapshot,
      targetType: 'BillingMigrationAccess',
      targetId: input.migrationId,
      requestId: input.requestId,
      reason: input.reason,
      metadataRedacted: input.metadata ?? {},
    },
  });
}

export async function selectMigrationFreeDivision(input: {
  userId: string;
  divisionIdSnapshot: string;
  requestId: string;
}, client: PrismaClient = prisma) {
  return client.$transaction(async (tx) => {
    await configureRawQuerySchema(tx);
    const account = await tx.billingAccount.findUnique({ where: { userId: input.userId }, select: { id: true } });
    if (!account) throw new NotFoundError('Cuenta de billing');
    await acquireBillingAccountLock(tx, account.id);
    const migration = await tx.billingMigrationAccess.findUnique({
      where: { billingAccountId: account.id },
      include: { divisions: { where: { divisionIdSnapshot: input.divisionIdSnapshot }, select: { divisionId: true } } },
    });
    if (!migration || !['SELECTION_REQUIRED', 'SELECTED', 'PURCHASED'].includes(migration.status)) {
      throw new AppError(409, 'La selección migratoria no está disponible', 'BILLING_MIGRATION_SELECTION_UNAVAILABLE');
    }
    const [{ now }] = await tx.$queryRaw<Array<{ now: Date }>>`SELECT NOW() AS now`;
    const pause = await tx.billingOperationalPause.findFirst({
      where: { environment: currentBillingEnvironment(), endedAt: null }, select: { startedAt: true },
    });
    const paused = pause && migration.deadline && migration.activatedAt
      && pause.startedAt < migration.deadline && now >= migration.activatedAt;
    if (!migration.deadline || migration.appliedAt || (migration.deadline <= now && !paused)) {
      throw new AppError(409, 'El plazo para elegir tu división gratuita terminó', 'BILLING_MIGRATION_SELECTION_UNAVAILABLE');
    }
    const captured = migration.divisions[0];
    if (!captured?.divisionId) throw new AppError(422, 'La división seleccionada ya no está disponible', 'BILLING_MIGRATION_DIVISION_INVALID');
    const live = await tx.division.findFirst({
      where: { id: captured.divisionId, liga: { userId: input.userId } },
      select: { id: true },
    });
    if (!live) throw new AppError(422, 'La división seleccionada ya no pertenece a la cuenta', 'BILLING_MIGRATION_DIVISION_INVALID');
    if (migration.selectedFreeDivisionIdSnapshot === input.divisionIdSnapshot) {
      const { divisions: _divisions, ...migrationRecord } = migration;
      return migrationRecord;
    }
    const updated = await tx.billingMigrationAccess.update({
      where: { id: migration.id },
      data: {
        selectedFreeDivisionIdSnapshot: input.divisionIdSnapshot,
        ...(migration.status === 'SELECTION_REQUIRED' ? { status: 'SELECTED' as const } : {}),
      },
    });
    await audit(tx, {
      action: 'BILLING_MIGRATION_FREE_DIVISION_SELECTED', migrationId: migration.id,
      actorType: 'USER', actorUserIdSnapshot: input.userId, requestId: input.requestId,
      metadata: { selected: true, changed: migration.selectedFreeDivisionIdSnapshot !== null },
    });
    return updated;
  }, { isolationLevel: 'Serializable', maxWait: 5_000, timeout: 30_000 });
}

export async function markMigrationPurchasedInTransaction(
  tx: Prisma.TransactionClient,
  billingAccountId: string,
  requestId = randomUUID(),
): Promise<void> {
  const migration = await tx.billingMigrationAccess.findUnique({ where: { billingAccountId }, select: { id: true, status: true } });
  if (!migration || !['SELECTION_REQUIRED', 'SELECTED'].includes(migration.status)) return;
  await tx.billingMigrationAccess.update({ where: { id: migration.id }, data: { status: 'PURCHASED' } });
  await audit(tx, {
    action: 'BILLING_MIGRATION_PURCHASED', migrationId: migration.id,
    actorType: 'SYSTEM', actorUserIdSnapshot: 'billing-materialization', requestId,
    metadata: { paidAccessMaterialized: true },
  });
}

export async function applyExpiredBillingMigrationInTransaction(
  tx: Prisma.TransactionClient,
  input: { migrationId: string; now: Date },
): Promise<boolean> {
  const migration = await tx.billingMigrationAccess.findUnique({
    where: { id: input.migrationId },
    include: {
      billingAccount: { select: { id: true, userId: true } },
      divisions: { orderBy: [{ divisionCreatedAtSnapshot: 'asc' }, { divisionIdSnapshot: 'asc' }] },
    },
  });
  if (!migration || ['PREPARED', 'APPLIED', 'REPLACED'].includes(migration.status)
    || !migration.deadline || migration.deadline > input.now) return false;
  const openPause = await tx.billingOperationalPause.findFirst({
    where: { environment: currentBillingEnvironment(), endedAt: null }, select: { id: true },
  });
  if (openPause) return false;

  const paid = await resolvePaidAccessShadowInTransaction(migration.billingAccountId, tx);
  if (paid.state === 'BLOCKED') {
    throw new AppError(409, 'La evidencia de billing no permite finalizar la transición', 'BILLING_EVIDENCE_INVALID');
  }
  let grantCreated = false;
  if (paid.state !== 'PAID' && paid.state !== 'LOCAL_GRACE' && migration.billingAccount.userId) {
    const ordered = migration.selectedFreeDivisionIdSnapshot
      ? [...migration.divisions].sort((left, right) => Number(right.divisionIdSnapshot === migration.selectedFreeDivisionIdSnapshot)
        - Number(left.divisionIdSnapshot === migration.selectedFreeDivisionIdSnapshot))
      : migration.divisions;
    for (const snapshot of ordered) {
      if (!snapshot.divisionId) continue;
      const division = await tx.division.findFirst({
        where: { id: snapshot.divisionId, liga: { userId: migration.billingAccount.userId } },
        select: { id: true, nombre: true, liga: { select: { id: true, nombre: true } } },
      });
      if (!division) continue;
      const activeGrant = await tx.freeManagementGrant.findFirst({
        where: { billingAccountId: migration.billingAccountId, endedAt: null },
      });
      const replaceFallback = activeGrant && snapshot.divisionIdSnapshot === migration.selectedFreeDivisionIdSnapshot
        && activeGrant.divisionIdSnapshot !== snapshot.divisionIdSnapshot
        && permitsPurchasedMigrationFallback({
          migrationStatus: migration.status, activatedAt: migration.activatedAt, now: input.now, paid,
          capturedDivisionIds: new Set(migration.divisions.flatMap(({ divisionId }) => divisionId ? [divisionId] : [])),
          grant: activeGrant,
        });
      if (replaceFallback) {
        await tx.freeManagementGrant.update({
          where: { id: activeGrant.id },
          data: { endedAt: input.now, endReason: 'MIGRATION_SELECTION_REPLACED' },
        });
      }
      if (!activeGrant || replaceFallback) {
        await tx.freeManagementGrant.create({
          data: {
            userId: migration.billingAccount.userId,
            billingAccountId: migration.billingAccountId,
            divisionId: division.id,
            divisionIdSnapshot: snapshot.divisionIdSnapshot,
            divisionNameSnapshot: division.nombre,
            leagueId: division.liga.id,
            leagueIdSnapshot: division.liga.id,
            leagueNameSnapshot: division.liga.nombre,
            source: snapshot.divisionIdSnapshot === migration.selectedFreeDivisionIdSnapshot
              ? 'MIGRATION_SELECTION' : 'MIGRATION_FALLBACK',
            grantedAt: input.now,
            sourceBillingMigrationAccessId: migration.id,
          },
        });
        grantCreated = true;
      }
      break;
    }
  }
  await tx.billingMigrationAccess.update({
    where: { id: migration.id }, data: { status: 'APPLIED', appliedAt: input.now },
  });
  await audit(tx, {
    action: 'BILLING_MIGRATION_APPLIED', migrationId: migration.id,
    actorType: 'SYSTEM', actorUserIdSnapshot: 'billing-migration-expiry', requestId: randomUUID(),
    metadata: { grantCreated, paidAtDeadline: paid.state === 'PAID' || paid.state === 'LOCAL_GRACE' },
  });
  return true;
}
