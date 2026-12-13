import { randomUUID } from 'node:crypto';
import { createDevelopmentPrismaClient } from '../src/utils/developmentDatabase';
import { prisma as runtimePrisma } from '../src/config/database';
import { acquireBillingAccountLock } from '../src/modules/billing/service';
import { getRevenueCatSandboxCustomerForDevelopment, RevenueCatProviderError } from '../src/modules/billing/revenueCatClient';
import { evaluateAdFreeSnapshot } from '../src/modules/billing/adFreePolicy';
import { reconcilePeriodicCandidateNow } from '../src/modules/billing/periodicReconciliationWorker';

async function main() {
  const args = process.argv.slice(2);
  const accountId = args.find((arg) => arg.startsWith('--billing-account-id='))?.slice('--billing-account-id='.length);
  if (args.length !== 2 || !accountId || !args.includes('--confirm=recheck-development-ad-free')) throw new Error('Invalid invocation');
  const prisma = createDevelopmentPrismaClient();
  try {
    // Check fresh sandbox evidence before shortening only an obsolete evidence retry.
    // Provider/network/rate-limit backoffs and live leases are never overridden.
    const snapshot = await getRevenueCatSandboxCustomerForDevelopment(accountId);
    const projection = evaluateAdFreeSnapshot(snapshot, accountId, 'sandbox');
    if (projection.blockedReason) {
      console.log(JSON.stringify({ rechecked: false, blockedReason: projection.blockedReason }));
      process.exitCode = 2;
      return;
    }
    await prisma.$transaction(async (tx) => {
      await acquireBillingAccountLock(tx, accountId);
      const account = await tx.billingAccount.findUnique({ where: { id: accountId }, select: { userId: true, detachedAt: true } });
      if (!account?.userId || account.detachedAt) throw new Error('Account missing or detached');
      const job = await tx.billingRevenueCatReconciliation.findUnique({ where: { billingAccountId: accountId } });
      if (job?.status === 'PROCESSING') throw new Error('Reconciliation already processing');
      if (job?.status === 'RETRY') {
        if (job.lastErrorCode !== 'blocking_provider_evidence') throw new Error('Provider backoff must be respected');
        const [{ now }] = await tx.$queryRaw<Array<{ now: Date }>>`SELECT NOW() AS now`;
        const changed = await tx.billingRevenueCatReconciliation.updateMany({
          where: { billingAccountId: accountId, status: 'RETRY', lastErrorCode: job.lastErrorCode, updatedAt: job.updatedAt },
          data: { status: 'SCHEDULED', nextAttemptAt: now },
        });
        if (changed.count !== 1) throw new Error('Reconciliation changed concurrently');
        await tx.billingAuditLog.create({ data: {
          action: 'BILLING_VERIFICATION_REQUESTED', actorType: 'SYSTEM', actorUserIdSnapshot: 'development-ad-free-recheck',
          targetType: 'BillingAccount', targetId: accountId, reason: 'Fresh sandbox evidence resolves previous blocking evidence', requestId: randomUUID(),
          metadataRedacted: { environment: 'PREVIEW', previousError: job.lastErrorCode, previousNextAttemptAt: job.nextAttemptAt.toISOString() },
        } });
      }
    }, { isolationLevel: 'Serializable' });
    const result = await reconcilePeriodicCandidateNow(accountId, `development-recheck-${randomUUID()}`, prisma);
    const state = await prisma.billingAdFreeCoverage.findUnique({ where: { billingAccountId_environment: { billingAccountId: accountId, environment: 'PREVIEW' } },
      select: { planCode: true, activeUntil: true, blockedReason: true, verifiedAt: true } });
    const job = await prisma.billingRevenueCatReconciliation.findUnique({ where: { billingAccountId: accountId },
      select: { status: true, lastErrorCode: true, nextAttemptAt: true, consecutiveFailures: true } });
    console.log(JSON.stringify({ verification: result.kind, coverage: state, reconciliation: job }, null, 2));
    if (result.kind !== 'SUCCESS') process.exitCode = 2;
  } finally { await prisma.$disconnect(); await runtimePrisma.$disconnect(); }
}

main().catch((error) => {
  console.error(error instanceof RevenueCatProviderError ? `Development recheck failed: ${error.code}` : 'Development recheck failed; no successful verification confirmed.');
  process.exitCode = 1;
});
