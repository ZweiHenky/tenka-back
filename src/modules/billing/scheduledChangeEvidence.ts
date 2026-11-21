import type { NormalizedGoogleCustomer, NormalizedGoogleSubscription } from './providerNormalizer';

type Variant = { logicalProductId: string; storeProductId: string; basePlanId: string | null; capacity: number; billingInterval: string };

// Completes bookkeeping only. An expired canonical purchase never grants or
// extends access through this path. Require the exact transaction AND period,
// plus the verified chain or one-second source-to-replacement continuity.
export function historicalScheduledChangeCompletion(input: {
  normalized: NormalizedGoogleCustomer;
  target: Variant;
  environment: string;
  now: Date;
  attemptStartedAt: Date;
  verifiedChainReference: string | null;
  source: NormalizedGoogleSubscription | undefined;
}): Date | null {
  if (input.normalized.issues.some(({ severity }) => severity === 'BLOCKING')) return null;
  const matches: Array<{ at: Date; chain: string }> = [];
  const exact = (value: Variant) => value.logicalProductId === input.target.logicalProductId
    && value.storeProductId === input.target.storeProductId && value.basePlanId === input.target.basePlanId
    && value.capacity === input.target.capacity && value.billingInterval === input.target.billingInterval;
  const source = input.source;
  const sourceEnd = source?.providerStatus === 'EXPIRED' && !source.entitlementActive
    && source.ownershipType === 'PURCHASED' && source.storeEnvironment === input.environment
    && source.canonicalEvidenceReference && !source.pendingPayment ? source.providerAccessEndsAt : null;
  for (const subscription of input.normalized.subscriptions) {
    if (subscription.storeEnvironment !== input.environment || subscription.ownershipType !== 'PURCHASED'
      || !subscription.canonicalEvidenceReference || subscription.pendingPayment) continue;
    for (const transaction of subscription.transactions) {
      if (!exact(transaction) || transaction.purchasedAt < input.attemptStartedAt || transaction.purchasedAt > input.now) continue;
      const sameVerifiedChain = subscription.providerChainReference === input.verifiedChainReference;
      const replacement = sourceEnd && Math.abs(transaction.purchasedAt.getTime() - sourceEnd.getTime()) <= 1_000;
      if (!sameVerifiedChain && !replacement) continue;
      const periods = subscription.periods.filter((period) => exact(period)
        && period.providerTransactionId === transaction.providerTransactionId && period.canonicalEvidenceReference
        && period.providerPeriodStart.getTime() === transaction.purchasedAt.getTime()
        && Number.isFinite(period.providerPeriodEnd.getTime()) && period.providerPeriodEnd > period.providerPeriodStart);
      if (periods.length === 1) matches.push({ at: transaction.purchasedAt, chain: subscription.providerChainReference });
    }
  }
  // Renewals of the already-bound chain are fine; choose its first effective
  // target period. Multiple distinct subscription chains remain ambiguous.
  if (!matches.length || new Set(matches.map(({ chain }) => chain)).size !== 1) return null;
  const earliest = Math.min(...matches.map(({ at }) => at.getTime()));
  if (matches.filter(({ at }) => at.getTime() === earliest).length !== 1) return null;
  return new Date(earliest);
}
