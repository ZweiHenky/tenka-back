import { randomUUID } from 'node:crypto';
import type { Prisma, PrismaClient } from '../../generated/prisma/client';
import { acquireBillingAccountLock, ensureInitialFreeManagementGrant } from './service';

export type PostExpirationFreeGrantRepairResult =
  | { status: 'REPAIRED' }
  | { status: 'UNCHANGED'; reason: 'ACCOUNT_INELIGIBLE' | 'GRANT_EXISTS' | 'DIVISION_COUNT' | 'NO_STORE_HISTORY' | 'MIGRATION_ACTIVE' };

async function repairInTransaction(
  tx: Prisma.TransactionClient,
  billingAccountId: string,
): Promise<PostExpirationFreeGrantRepairResult> {
  await acquireBillingAccountLock(tx, billingAccountId);
  const account = await tx.billingAccount.findUnique({
    where: { id: billingAccountId },
    select: {
      userId: true,
      user: {
        select: {
          rol: true,
          ligas: {
            select: { divisiones: { orderBy: [{ createdAt: 'asc' }, { id: 'asc' }], select: { id: true } } },
          },
        },
      },
      freeGrants: { take: 1, select: { id: true } },
      billingPeriods: { where: { source: 'STORE' }, take: 1, select: { id: true } },
      migrationAccess: { select: { status: true } },
    },
  });
  if (!account?.userId || !account.user || account.user.rol !== 'LIGA') {
    return { status: 'UNCHANGED', reason: 'ACCOUNT_INELIGIBLE' };
  }
  if (account.freeGrants.length > 0) return { status: 'UNCHANGED', reason: 'GRANT_EXISTS' };
  const divisions = account.user.ligas.flatMap(({ divisiones }) => divisiones);
  if (divisions.length !== 1) return { status: 'UNCHANGED', reason: 'DIVISION_COUNT' };
  if (account.billingPeriods.length === 0) return { status: 'UNCHANGED', reason: 'NO_STORE_HISTORY' };
  if (account.migrationAccess
    && ['SELECTION_REQUIRED', 'SELECTED', 'PURCHASED'].includes(account.migrationAccess.status)) {
    return { status: 'UNCHANGED', reason: 'MIGRATION_ACTIVE' };
  }

  const source = await ensureInitialFreeManagementGrant(tx, account.userId, divisions[0].id);
  if (source !== 'PAID_EXPIRATION') return { status: 'UNCHANGED', reason: 'ACCOUNT_INELIGIBLE' };
  await tx.billingAuditLog.create({
    data: {
      action: 'BILLING_FREE_FOUNDATION_RECONCILED',
      actorType: 'SYSTEM',
      actorUserIdSnapshot: 'preview-post-expiration-free-grant-repair',
      targetType: 'BillingAccount',
      targetId: billingAccountId,
      reason: 'POST_EXPIRATION_FIRST_DIVISION',
      requestId: randomUUID(),
      metadataRedacted: { grantSource: source, divisionCount: 1 },
    },
  });
  return { status: 'REPAIRED' };
}

export async function repairPostExpirationFreeGrant(
  client: PrismaClient,
  billingAccountId: string,
): Promise<PostExpirationFreeGrantRepairResult> {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      return await client.$transaction(
        (tx) => repairInTransaction(tx, billingAccountId),
        { isolationLevel: 'Serializable', maxWait: 5_000, timeout: 30_000 },
      );
    } catch (error) {
      if ((error as { code?: unknown })?.code === 'P2034' && attempt < 2) continue;
      throw error;
    }
  }
  throw new Error('Post-expiration free grant repair exhausted retries');
}
