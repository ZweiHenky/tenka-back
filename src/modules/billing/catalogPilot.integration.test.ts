import { afterEach, expect, test } from 'vitest';
import { prisma } from '../../config/database';
import { truncateIntegrationBillingData } from '../../test/integration/cleanup';
import { loadCatalogManifestDraft, approveCatalogManifestRelease } from './catalogDraft';
import { activateCatalogRelease, getActiveBillingCatalog, billingReconciliationProducts } from './catalog';
import { MX_2026_09_V1_CATALOG_MANIFEST as legacy } from './manifests/mx-2026-09-v1';
import { MX_2026_10_GOOGLE_3_QUARTERLY_PREVIEW_V2 as pilot } from './manifests/mx-2026-10-google-3-quarterly-preview-v2';

afterEach(async () => {
  await prisma.$transaction(async (tx) => {
    await truncateIntegrationBillingData(tx);
    await tx.billingProductCatalog.deleteMany();
    await tx.billingCatalogRelease.deleteMany();
  });
});

test('activates a quarterly-only pilot atomically while keeping legacy recognition and 84 checkout variants', async () => {
  await expect(prisma.billingCatalogRelease.create({ data: {
    environment: 'PRODUCTION', version: pilot.version,
  } })).rejects.toThrow('PREVIEW-only');
  const old = await loadCatalogManifestDraft(prisma, 'PREVIEW', legacy);
  await approveCatalogManifestRelease(prisma, 'PREVIEW', legacy);
  await activateCatalogRelease(old.id, prisma);
  const next = await loadCatalogManifestDraft(prisma, 'PREVIEW', pilot);
  expect((await getActiveBillingCatalog('PREVIEW', prisma)).release?.id).toBe(old.id);
  await approveCatalogManifestRelease(prisma, 'PREVIEW', pilot);
  await activateCatalogRelease(next.id, prisma);
  await activateCatalogRelease(next.id, prisma);
  const catalog = await getActiveBillingCatalog('PREVIEW', prisma);
  expect(catalog.release?.version).toBe(pilot.version);
  expect(catalog.release?.products).toHaveLength(84);
  expect(await prisma.billingCatalogRelease.count({ where: { environment: 'PREVIEW', status: 'ACTIVE' } })).toBe(1);
  expect(await prisma.billingCatalogRelease.findUniqueOrThrow({ where: { id: old.id } })).toMatchObject({ status: 'RETIRED' });
  const google = catalog.release!.products.filter(({ store, capacity }) => store === 'GOOGLE' && capacity === 3);
  expect(google.find(({ billingInterval }) => billingInterval === 'MONTHLY')).toMatchObject({
    revenueCatOfferingId: 'capacity_3', revenueCatProductIdentifier: 'tenka_capacity_3:monthly',
  });
  expect(google.find(({ billingInterval }) => billingInterval === 'QUARTERLY')).toMatchObject({
    revenueCatOfferingId: 'capacity_3_preview_v2', revenueCatProductIdentifier: 'tenka_capacity_3_quarterly:quarterly',
  });
  expect(google.find(({ billingInterval }) => billingInterval === 'ANNUAL')).toMatchObject({ revenueCatOfferingId: 'capacity_3' });
  expect(billingReconciliationProducts(catalog).find(({ revenueCatProductIdentifier }) =>
    revenueCatProductIdentifier === 'tenka_capacity_3:quarterly')).toMatchObject({ capacity: 3, billingInterval: 'QUARTERLY' });
  await expect(prisma.billingCatalogRelease.update({ where: { id: next.id }, data: { environment: 'PRODUCTION' } }))
    .rejects.toThrow('PREVIEW-only');
  const monthly = google.find(({ billingInterval }) => billingInterval === 'MONTHLY')!;
  await expect(prisma.billingProductCatalog.update({ where: { id: monthly.id! }, data: { revenueCatOfferingId: 'capacity_3_preview_v2' } }))
    .rejects.toThrow('offering_id_check');
}, 30_000);
