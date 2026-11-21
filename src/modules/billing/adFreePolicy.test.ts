import { describe, expect, it } from 'vitest';
import { adFreeIsActive, evaluateAdFreeSnapshot } from './adFreePolicy';
import { adFreeSnapshot } from '../../test/fixtures/adFree';

describe('ad-free authoritative policy', () => {
  it.each(['APPLE', 'GOOGLE'] as const)('recognizes only the monthly %s product and entitlement', (store) => {
    const snapshot = adFreeSnapshot('billing-test', store);
    const result = evaluateAdFreeSnapshot(snapshot, 'billing-test', 'sandbox');
    expect(result).toMatchObject({ store, blockedReason: null });
    expect(adFreeIsActive(result, new Date(snapshot.observedAt))).toBe(true);
    expect(adFreeIsActive(result, result.activeUntil!)).toBe(false);
  });

  it('preserves coverage until expiry after canceling renewal', () => {
    const snapshot = adFreeSnapshot();
    snapshot.subscriptions[0].autoRenewalStatus = 'will_not_renew';
    const result = evaluateAdFreeSnapshot(snapshot, snapshot.customerId, 'sandbox');
    expect(result.willRenew).toBe(false);
    expect(adFreeIsActive(result, new Date(snapshot.observedAt))).toBe(true);
  });

  it.each(['identity', 'original-owner', 'environment', 'family', 'unknown-product', 'missing-entitlement', 'incomplete-entitlements', 'pending', 'paused', 'future', 'expired'])('never grants unverified %s coverage', (kind) => {
    const snapshot = adFreeSnapshot();
    const sub = snapshot.subscriptions[0];
    if (kind === 'identity') snapshot.customerId = 'billing-other';
    if (kind === 'original-owner') sub.originalCustomerId = 'billing-other';
    if (kind === 'environment') sub.environment = 'production';
    if (kind === 'family') sub.ownership = 'family_shared';
    if (kind === 'unknown-product') sub.transactions[0].productStoreIdentifier = 'unrecognized';
    if (kind === 'missing-entitlement') sub.entitlements = [];
    if (kind === 'incomplete-entitlements') sub.entitlementPageIncomplete = true;
    if (kind === 'pending') sub.pendingPayment = true;
    if (kind === 'paused') sub.status = 'paused';
    if (kind === 'future') sub.currentPeriodStartsAtMs = Date.parse(snapshot.observedAt) + 1;
    if (kind === 'expired') sub.endsAtMs = Date.parse(snapshot.observedAt);
    const result = evaluateAdFreeSnapshot(snapshot, 'billing-test', 'sandbox');
    expect(adFreeIsActive(result, new Date(snapshot.observedAt))).toBe(false);
  });

  it.each(['expired', 'revoked'])('removes coverage for canonical %s evidence', (status) => {
    const snapshot = adFreeSnapshot();
    Object.assign(snapshot.subscriptions[0], { status, givesAccess: false });
    const result = evaluateAdFreeSnapshot(snapshot, snapshot.customerId, 'sandbox');
    expect(result.activeUntil).toBeNull();
  });

  it('does not convert capacity purchases to ad-free coverage', () => {
    const snapshot = adFreeSnapshot();
    snapshot.subscriptions[0].transactions[0].productStoreIdentifier = 'tenka_capacity_5:monthly';
    snapshot.subscriptions[0].entitlements = [{ lookupKey: 'league_management', state: 'active' }];
    expect(evaluateAdFreeSnapshot(snapshot, snapshot.customerId, 'sandbox').activeUntil).toBeNull();
  });

  it('blocks two simultaneous subscriptions and never combines their coverage', () => {
    const snapshot = adFreeSnapshot();
    snapshot.subscriptions.push(adFreeSnapshot('billing-test', 'APPLE').subscriptions[0]);
    expect(evaluateAdFreeSnapshot(snapshot, snapshot.customerId, 'sandbox')).toMatchObject({ activeUntil: null, blockedReason: 'MULTIPLE_SUBSCRIPTIONS' });
  });
});
