import { randomUUID } from 'node:crypto';
import { prisma } from '../../config/database';
import { env } from '../../config/env';
import type { PrismaClient } from '../../generated/prisma/client';
import { configureRawQuerySchema } from '../../utils/rawDatabaseSchema';
import { assertCanonicalBillingIdentity } from './canonicalIdentity';
import { reconcilePeriodicCandidateNow } from './periodicReconciliationWorker';

interface Claim { id: string; billingAccountId: string; }

async function nextDueAt(client: PrismaClient): Promise<Date | null> {
  return client.$transaction(async (tx) => {
    await configureRawQuerySchema(tx);
    const [row] = await tx.$queryRaw<Array<{ due: Date | null }>>`
      SELECT MIN(GREATEST("nextReconciliationAt", COALESCE("reconciliationLeaseUntil", "nextReconciliationAt"))) AS due
      FROM billing_change_operations WHERE "status" = 'SCHEDULED'
    `;
    return row?.due ?? null;
  });
}

// Scheduled changes are durable commercial work, independent of the optional
// broad periodic polling flag. Reuse the account reconciliation lease and backoff.
export async function processScheduledChangeFollowups(take = 3, client: PrismaClient = prisma) {
  if (!env.BILLING_REVENUECAT_ENABLED) return { processedCount: 0, nextDueAt: null };
  const workerId = randomUUID();
  let processedCount = 0;
  for (; processedCount < take; processedCount += 1) {
    const claim = await client.$transaction(async (tx) => {
      await configureRawQuerySchema(tx);
      const [row] = await tx.$queryRaw<Claim[]>`
        WITH due AS (
          SELECT "id" FROM billing_change_operations
          WHERE "status" = 'SCHEDULED' AND "nextReconciliationAt" <= NOW()
            AND ("reconciliationLeaseUntil" IS NULL OR "reconciliationLeaseUntil" <= NOW())
          ORDER BY "nextReconciliationAt", "id" FOR UPDATE SKIP LOCKED LIMIT 1
        )
        UPDATE billing_change_operations o
        SET "reconciliationLeaseUntil" = NOW() + INTERVAL '5 minutes', "reconciliationLockedBy" = ${workerId},
            "reconciliationAttempts" = "reconciliationAttempts" + 1, "version" = "version" + 1
        FROM due WHERE o."id" = due."id" RETURNING o."id", o."billingAccountId"
      `;
      return row ?? null;
    });
    if (!claim) break;
    let providerDue: Date | null = null;
    try {
      await assertCanonicalBillingIdentity(claim.billingAccountId, client);
      const result = await reconcilePeriodicCandidateNow(claim.billingAccountId, `change-followup:${workerId}`, client);
      if ('nextDueAt' in result) providerDue = result.nextDueAt;
      if ('retryAfterMs' in result && result.retryAfterMs) providerDue = new Date(Date.now() + result.retryAfterMs);
    } catch {
      // Keep the operation scheduled; failure alone is never a cancellation or completion.
    }
    await client.$transaction(async (tx) => {
      await configureRawQuerySchema(tx);
      await tx.$executeRaw`
        UPDATE billing_change_operations
        SET "nextReconciliationAt" = GREATEST(NOW() + INTERVAL '5 minutes', COALESCE(${providerDue}, NOW())),
            "reconciliationLeaseUntil" = NULL, "reconciliationLockedBy" = NULL, "version" = "version" + 1
        WHERE "id" = ${claim.id} AND "status" = 'SCHEDULED' AND "reconciliationLockedBy" = ${workerId}
      `;
    });
  }
  return { processedCount, nextDueAt: await nextDueAt(client) };
}
