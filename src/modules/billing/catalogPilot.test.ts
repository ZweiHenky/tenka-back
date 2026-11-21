import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { billingReconciliationProducts, validateCatalogProducts, activateCatalogRelease } from './catalog';
import { catalogManifestSha256, loadCatalogManifestDraft } from './catalogDraft';
import { auditCatalogPricingEvidence } from './catalogAudit';
import { MX_2026_09_V1_CATALOG_MANIFEST as old } from './manifests/mx-2026-09-v1';
import { MX_2026_10_GOOGLE_3_QUARTERLY_PREVIEW_V2 as pilot } from './manifests/mx-2026-10-google-3-quarterly-preview-v2';
import { normalizeGoogleSubscriptions } from './providerNormalizer';

describe('Google three-quarterly preview catalog', () => {
  it('pins a mapping-only matrix with one new SKU and an isolated Google three offering', () => {
    expect(pilot.products).toHaveLength(84);
    expect(() => validateCatalogProducts(pilot.products, pilot.version)).not.toThrow();
    expect(() => validateCatalogProducts(pilot.products, old.version)).toThrow();
    expect(pilot.products.filter((p) => p.storeProductId !== old.products.find((o) =>
      o.capacity === p.capacity && o.billingInterval === p.billingInterval && o.store === p.store)!.storeProductId)).toHaveLength(1);
    expect(catalogManifestSha256(old)).toBe('9bb80fc393409a4536c3ec171f47a663127fc50ce7c5b383d663b29f46fb751c');
    expect(catalogManifestSha256(pilot)).toBe('462590281b6a05fa3786f219fe12753de9d6ff4f1ff721214e2739e3686cf968');
    expect(pilot.products.filter((p) => p.revenueCatOfferingId === 'capacity_3_preview_v2')).toHaveLength(1);
    expect(auditCatalogPricingEvidence(pilot, JSON.parse(readFileSync('docs/billing/pricing/2026-09-mx-v1.json', 'utf8')))).toMatchObject({ physicalProductCount: 84 });
  });

  it('rejects preview-only promotion into production before opening a transaction', async () => {
    const transaction = vi.fn();
    await expect(loadCatalogManifestDraft({ $transaction: transaction } as never, 'PRODUCTION', pilot)).rejects.toThrow('preview-only');
    expect(transaction).not.toHaveBeenCalled();
    const tx = { $executeRawUnsafe: vi.fn(), billingCatalogRelease: {
      findUnique: vi.fn().mockResolvedValue({ environment: 'PRODUCTION', version: pilot.version, products: pilot.products, status: 'DRAFT', approvedAt: new Date() }),
      update: vi.fn(), updateMany: vi.fn(),
    } };
    await expect(activateCatalogRelease('pilot', { $transaction: (callback: (client: unknown) => unknown) => callback(tx) } as never)).rejects.toThrow('preview-only');
    expect(tx.billingCatalogRelease.update).not.toHaveBeenCalled();
  });

  it('recognizes old quarterly purchases without exposing the retired SKU for checkout', () => {
    const catalog = { environment: 'PREVIEW' as const, available: true, purchasesEnabled: true,
      release: { id: 'pilot', version: pilot.version, products: [...pilot.products] } };
    const products = billingReconciliationProducts(catalog);
    expect(catalog.release.products).toHaveLength(84);
    expect(products).toHaveLength(85);
    const legacy = products.find((p) => p.revenueCatProductIdentifier === 'tenka_capacity_3:quarterly')!;
    expect(legacy).toMatchObject({ capacity: 3, billingInterval: 'QUARTERLY' });
    const started = Date.parse('2026-10-01T00:00:00Z');
    const ends = Date.parse('2027-01-01T00:00:00Z');
    const normalized = normalizeGoogleSubscriptions({ catalogProducts: products, expectedBillingAccountId: 'billing_pilot', expectedStoreEnvironment: 'SANDBOX', snapshot: {
      customerId: 'billing_pilot', storeEnvironment: 'sandbox', observedAt: '2026-10-10T00:00:00Z', subscriptions: [{
        id: 'legacy', customerId: 'billing_pilot', originalCustomerId: 'billing_pilot', productId: 'legacy-product',
        startsAtMs: started, currentPeriodStartsAtMs: started, currentPeriodEndsAtMs: ends, endsAtMs: ends,
        givesAccess: true, pendingPayment: false, autoRenewalStatus: 'will_renew', status: 'active', expirationReason: null,
        entitlements: [{ lookupKey: 'league_management', state: 'active' }], entitlementPageIncomplete: false,
        environment: 'sandbox', store: 'play_store', storeSubscriptionIdentifier: 'txn-legacy', ownership: 'purchased', pendingProductStoreIdentifier: null,
        transactions: [{ id: 'txn-legacy', purchasedAtMs: started, productStoreIdentifier: legacy.revenueCatProductIdentifier, expirationDateMs: ends, effectiveExpirationDateMs: ends }],
      }],
    } });
    expect(normalized.issues).toEqual([]);
    expect(normalized.subscriptions[0]).toMatchObject({ eligibleForNewAccess: true, currentProduct: { storeProductId: 'tenka_capacity_3', billingInterval: 'QUARTERLY' } });
    expect(catalog.release.products.some((p) => p.revenueCatProductIdentifier === legacy.revenueCatProductIdentifier)).toBe(false);
  });
});
