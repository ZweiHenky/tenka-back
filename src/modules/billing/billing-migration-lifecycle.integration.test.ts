import { afterEach, describe, expect, test } from 'vitest';
import { prisma } from '../../config/database';
import { truncateIntegrationBillingData } from '../../test/integration/cleanup';
import { ensureBillingAccount, getBillingState } from './service';
import { env } from '../../config/env';
import { createPaidExpirationFreeGrantInTransaction } from './localGraceService';
import {
  applyExpiredBillingMigrationInTransaction,
  markMigrationPurchasedInTransaction,
  selectMigrationFreeDivision,
} from './migrationLifecycleService';
import { processBillingMigrationExpirations } from './billingMigrationExpiryWorker';
import { resolveDivisionAccessShadowInTransaction } from './resourceAccessShadow';
import { setAdminBillingOperationalControl } from './operationalControlService';
import { ligaService } from '../liga/service';
import { divisionService } from '../division/service';

const PREFIX = 'it-billing-migration-lifecycle';
const USER_ID = `${PREFIX}-user`;
const DIVISION_IDS = [`${PREFIX}-division-a`, `${PREFIX}-division-b`];

async function cleanup() {
  const openPause = await prisma.billingOperationalPause.findFirst({
    where: { environment: 'PREVIEW', endedAt: null }, select: { id: true, startedAt: true },
  });
  if (openPause) {
    await prisma.billingOperationalPause.update({
      where: { id: openPause.id },
      data: { endedAt: new Date(openPause.startedAt.getTime() + 1), endedByAdminId: `${PREFIX}-cleanup` },
    });
  }
  await prisma.billingOperationalControl.update({
    where: { environment: 'PREVIEW' },
    data: { mode: 'PURCHASES_PAUSED', reason: 'Integration cleanup', version: { increment: 1 } },
  });
  await prisma.$transaction((tx) => truncateIntegrationBillingData(tx));
  await prisma.division.deleteMany({ where: { id: { in: DIVISION_IDS } } });
  await prisma.liga.deleteMany({ where: { userId: USER_ID } });
  await prisma.ubicacion.deleteMany({ where: { id: `${PREFIX}-location` } });
  await prisma.categoria.deleteMany({ where: { id: `${PREFIX}-category` } });
  await prisma.tipo.deleteMany({ where: { id: `${PREFIX}-type` } });
  await prisma.estadoLiga.deleteMany({ where: { id: `${PREFIX}-status` } });
  await prisma.tipoCompetencia.deleteMany({ where: { id: `${PREFIX}-competition` } });
  await prisma.user.deleteMany({ where: { id: USER_ID } });
}

afterEach(cleanup);

async function setupPreparedMigration(suffix = '') {
  const existingPause = await prisma.billingOperationalPause.findFirst({
    where: { environment: 'PREVIEW', endedAt: null }, select: { id: true, startedAt: true },
  });
  if (existingPause) {
    await prisma.billingOperationalPause.update({
      where: { id: existingPause.id },
      data: { endedAt: new Date(existingPause.startedAt.getTime() + 1), endedByAdminId: `${PREFIX}-setup` },
    });
  }
  await prisma.user.create({ data: { id: USER_ID, email: `${USER_ID}@example.test`, rol: 'LIGA' } });
  const account = await prisma.$transaction((tx) => ensureBillingAccount(tx, USER_ID));
  await prisma.ubicacion.create({
    data: { id: `${PREFIX}-location`, lat: 0, lng: 0, nombreCompleto: 'Test', estado: 'Test', municipio: 'Test', timeZone: 'UTC' },
  });
  await prisma.liga.create({
    data: {
      id: `${PREFIX}-league`, nombre: 'Liga migration lifecycle', nombreNormalizado: PREFIX,
      descripcion: 'Test', userId: USER_ID, ubicacionId: `${PREFIX}-location`,
    },
  });
  await Promise.all([
    prisma.categoria.create({ data: { id: `${PREFIX}-category`, nombre: 'Migration lifecycle' } }),
    prisma.tipo.create({ data: { id: `${PREFIX}-type`, nombre: 'Migration lifecycle' } }),
    prisma.estadoLiga.create({ data: { id: `${PREFIX}-status`, nombre: 'Migration lifecycle', codigo: 'EN_CURSO' } }),
    prisma.tipoCompetencia.create({ data: { id: `${PREFIX}-competition`, nombre: 'Migration lifecycle', codigo: 'LIGA_Y_ELIMINATORIAS' } }),
  ]);
  for (const [index, id] of DIVISION_IDS.entries()) {
    await prisma.division.create({
      data: {
        id, nombre: `Division migration ${index + 1}`, maxEquipos: 8,
        ligaId: `${PREFIX}-league`, categoriaId: `${PREFIX}-category`, tipoId: `${PREFIX}-type`,
        estadoLigaId: `${PREFIX}-status`, tipoCompetenciaId: `${PREFIX}-competition`,
      },
    });
  }
  const divisions = await prisma.division.findMany({
    where: { id: { in: DIVISION_IDS } }, orderBy: { createdAt: 'asc' },
    select: { id: true, createdAt: true, ligaId: true },
  });
  const migration = await prisma.billingMigrationAccess.create({
    data: {
      id: `${PREFIX}-access${suffix ? `-${suffix}` : ''}`, billingAccountId: account.id, status: 'PREPARED',
      preparedAt: new Date(), preparedDivisionCount: divisions.length,
      divisions: {
        create: divisions.map((division, index) => ({
          id: `${PREFIX}-snapshot-${index}`, divisionId: division.id,
          divisionIdSnapshot: division.id, divisionCreatedAtSnapshot: division.createdAt,
          leagueIdSnapshot: division.ligaId,
        })),
      },
    },
  });
  await prisma.billingOperationalControl.update({
    where: { environment: 'PREVIEW' },
    data: { mode: 'ENABLED', reason: 'Integration activation', version: { increment: 1 } },
  });
  return { account, migration };
}

async function activateMigrationFixture(input: {
  billingAccountId: string;
  actor: { userId: string; requestId: string };
  reason: string;
}) {
  return prisma.$transaction(async (tx) => {
    const migration = await tx.billingMigrationAccess.findUniqueOrThrow({ where: { billingAccountId: input.billingAccountId } });
    if (migration.status !== 'PREPARED') return migration;
    const [{ now }] = await tx.$queryRaw<Array<{ now: Date }>>`SELECT NOW() AS now`;
    const activated = await tx.billingMigrationAccess.update({
      where: { id: migration.id },
      data: {
        status: 'SELECTION_REQUIRED', startedAt: now, activatedAt: now,
        deadline: new Date(now.getTime() + 30 * 86_400_000),
      },
    });
    await tx.billingAuditLog.create({
      data: {
        action: 'BILLING_MIGRATION_ACTIVATED', actorType: 'USER',
        actorUserId: input.actor.userId, actorUserIdSnapshot: input.actor.userId,
        targetType: 'BillingMigrationAccess', targetId: migration.id,
        requestId: input.actor.requestId, reason: input.reason,
        metadataRedacted: { migrationDays: 30, capturedDivisions: migration.preparedDivisionCount },
      },
    });
    return activated;
  });
}

async function createActivePaidPeriod(billingAccountId: string) {
  const chain = await prisma.billingProviderSubscriptionChain.create({
    data: {
      id: `${PREFIX}-chain`, billingAccountId, store: 'GOOGLE',
      providerChainReference: `${PREFIX}-chain-reference`,
    },
  });
  const subscription = await prisma.billingProviderSubscription.create({
    data: {
      id: `${PREFIX}-subscription`, providerSubscriptionChainId: chain.id,
      store: 'GOOGLE', storeEnvironment: 'SANDBOX', providerSubscriptionKey: `${PREFIX}-subscription-key`,
      providerStatus: 'ACTIVE', providerStatusUpdatedAt: new Date('2026-01-01T00:00:00Z'),
      entitlementActive: true, providerAccessEndsAt: new Date('2099-01-01T00:00:00Z'), willRenew: true,
      currentLogicalProductId: 'tenka_capacity_2', currentStoreProductId: 'tenka_capacity_2',
      currentBasePlanId: 'monthly', currentCapacity: 2, currentBillingInterval: 'MONTHLY',
      ownershipType: 'PURCHASED',
    },
  });
  const transaction = await prisma.billingTransaction.create({
    data: {
      id: `${PREFIX}-transaction`, billingAccountId, providerSubscriptionId: subscription.id,
      store: 'GOOGLE', storeEnvironment: 'SANDBOX', providerTransactionId: `${PREFIX}-provider-transaction`,
      eventType: 'INITIAL_PURCHASE', logicalProductId: 'tenka_capacity_2', storeProductId: 'tenka_capacity_2',
      basePlanId: 'monthly', capacity: 2, billingInterval: 'MONTHLY', purchasedAt: new Date('2026-01-01T00:00:00Z'),
    },
  });
  const providerPeriod = await prisma.billingProviderPeriod.create({
    data: {
      id: `${PREFIX}-provider-period`, billingAccountId, providerSubscriptionId: subscription.id,
      billingTransactionId: transaction.id, store: 'GOOGLE', storeEnvironment: 'SANDBOX',
      providerPeriodKey: `${PREFIX}-provider-period-key`, dedupeKey: `${PREFIX}-provider-period-dedupe`,
      logicalProductId: 'tenka_capacity_2', storeProductId: 'tenka_capacity_2', basePlanId: 'monthly',
      capacity: 2, billingInterval: 'MONTHLY', providerPeriodStart: new Date('2026-01-01T00:00:00Z'),
      providerPeriodEnd: new Date('2099-01-01T00:00:00Z'), providerStatus: 'ACTIVE', entitlementActive: true,
    },
  });
  return prisma.billingPeriod.create({
    data: {
      id: `${PREFIX}-period`, billingAccountId, materializationKey: `${PREFIX}-materialization`,
      logicalProductIdSnapshot: 'tenka_capacity_2', capacityAtStart: 2, billingIntervalAtStart: 'MONTHLY',
      effectiveStart: new Date('2026-01-01T00:00:00Z'), effectiveEnd: new Date('2099-01-01T00:00:00Z'),
      providerStartedAt: new Date('2026-01-01T00:00:00Z'), primaryProviderPeriodId: providerPeriod.id,
      enforcedAt: new Date('2026-01-01T00:00:00Z'),
      providerSources: { create: { billingProviderPeriodId: providerPeriod.id, isPrimary: true } },
      assignments: {
        create: {
          slotNumber: 1, divisionId: DIVISION_IDS[0], divisionIdSnapshot: DIVISION_IDS[0],
          divisionNameSnapshot: 'Division migration 1', leagueIdSnapshot: `${PREFIX}-league`,
          leagueNameSnapshot: 'Liga migration lifecycle', ownerUserIdSnapshot: USER_ID,
          assignedAt: new Date('2026-01-01T00:00:00Z'), assignmentSource: 'DIRECT',
        },
      },
    },
  });
}

describe('billing migration lifecycle', () => {
  test('preserves the purchased migration overlay and free fallback after paid expiry, without extending its deadline', async () => {
    const originalEnforcement = env.BILLING_RESOURCE_ACCESS_ENFORCEMENT_ENABLED;
    env.BILLING_RESOURCE_ACCESS_ENFORCEMENT_ENABLED = true;
    try {
      const { account } = await setupPreparedMigration('paid-expiry-fallback');
      const migration = await activateMigrationFixture({
        billingAccountId: account.id, actor: { userId: `${PREFIX}-admin`, requestId: `${PREFIX}-fallback-activation` },
        reason: 'Integration purchased migration fallback',
      });
      const period = await createActivePaidPeriod(account.id);
      await prisma.$transaction((tx) => markMigrationPurchasedInTransaction(tx, account.id));
      const [{ now }] = await prisma.$queryRaw<Array<{ now: Date }>>`SELECT date_trunc('milliseconds', NOW()) AS now`;
      await prisma.billingPeriod.update({ where: { id: period.id }, data: { endedEarlyAt: now, endReason: 'PROVIDER_CORRECTION' } });
      await prisma.billingProviderSubscription.update({ where: { id: `${PREFIX}-subscription` }, data: {
        providerStatus: 'EXPIRED', entitlementActive: false, providerAccessEndsAt: now,
      } });
      await prisma.$transaction((tx) => createPaidExpirationFreeGrantInTransaction(tx, {
        billingAccountId: account.id, sourceBillingPeriodId: period.id, eligibleAt: now, grantedAt: now,
      }));
      await selectMigrationFreeDivision({
        userId: USER_ID, divisionIdSnapshot: DIVISION_IDS[0], requestId: `${PREFIX}-fallback-select-first`,
      });
      await selectMigrationFreeDivision({
        userId: USER_ID, divisionIdSnapshot: DIVISION_IDS[1], requestId: `${PREFIX}-fallback-change-choice`,
      });
      const state = await getBillingState(USER_ID, prisma);
      expect(state).toMatchObject({ effectiveAccess: 'MIGRATION', effectiveCapacity: 3,
        migrationOverlayActive: true, migrationDeadline: migration.deadline,
        freeManagementGrant: { divisionId: DIVISION_IDS[0] },
      });
      const decision = await prisma.$transaction((tx) => resolveDivisionAccessShadowInTransaction(tx, { divisionId: DIVISION_IDS[1] }));
      expect(decision).toMatchObject({ access: 'FULL', reason: 'MIGRATION', migrationDeadline: migration.deadline });
      expect(await prisma.freeManagementGrant.count({ where: { billingAccountId: account.id, endedAt: null } })).toBe(1);

      const expiryTime = new Date(migration.deadline!.getTime() + 1);
      await prisma.$transaction((tx) => applyExpiredBillingMigrationInTransaction(tx, { migrationId: migration.id, now: expiryTime }));
      await expect(getBillingState(USER_ID, prisma)).resolves.toMatchObject({ effectiveAccess: 'FREE', effectiveCapacity: 3 });
      expect(await prisma.freeManagementGrant.count({ where: { billingAccountId: account.id, endedAt: null } })).toBe(1);
      expect(await prisma.freeManagementGrant.findFirst({ where: { billingAccountId: account.id, endedAt: null } }))
        .toMatchObject({ divisionIdSnapshot: DIVISION_IDS[1], source: 'MIGRATION_SELECTION' });
      expect(await prisma.freeManagementGrant.findFirst({ where: { billingAccountId: account.id, source: 'PAID_EXPIRATION' } }))
        .toMatchObject({ endReason: 'MIGRATION_SELECTION_REPLACED', endedAt: expiryTime });
      await expect(selectMigrationFreeDivision({
        userId: USER_ID, divisionIdSnapshot: DIVISION_IDS[0], requestId: `${PREFIX}-closed-choice`,
      })).rejects.toMatchObject({ code: 'BILLING_MIGRATION_SELECTION_UNAVAILABLE' });
      await expect(prisma.billingMigrationAccess.update({
        where: { id: migration.id }, data: { selectedFreeDivisionIdSnapshot: DIVISION_IDS[0] },
      })).rejects.toThrow('free selection is closed');
      await expect(prisma.$transaction((tx) => applyExpiredBillingMigrationInTransaction(tx, { migrationId: migration.id, now: expiryTime })))
        .resolves.toBe(false);
      expect(await prisma.billingMigrationAccess.findUniqueOrThrow({ where: { id: migration.id } }))
        .toMatchObject({ status: 'APPLIED', deadline: migration.deadline });
    } finally {
      env.BILLING_RESOURCE_ACCESS_ENFORCEMENT_ENABLED = originalEnforcement;
    }
  }, 30_000);

  test('activates atomically, exposes MIGRATION and preserves an explicit selection', async () => {
    const { account } = await setupPreparedMigration();
    const activated = await activateMigrationFixture({
      billingAccountId: account.id, reason: 'Approve integration migration activation',
      actor: { userId: `${PREFIX}-admin`, requestId: `${PREFIX}-activate` },
    });
    expect(activated.status).toBe('SELECTION_REQUIRED');
    expect(activated.startedAt).toEqual(activated.activatedAt);
    expect(activated.deadline!.getTime() - activated.startedAt!.getTime()).toBe(30 * 86_400_000);
    await expect(activateMigrationFixture({
      billingAccountId: account.id, reason: 'Retry approved integration migration activation',
      actor: { userId: `${PREFIX}-admin`, requestId: `${PREFIX}-activate-retry` },
    })).resolves.toEqual(activated);
    await expect(prisma.billingAuditLog.count({
      where: { action: 'BILLING_MIGRATION_ACTIVATED', requestId: `${PREFIX}-activate` },
    })).resolves.toBe(1);

    const decision = await prisma.$transaction((tx) => resolveDivisionAccessShadowInTransaction(
      tx,
      { divisionId: DIVISION_IDS[1], actor: { id: USER_ID, rol: 'LIGA' } },
    ));
    expect(decision).toMatchObject({
      access: 'FULL', reason: 'MIGRATION', basis: 'MIGRATION',
      migrationOverlayActive: true,
    });

    await selectMigrationFreeDivision({
      userId: USER_ID, divisionIdSnapshot: DIVISION_IDS[1], requestId: `${PREFIX}-select`,
    });
    const selectionRetry = await selectMigrationFreeDivision({
      userId: USER_ID, divisionIdSnapshot: DIVISION_IDS[1], requestId: `${PREFIX}-select-retry`,
    });
    expect(selectionRetry).toMatchObject({ status: 'SELECTED', selectedFreeDivisionIdSnapshot: DIVISION_IDS[1] });
    expect(selectionRetry).not.toHaveProperty('divisions');
    await expect(selectMigrationFreeDivision({
      userId: USER_ID, divisionIdSnapshot: DIVISION_IDS[0], requestId: `${PREFIX}-select-conflict`,
    })).resolves.toMatchObject({ status: 'SELECTED', selectedFreeDivisionIdSnapshot: DIVISION_IDS[0], deadline: activated.deadline });
    expect(await prisma.billingAuditLog.count({ where: { action: 'BILLING_MIGRATION_FREE_DIVISION_SELECTED', targetId: activated.id } })).toBe(2);
    await expect(selectMigrationFreeDivision({
      userId: USER_ID, divisionIdSnapshot: 'not-captured', requestId: `${PREFIX}-select-outside-inventory`,
    })).rejects.toMatchObject({ code: 'BILLING_MIGRATION_DIVISION_INVALID' });
  }, 30_000);

  test('rejects overdue choices and a late pause, but allows an eligible pause without extending the deadline', async () => {
    const { account, migration } = await setupPreparedMigration('overdue-choice');
    const [{ now }] = await prisma.$queryRaw<Array<{ now: Date }>>`SELECT NOW() AS now`;
    const deadline = new Date(now.getTime() - 86_400_000);
    const activatedAt = new Date(deadline.getTime() - 30 * 86_400_000);
    await prisma.billingMigrationAccess.update({ where: { id: migration.id }, data: {
      status: 'SELECTION_REQUIRED', startedAt: activatedAt, activatedAt, deadline,
    } });
    const select = () => selectMigrationFreeDivision({ userId: USER_ID, divisionIdSnapshot: DIVISION_IDS[1], requestId: `${PREFIX}-overdue` });
    await expect(select()).rejects.toMatchObject({ code: 'BILLING_MIGRATION_SELECTION_UNAVAILABLE' });
    const pause = await prisma.billingOperationalPause.create({ data: {
      id: `${PREFIX}-late-choice-pause`, environment: 'PREVIEW', startedAt: now, startedByAdminId: `${PREFIX}-admin`, reason: 'Late integration pause',
    } });
    await expect(select()).rejects.toMatchObject({ code: 'BILLING_MIGRATION_SELECTION_UNAVAILABLE' });
    await prisma.billingOperationalPause.update({ where: { id: pause.id }, data: { endedAt: new Date(now.getTime() + 1), endedByAdminId: `${PREFIX}-admin` } });
    await prisma.billingOperationalPause.create({ data: {
      id: `${PREFIX}-eligible-choice-pause`, environment: 'PREVIEW', startedAt: new Date(deadline.getTime() - 1_000), startedByAdminId: `${PREFIX}-admin`, reason: 'Eligible integration pause',
    } });
    await expect(select()).resolves.toMatchObject({ status: 'SELECTED', deadline });
    expect(await prisma.freeManagementGrant.count({ where: { billingAccountId: account.id } })).toBe(0);
  }, 30_000);

  test('replays an activated migration while operational billing is paused', async () => {
    const { account } = await setupPreparedMigration();
    const activated = await activateMigrationFixture({
      billingAccountId: account.id, reason: 'Approve replay integration migration',
      actor: { userId: `${PREFIX}-admin`, requestId: `${PREFIX}-activate-before-pause` },
    });
    const control = await prisma.billingOperationalControl.findUniqueOrThrow({ where: { environment: 'PREVIEW' } });
    await setAdminBillingOperationalControl({
      control: { mode: 'PURCHASES_PAUSED', reason: 'Pause before activation replay', expectedVersion: control.version },
      idempotencyKey: `${PREFIX}-pause-before-replay`,
      actor: { userId: `${PREFIX}-admin`, requestId: `${PREFIX}-pause-before-replay-request` },
    });
    await expect(activateMigrationFixture({
      billingAccountId: account.id, reason: 'Replay approved integration migration',
      actor: { userId: `${PREFIX}-admin`, requestId: `${PREFIX}-activate-during-pause` },
    })).resolves.toEqual(activated);
    await expect(prisma.billingAuditLog.count({
      where: { action: 'BILLING_MIGRATION_ACTIVATED', requestId: `${PREFIX}-activate-before-pause` },
    })).resolves.toBe(1);
  }, 30_000);

  test('keeps the overlay active during a pause and extends the deadline once on resume', async () => {
    const { account } = await setupPreparedMigration();
    const activated = await activateMigrationFixture({
      billingAccountId: account.id, reason: 'Approve integration migration activation',
      actor: { userId: `${PREFIX}-admin`, requestId: `${PREFIX}-activate-pause` },
    });
    const control = await prisma.billingOperationalControl.findUniqueOrThrow({ where: { environment: 'PREVIEW' } });
    await setAdminBillingOperationalControl({
      control: { mode: 'PURCHASES_PAUSED', reason: 'Pause migration integration test', expectedVersion: control.version },
      idempotencyKey: `${PREFIX}-pause`, actor: { userId: `${PREFIX}-admin`, requestId: `${PREFIX}-pause-request` },
    });
    const paused = await prisma.$transaction((tx) => resolveDivisionAccessShadowInTransaction(
      tx,
      { divisionId: DIVISION_IDS[0], actor: { id: USER_ID, rol: 'LIGA' } },
    ));
    expect(paused).toMatchObject({ access: 'FULL', reason: 'MIGRATION', migrationPaused: true });

    await new Promise((resolve) => setTimeout(resolve, 1_100));
    const pausedControl = await prisma.billingOperationalControl.findUniqueOrThrow({ where: { environment: 'PREVIEW' } });
    await setAdminBillingOperationalControl({
      control: { mode: 'ENABLED', reason: 'Resume migration integration test', expectedVersion: pausedControl.version },
      idempotencyKey: `${PREFIX}-resume`, actor: { userId: `${PREFIX}-admin`, requestId: `${PREFIX}-resume-request` },
    });
    const resumed = await prisma.billingMigrationAccess.findUniqueOrThrow({ where: { id: activated.id } });
    const application = await prisma.billingMigrationPauseApplication.findUniqueOrThrow({
      where: {
        billingMigrationAccessId_billingOperationalPauseId: {
          billingMigrationAccessId: activated.id,
          billingOperationalPauseId: (await prisma.billingOperationalPause.findFirstOrThrow({
            where: { environment: 'PREVIEW' }, orderBy: { startedAt: 'desc' }, select: { id: true },
          })).id,
        },
      },
    });
    expect(application.extensionMilliseconds).not.toBeNull();
    expect(resumed.deadline!.getTime() - activated.deadline!.getTime())
      .toBe(Number(application.extensionMilliseconds));
  }, 30_000);

  test('does not revive or extend an already expired migration when a later pause opens', async () => {
    const { account, migration } = await setupPreparedMigration();
    const now = new Date();
    await prisma.billingMigrationAccess.update({
      where: { id: migration.id },
      data: {
        status: 'SELECTION_REQUIRED', startedAt: new Date(now.getTime() - 31 * 86_400_000),
        activatedAt: new Date(now.getTime() - 31 * 86_400_000), deadline: new Date(now.getTime() - 60_000),
      },
    });
    const control = await prisma.billingOperationalControl.findUniqueOrThrow({ where: { environment: 'PREVIEW' } });
    await setAdminBillingOperationalControl({
      control: { mode: 'PURCHASES_PAUSED', reason: 'Pause after migration deadline', expectedVersion: control.version },
      idempotencyKey: `${PREFIX}-late-pause`, actor: { userId: `${PREFIX}-admin`, requestId: `${PREFIX}-late-pause-request` },
    });
    const decision = await prisma.$transaction((tx) => resolveDivisionAccessShadowInTransaction(
      tx, { divisionId: DIVISION_IDS[0], actor: { id: USER_ID, rol: 'LIGA' } },
    ));
    expect(decision).toMatchObject({ migrationOverlayActive: false, migrationPaused: false });

    const pausedControl = await prisma.billingOperationalControl.findUniqueOrThrow({ where: { environment: 'PREVIEW' } });
    await setAdminBillingOperationalControl({
      control: { mode: 'ENABLED', reason: 'Resume after migration deadline', expectedVersion: pausedControl.version },
      idempotencyKey: `${PREFIX}-late-resume`, actor: { userId: `${PREFIX}-admin`, requestId: `${PREFIX}-late-resume-request` },
    });
    await expect(prisma.billingMigrationPauseApplication.count({
      where: { billingMigrationAccessId: migration.id },
    })).resolves.toBe(0);
    await expect(prisma.billingMigrationAccess.findUniqueOrThrow({ where: { billingAccountId: account.id } }))
      .resolves.toMatchObject({ deadline: new Date(now.getTime() - 60_000) });
  }, 30_000);

  test('enforces one league and three free divisions throughout historical migration states', async () => {
    const { account, migration } = await setupPreparedMigration();
    await activateMigrationFixture({
      billingAccountId: account.id, reason: 'Approve creation blocking integration migration',
      actor: { userId: `${PREFIX}-admin`, requestId: `${PREFIX}-activate-creation-block` },
    });
    const actor = { id: USER_ID, email: `${USER_ID}@example.test`, rol: 'LIGA' as const };
    for (const status of ['SELECTION_REQUIRED', 'SELECTED', 'PURCHASED'] as const) {
      if (status === 'SELECTED') {
        await prisma.billingMigrationAccess.update({
          where: { id: migration.id },
          data: { status, selectedFreeDivisionIdSnapshot: DIVISION_IDS[0] },
        });
      } else if (status === 'PURCHASED') {
        await prisma.billingMigrationAccess.update({ where: { id: migration.id }, data: { status } });
      }
      await expect(ligaService.create({
        nombre: `Extra ${status}`, descripcion: 'General access', ubicacionId: `${PREFIX}-location`,
      }, actor)).rejects.toMatchObject({ code: 'QUOTA_LEAGUES_EXCEEDED' });
      const creation = divisionService.create({
        nombre: `Allowed ${status}`, maxEquipos: 8, ligaId: `${PREFIX}-league`, estadoLigaId: `${PREFIX}-status`,
        categoriaId: `${PREFIX}-category`, tipoId: `${PREFIX}-type`, tipoCompetenciaId: `${PREFIX}-competition`,
      }, actor);
      if (status === 'SELECTION_REQUIRED') {
        await expect(creation).resolves.toMatchObject({ nombre: `Allowed ${status}` });
      } else {
        await expect(creation).rejects.toMatchObject({ code: 'QUOTA_DIVISIONS_EXCEEDED' });
      }
    }
    await expect(prisma.liga.count({ where: { userId: USER_ID } })).resolves.toBe(1);
    await expect(prisma.division.count({ where: { liga: { userId: USER_ID } } })).resolves.toBe(3);
  }, 30_000);

  test('marks a migration purchased, preserves PAID precedence and expires without a free grant', async () => {
    const { account } = await setupPreparedMigration();
    await activateMigrationFixture({
      billingAccountId: account.id, reason: 'Approve paid migration integration',
      actor: { userId: `${PREFIX}-admin`, requestId: `${PREFIX}-activate-paid` },
    });
    await createActivePaidPeriod(account.id);
    await prisma.$transaction((tx) => markMigrationPurchasedInTransaction(tx, account.id, `${PREFIX}-purchase`));
    const paidBeforeChoice = await prisma.billingPeriod.findFirstOrThrow({ where: { billingAccountId: account.id }, include: { assignments: true } });
    for (const divisionIdSnapshot of DIVISION_IDS) {
      await selectMigrationFreeDivision({ userId: USER_ID, divisionIdSnapshot, requestId: `${PREFIX}-paid-choice-${divisionIdSnapshot}` });
    }
    expect(await prisma.billingPeriod.findFirstOrThrow({ where: { billingAccountId: account.id }, include: { assignments: true } })).toEqual(paidBeforeChoice);
    await expect(prisma.billingMigrationAccess.findUniqueOrThrow({ where: { billingAccountId: account.id } }))
      .resolves.toMatchObject({ status: 'PURCHASED' });
    const [assigned, unassigned] = await prisma.$transaction(async (tx) => Promise.all([
      resolveDivisionAccessShadowInTransaction(tx, { divisionId: DIVISION_IDS[0], actor: { id: USER_ID, rol: 'LIGA' } }),
      resolveDivisionAccessShadowInTransaction(tx, { divisionId: DIVISION_IDS[1], actor: { id: USER_ID, rol: 'LIGA' } }),
    ]));
    expect(assigned).toMatchObject({ access: 'FULL', reason: 'PAID_ASSIGNED', basis: 'PAID' });
    expect(unassigned).toMatchObject({ access: 'FULL', reason: 'MIGRATION', basis: 'MIGRATION' });

    const purchased = await prisma.billingMigrationAccess.findUniqueOrThrow({ where: { billingAccountId: account.id } });
    await expect(prisma.$transaction((tx) => applyExpiredBillingMigrationInTransaction(tx, {
      migrationId: purchased.id, now: new Date(purchased.deadline!.getTime() + 1),
    }))).resolves.toBe(true);
    await expect(prisma.freeManagementGrant.count({ where: { billingAccountId: account.id } })).resolves.toBe(0);
    await expect(prisma.billingAuditLog.findFirstOrThrow({
      where: { action: 'BILLING_MIGRATION_APPLIED', targetId: `${PREFIX}-access` },
    })).resolves.toMatchObject({ metadataRedacted: expect.objectContaining({ paidAtDeadline: true, grantCreated: false }) });
  }, 30_000);

  test('rolls back PURCHASED and its audit when the materialization transaction fails', async () => {
    const { account } = await setupPreparedMigration();
    await activateMigrationFixture({
      billingAccountId: account.id, reason: 'Approve rollback integration migration',
      actor: { userId: `${PREFIX}-admin`, requestId: `${PREFIX}-activate-rollback` },
    });
    await expect(prisma.$transaction(async (tx) => {
      await markMigrationPurchasedInTransaction(tx, account.id, `${PREFIX}-purchase-rollback`);
      throw new Error('force materialization rollback');
    })).rejects.toThrow('force materialization rollback');
    await expect(prisma.billingMigrationAccess.findUniqueOrThrow({ where: { billingAccountId: account.id } }))
      .resolves.toMatchObject({ status: 'SELECTION_REQUIRED' });
    await expect(prisma.billingAuditLog.count({ where: { requestId: `${PREFIX}-purchase-rollback` } }))
      .resolves.toBe(0);
  }, 30_000);

  test('expires an explicit selection to exactly one MIGRATION_SELECTION grant', async () => {
    const { account } = await setupPreparedMigration();
    await activateMigrationFixture({
      billingAccountId: account.id, reason: 'Approve selected migration integration',
      actor: { userId: `${PREFIX}-admin`, requestId: `${PREFIX}-activate-selected` },
    });
    await selectMigrationFreeDivision({
      userId: USER_ID, divisionIdSnapshot: DIVISION_IDS[1], requestId: `${PREFIX}-select-expiry`,
    });
    const selected = await prisma.billingMigrationAccess.findUniqueOrThrow({ where: { billingAccountId: account.id } });
    const expiryNow = new Date(selected.deadline!.getTime() + 1);
    await expect(prisma.$transaction((tx) => applyExpiredBillingMigrationInTransaction(tx, {
      migrationId: selected.id, now: expiryNow,
    }))).resolves.toBe(true);
    await expect(prisma.$transaction((tx) => applyExpiredBillingMigrationInTransaction(tx, {
      migrationId: selected.id, now: expiryNow,
    }))).resolves.toBe(false);
    await expect(prisma.freeManagementGrant.findMany({ where: { billingAccountId: account.id } }))
      .resolves.toEqual([expect.objectContaining({ source: 'MIGRATION_SELECTION', divisionId: DIVISION_IDS[1] })]);
  }, 30_000);

  test('falls back deterministically when the explicitly selected division was deleted', async () => {
    const { account } = await setupPreparedMigration();
    await activateMigrationFixture({
      billingAccountId: account.id, reason: 'Approve deleted selection integration migration',
      actor: { userId: `${PREFIX}-admin`, requestId: `${PREFIX}-activate-deleted-selection` },
    });
    await selectMigrationFreeDivision({
      userId: USER_ID, divisionIdSnapshot: DIVISION_IDS[1], requestId: `${PREFIX}-select-before-delete`,
    });
    await prisma.division.delete({ where: { id: DIVISION_IDS[1] } });
    await expect(selectMigrationFreeDivision({
      userId: USER_ID, divisionIdSnapshot: DIVISION_IDS[1], requestId: `${PREFIX}-select-deleted`,
    })).rejects.toMatchObject({ code: 'BILLING_MIGRATION_DIVISION_INVALID' });
    const selected = await prisma.billingMigrationAccess.findUniqueOrThrow({ where: { billingAccountId: account.id } });
    await expect(prisma.$transaction((tx) => applyExpiredBillingMigrationInTransaction(tx, {
      migrationId: selected.id, now: new Date(selected.deadline!.getTime() + 1),
    }))).resolves.toBe(true);
    await expect(prisma.freeManagementGrant.findMany({ where: { billingAccountId: account.id } }))
      .resolves.toEqual([expect.objectContaining({ source: 'MIGRATION_FALLBACK', divisionId: DIVISION_IDS[0] })]);
  }, 30_000);

  test('expires idempotently to a fallback grant when no selection or paid access exists', async () => {
    const { migration } = await setupPreparedMigration();
    const now = new Date();
    await prisma.billingMigrationAccess.update({
      where: { id: migration.id },
      data: {
        status: 'SELECTION_REQUIRED', startedAt: new Date(now.getTime() - 31 * 86_400_000),
        activatedAt: new Date(now.getTime() - 31 * 86_400_000), deadline: new Date(now.getTime() - 86_400_000),
      },
    });
    await expect(processBillingMigrationExpirations()).resolves.toMatchObject({ processedCount: 1 });
    await expect(processBillingMigrationExpirations()).resolves.toMatchObject({ processedCount: 0 });
    await expect(prisma.billingMigrationAccess.findUniqueOrThrow({ where: { id: migration.id } }))
      .resolves.toMatchObject({ status: 'APPLIED', appliedAt: expect.any(Date) });
    await expect(prisma.freeManagementGrant.findMany({ where: { billingAccountId: migration.billingAccountId } }))
      .resolves.toEqual([expect.objectContaining({ source: 'MIGRATION_FALLBACK', divisionId: DIVISION_IDS[0] })]);
  }, 30_000);
});
