import type { RevenueCatCustomerSnapshot } from '../../modules/billing/revenueCatSchemas';

export function adFreeSnapshot(accountId = 'billing-test', store: 'APPLE' | 'GOOGLE' = 'GOOGLE', now = new Date('2026-11-09T12:00:00Z')): RevenueCatCustomerSnapshot {
  return {
    customerId: accountId, storeEnvironment: 'sandbox', observedAt: now.toISOString(),
    subscriptions: [{
      id: 'ad-free-subscription', customerId: accountId, originalCustomerId: accountId, productId: 'opaque-provider-product',
      startsAtMs: now.getTime() - 60_000, currentPeriodStartsAtMs: now.getTime() - 60_000,
      currentPeriodEndsAtMs: now.getTime() + 60_000, endsAtMs: now.getTime() + 60_000,
      givesAccess: true, pendingPayment: false, autoRenewalStatus: 'will_renew', status: 'active', expirationReason: null,
      entitlements: [{ lookupKey: 'tenka_plan_1', state: 'active' }], entitlementPageIncomplete: false,
      environment: 'sandbox', store: store === 'APPLE' ? 'app_store' : 'play_store',
      storeSubscriptionIdentifier: 'store-transaction', ownership: 'purchased', pendingProductStoreIdentifier: null,
      transactions: [{
        id: 'store-transaction', purchasedAtMs: now.getTime() - 60_000,
        productStoreIdentifier: store === 'APPLE' ? 'studio.tenka.plan1.monthly.v1' : 'tenka_plan_1:monthly',
        expirationDateMs: now.getTime() + 60_000, effectiveExpirationDateMs: now.getTime() + 60_000,
      }],
    }],
  };
}
