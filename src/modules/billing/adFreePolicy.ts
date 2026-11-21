import type { RevenueCatCustomerSnapshot } from './revenueCatSchemas';

export const AD_FREE_ENTITLEMENT = 'tenka_plan_1';
export const AD_FREE_CATALOG_VERSION = '2026-11-plan-1-v1';
export const AD_FREE_PRODUCTS = {
  APPLE: { offeringId: 'tenka_plan_1_v1', packageId: '$rc_monthly', productIdentifier: 'studio.tenka.plan1.monthly.v1', subscriptionPeriod: 'P1M' },
  GOOGLE: { offeringId: 'tenka_plan_1_v1', packageId: '$rc_monthly', productIdentifier: 'tenka_plan_1:monthly', subscriptionPeriod: 'P1M' },
} as const;

export type AdFreeProjection = {
  planCode: 'PLAN_1' | null;
  store: 'APPLE' | 'GOOGLE' | null;
  providerSubscriptionId: string | null;
  activeUntil: Date | null;
  willRenew: boolean | null;
  blockedReason: string | null;
};

export function evaluateAdFreeSnapshot(snapshot: RevenueCatCustomerSnapshot, accountId: string, environment: 'sandbox' | 'production'): AdFreeProjection {
  const none: AdFreeProjection = { planCode: null, store: null, providerSubscriptionId: null, activeUntil: null, willRenew: null, blockedReason: null };
  const block = (blockedReason: string) => ({ ...none, blockedReason });
  const now = Date.parse(snapshot.observedAt);
  if (snapshot.customerId !== accountId || snapshot.storeEnvironment !== environment || !Number.isFinite(now)) return block('IDENTITY_OR_ENVIRONMENT');
  const active: AdFreeProjection[] = [];
  for (const sub of snapshot.subscriptions) {
    const transaction = [...sub.transactions].filter((t) => t.purchasedAtMs <= now).sort((a, b) => b.purchasedAtMs - a.purchasedAtMs)[0];
    const entitlement = sub.entitlements.find((e) => e.lookupKey === AD_FREE_ENTITLEMENT);
    const knownProduct = Object.values(AD_FREE_PRODUCTS).some((p) => p.productIdentifier === transaction?.productStoreIdentifier);
    if (!knownProduct && !entitlement) continue; // Capacity purchases never remove ads.
    if (sub.customerId !== accountId || sub.originalCustomerId !== accountId || sub.environment !== environment || sub.ownership !== 'purchased') return block('OWNERSHIP_OR_ENVIRONMENT');
    if (sub.pendingPayment) return block('PAYMENT_PENDING');
    if (!sub.givesAccess) continue;
    const store = sub.store === 'app_store' ? 'APPLE' : sub.store === 'play_store' ? 'GOOGLE' : null;
    if (!store || transaction?.productStoreIdentifier !== AD_FREE_PRODUCTS[store].productIdentifier) return block('UNKNOWN_PRODUCT');
    if (sub.entitlementPageIncomplete || entitlement?.state !== 'active' || sub.pendingPayment
      || !['active', 'in_grace_period'].includes(sub.status)) return block('UNVERIFIED_ACCESS');
    const dates = [sub.currentPeriodEndsAtMs, sub.endsAtMs, transaction.effectiveExpirationDateMs ?? transaction.expirationDateMs].filter((d): d is number => d !== null);
    const end = Math.min(...dates);
    if (!dates.length || !Number.isFinite(end) || sub.currentPeriodStartsAtMs > now || end <= now) continue;
    active.push({ planCode: 'PLAN_1', store, providerSubscriptionId: sub.id, activeUntil: new Date(end), willRenew: sub.autoRenewalStatus === 'will_renew', blockedReason: null });
  }
  if (active.length > 1) return block('MULTIPLE_SUBSCRIPTIONS');
  return active[0] ?? none;
}

export function adFreeIsActive(coverage: Pick<AdFreeProjection, 'activeUntil' | 'blockedReason'> | null, now: Date): boolean {
  return !!coverage && !coverage.blockedReason && !!coverage.activeUntil && coverage.activeUntil > now;
}
