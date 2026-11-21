import { describe, expect, it } from 'vitest';
import { historicalScheduledChangeCompletion } from './scheduledChangeEvidence';
import type { NormalizedGoogleCustomer } from './providerNormalizer';

const target = { logicalProductId: 'tenka_capacity_3', storeProductId: 'tenka_capacity_3_quarterly', basePlanId: 'quarterly', capacity: 3, billingInterval: 'QUARTERLY' };
function evidence() {
  const starts = new Date('2026-10-12T21:44:13.451Z');
  const source = { providerChainReference: 'monthly', ownershipType: 'PURCHASED', storeEnvironment: 'SANDBOX', providerStatus: 'EXPIRED',
    entitlementActive: false, pendingPayment: false, canonicalEvidenceReference: 'source-proof', providerAccessEndsAt: starts };
  const goal = { ...source, providerChainReference: 'quarterly', canonicalEvidenceReference: 'target-proof',
    transactions: [{ ...target, providerTransactionId: 'target-tx', purchasedAt: starts }],
    periods: [{ ...target, providerTransactionId: 'target-tx', providerPeriodStart: starts,
      providerPeriodEnd: new Date('2026-10-12T21:54:13.451Z'), canonicalEvidenceReference: 'period-proof' }],
  };
  const normalized = { issues: [], subscriptions: [goal] } as unknown as NormalizedGoogleCustomer;
  return { normalized, target, environment: 'SANDBOX', now: new Date('2026-10-13T00:00:00Z'),
    attemptStartedAt: new Date('2026-10-12T21:40:51.910Z'), verifiedChainReference: 'monthly', source: source as never };
}
describe('canonical historical completion of a scheduled Google change', () => {
  it('recognizes the expired target at its actual effective date', () => {
    expect(historicalScheduledChangeCompletion(evidence())).toEqual(new Date('2026-10-12T21:44:13.451Z'));
  });
  it.each(['blocking', 'ownership', 'environment', 'wrong-product', 'missing-period', 'before-attempt', 'gap', 'ambiguous', 'future'])(
    'rejects %s evidence', (kind) => {
      const input = evidence();
      const candidate = input.normalized.subscriptions[0];
      if (kind === 'blocking') input.normalized.issues.push({ code: 'UNKNOWN_PRODUCT', severity: 'BLOCKING' } as never);
      if (kind === 'ownership') candidate.ownershipType = 'FAMILY_SHARED';
      if (kind === 'environment') candidate.storeEnvironment = 'PRODUCTION';
      if (kind === 'wrong-product') candidate.transactions[0].storeProductId = 'other';
      if (kind === 'missing-period') candidate.periods = [];
      if (kind === 'before-attempt') input.attemptStartedAt = new Date('2026-10-12T22:00:00Z');
      if (kind === 'gap') candidate.transactions[0].purchasedAt = candidate.periods[0].providerPeriodStart = new Date('2026-10-12T21:44:15Z');
      if (kind === 'ambiguous') input.normalized.subscriptions.push({ ...candidate, providerChainReference: 'another' });
      if (kind === 'future') input.now = new Date('2026-10-12T21:42:00Z');
      expect(historicalScheduledChangeCompletion(input)).toBeNull();
    },
  );
});
