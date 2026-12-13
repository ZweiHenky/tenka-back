import { randomUUID } from 'node:crypto';
import { createDevelopmentPrismaClient } from '../src/utils/developmentDatabase';
import { acquireBillingAccountLock } from '../src/modules/billing/service';

async function main() {
  const args = process.argv.slice(2);
  const email = args.find((arg) => arg.startsWith('--email='))?.slice(8);
  const attemptId = args.find((arg) => arg.startsWith('--attempt-id='))?.slice(13);
  const apply = args.includes('--confirm=reset-development-ad-free-attempt');
  if (!email || apply !== !!attemptId) throw new Error('Invalid invocation');
  const prisma = createDevelopmentPrismaClient();
  try {
    const user = await prisma.user.findUnique({ where: { email }, select: { id: true } });
    if (!user) { console.log('Account not found in development'); return; }
    const account = await prisma.billingAccount.findUnique({ where: { userId: user.id }, select: { id: true, detachedAt: true } });
    if (!account || account.detachedAt) { console.log('No attached billing account in development'); return; }
    if (apply) {
      await prisma.$transaction(async (tx) => {
        await acquireBillingAccountLock(tx, account.id);
        const current = await tx.billingAccount.findUnique({ where: { id: account.id }, select: { userId: true, detachedAt: true } });
        if (current?.userId !== user.id || current.detachedAt) throw new Error('Account changed');
        const attempt = await tx.billingAdFreeAttempt.findFirst({ where: { id: attemptId, billingAccountId: account.id, environment: 'PREVIEW', store: 'APPLE' } });
        if (!attempt) throw new Error('Matching development Apple attempt not found');
        if (attempt.terminalAt) { console.log('Attempt already terminal; no changes'); return; }
        const coverage = await tx.billingAdFreeCoverage.findUnique({ where: { billingAccountId_environment: { billingAccountId: account.id, environment: 'PREVIEW' } } });
        const [{ now }] = await tx.$queryRaw<Array<{ now: Date }>>`SELECT NOW() AS now`;
        if (coverage?.activeUntil && coverage.activeUntil > now && !coverage.blockedReason) throw new Error('Verified active coverage requires provider cancellation first');
        if (coverage?.store && coverage.store !== 'APPLE') throw new Error('Coverage belongs to another store');
        await tx.billingAdFreeAttempt.update({ where: { id: attempt.id }, data: { status: 'CANCELED', terminalAt: now } });
        if (coverage?.blockedReason) await tx.billingAdFreeCoverage.update({ where: { id: coverage.id }, data: {
          blockedReason: null, planCode: null, activeUntil: null, willRenew: null, store: null, providerSubscriptionId: null,
        } });
        await tx.billingAuditLog.create({ data: {
          action: 'BILLING_CHECKOUT_ATTEMPT_COMPLETED', actorType: 'SYSTEM',
          actorUserIdSnapshot: 'development-ad-free-reset', targetType: 'BillingAdFreeAttempt', targetId: attempt.id,
          reason: 'User requested development sandbox reset', requestId: randomUUID(),
          metadataRedacted: { environment: 'PREVIEW', store: 'APPLE', previousStatus: attempt.status, status: 'CANCELED', providerCancellationPerformed: false },
        } });
      }, { isolationLevel: 'Serializable' });
    }
    const attempts = await prisma.billingAdFreeAttempt.findMany({ where: { billingAccountId: account.id, terminalAt: null }, select: { id: true, store: true, environment: true, status: true, sdkOutcome: true, createdAt: true } });
    const coverage = await prisma.billingAdFreeCoverage.findUnique({ where: { billingAccountId_environment: { billingAccountId: account.id, environment: 'PREVIEW' } }, select: { store: true, planCode: true, activeUntil: true, blockedReason: true } });
    const reconciliation = await prisma.billingRevenueCatReconciliation.findUnique({ where: { billingAccountId: account.id }, select: {
      status: true, lastErrorCode: true, consecutiveFailures: true, nextAttemptAt: true, lastAttemptAt: true,
      lastSucceededAt: true, lastIssueSummary: true, leaseUntil: true,
    } });
    console.log(JSON.stringify({ billingAccountId: account.id, applied: apply, activeAttempts: attempts, coverage, reconciliation }, null, 2));
  } finally { await prisma.$disconnect(); }
}

main().catch(() => {
  console.error('Development attempt reset failed; no successful reset confirmed.');
  process.exitCode = 1;
});
