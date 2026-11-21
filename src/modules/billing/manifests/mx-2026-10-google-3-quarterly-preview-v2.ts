import type { BillingCatalogManifest } from '../types';
import { GOOGLE_THREE_PREVIEW_OFFERING, GOOGLE_THREE_QUARTERLY_PREVIEW_VERSION } from '../catalogVersions';
import { MX_2026_09_V1_CATALOG_MANIFEST } from './mx-2026-09-v1';

// A mapping-only pilot. Prices, capacity and the other 83 physical variants keep
// their approved semantics; historical identifiers remain reconciliation inputs.
export const MX_2026_10_GOOGLE_3_QUARTERLY_PREVIEW_V2: BillingCatalogManifest = {
  version: GOOGLE_THREE_QUARTERLY_PREVIEW_VERSION,
  pricingCatalogVersion: MX_2026_09_V1_CATALOG_MANIFEST.version,
  entitlementId: MX_2026_09_V1_CATALOG_MANIFEST.entitlementId,
  territories: [...MX_2026_09_V1_CATALOG_MANIFEST.territories],
  products: MX_2026_09_V1_CATALOG_MANIFEST.products.map((product) => {
    if (product.store !== 'GOOGLE' || product.capacity !== 3 || product.billingInterval !== 'QUARTERLY') return { ...product };
    return {
      ...product,
      revenueCatOfferingId: GOOGLE_THREE_PREVIEW_OFFERING,
      storeProductId: 'tenka_capacity_3_quarterly',
      revenueCatProductIdentifier: 'tenka_capacity_3_quarterly:quarterly',
    };
  }),
};
