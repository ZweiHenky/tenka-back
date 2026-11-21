import { env } from '../../config/env';
import { prisma } from '../../config/database';
import type { PrismaClient } from '../../generated/prisma/client';
import { AppError, NotFoundError, ValidationError } from '../../utils/errors';
import type {
  BillingCatalogDto,
  BillingCatalogProductInput,
  BillingEnvironmentName,
  BillingIntervalName,
  BillingStoreName,
} from './types';
import { resolvePurchasesEnabled } from './operationalControlService';
import { assertCatalogEnvironment, GOOGLE_THREE_PREVIEW_OFFERING, GOOGLE_THREE_QUARTERLY_PREVIEW_VERSION } from './catalogVersions';
import { MX_2026_09_V1_CATALOG_MANIFEST } from './manifests/mx-2026-09-v1';

const CAPACITIES = Array.from({ length: 14 }, (_, index) => index + 2);
const STORES: BillingStoreName[] = ['APPLE', 'GOOGLE'];
const INTERVALS: Array<{
  interval: BillingIntervalName;
  months: number;
  packageId: string;
  googleBasePlanId: string;
  appleProductSuffix: string;
}> = [
  { interval: 'MONTHLY', months: 1, packageId: '$rc_monthly', googleBasePlanId: 'monthly', appleProductSuffix: 'monthly' },
  { interval: 'QUARTERLY', months: 3, packageId: '$rc_three_month', googleBasePlanId: 'quarterly', appleProductSuffix: 'quarterly' },
  { interval: 'ANNUAL', months: 12, packageId: '$rc_annual', googleBasePlanId: 'annual', appleProductSuffix: 'annual' },
];

export const BILLING_CATALOG_PHYSICAL_PRODUCT_COUNT = CAPACITIES.length * INTERVALS.length * STORES.length;

type BillingCatalogClient = Pick<PrismaClient, 'billingCatalogRelease' | 'billingOperationalControl'>;

function matrixKey(product: BillingCatalogProductInput): string {
  return `${product.capacity}:${product.billingInterval}:${product.store}`;
}

export function validateCatalogProducts(products: ReadonlyArray<BillingCatalogProductInput>, version?: string): void {
  if (products.length !== BILLING_CATALOG_PHYSICAL_PRODUCT_COUNT || products.some((product) => !product.active)) {
    throw new ValidationError(`La release debe contener exactamente ${BILLING_CATALOG_PHYSICAL_PRODUCT_COUNT} variantes físicas activas`);
  }

  const observed = new Set<string>();
  for (const product of products) {
    const interval = INTERVALS.find(({ interval: candidate }) => candidate === product.billingInterval);
    if (!CAPACITIES.includes(product.capacity) || !interval || !STORES.includes(product.store)) {
      throw new ValidationError('La release contiene una combinación de capacidad, periodicidad o tienda desconocida');
    }
    const pilotGoogleThree = version === GOOGLE_THREE_QUARTERLY_PREVIEW_VERSION
      && product.store === 'GOOGLE' && product.capacity === 3 && product.billingInterval === 'QUARTERLY';
    const expectedOffering = pilotGoogleThree ? GOOGLE_THREE_PREVIEW_OFFERING : `capacity_${product.capacity}`;
    if (product.logicalProductId !== `tenka_capacity_${product.capacity}`
      || product.revenueCatOfferingId !== expectedOffering
      || product.revenueCatPackageId !== interval.packageId
      || product.intervalMonths !== interval.months) {
      throw new ValidationError('La release contiene un mapeo lógico inconsistente');
    }
    const expectedBasePlan = product.store === 'GOOGLE' ? interval.googleBasePlanId : null;
    if (product.basePlanId !== expectedBasePlan) {
      throw new ValidationError('La release contiene un plan base incompatible con la tienda o periodicidad');
    }
    const expectedStoreProductId = product.store === 'APPLE'
      ? `studio.tenka.capacity${product.capacity}.${interval.appleProductSuffix}.v1`
      : pilotGoogleThree && product.billingInterval === 'QUARTERLY'
        ? 'tenka_capacity_3_quarterly' : product.logicalProductId;
    const expectedRevenueCatProductIdentifier = product.store === 'APPLE'
      ? expectedStoreProductId
      : `${expectedStoreProductId}:${interval.googleBasePlanId}`;
    if (product.storeProductId !== expectedStoreProductId
      || product.revenueCatProductIdentifier !== expectedRevenueCatProductIdentifier) {
      throw new ValidationError('La release contiene un mapeo físico inconsistente');
    }

    const key = matrixKey(product);
    if (observed.has(key)) throw new ValidationError(`La release repite la variante ${key}`);
    observed.add(key);
  }

  for (const capacity of CAPACITIES) {
    for (const { interval } of INTERVALS) {
      for (const store of STORES) {
        const key = `${capacity}:${interval}:${store}`;
        if (!observed.has(key)) throw new ValidationError(`Falta la variante ${key}`);
      }
    }
  }
}

export function billingEnvironmentForApp(appEnvironment = env.APP_ENV): BillingEnvironmentName {
  return appEnvironment === 'production' ? 'PRODUCTION' : 'PREVIEW';
}

export async function activateCatalogRelease(releaseId: string, client: PrismaClient = prisma): Promise<void> {
  await client.$transaction(async (tx) => {
    const candidate = await tx.billingCatalogRelease.findUnique({
      where: { id: releaseId },
      select: { environment: true },
    });
    if (!candidate) throw new NotFoundError('Release de catálogo');

    await tx.$executeRawUnsafe(
      'SELECT pg_advisory_xact_lock(hashtext($1))',
      `billing-catalog:${candidate.environment}`,
    );
    const release = await tx.billingCatalogRelease.findUnique({
      where: { id: releaseId },
      include: { products: true },
    });
    if (!release) throw new NotFoundError('Release de catálogo');
    assertCatalogEnvironment(release.version, release.environment);
    if (release.status === 'ACTIVE') {
      if (!release.approvedAt || !release.activatedAt) {
        throw new ValidationError('La release ACTIVE tiene fechas de control inconsistentes');
      }
      validateCatalogProducts(release.products, release.version);
      return;
    }
    if (release.status !== 'DRAFT') throw new ValidationError('Solo una release DRAFT puede activarse');
    if (!release.approvedAt) throw new ValidationError('La release debe estar aprobada antes de activarse');
    validateCatalogProducts(release.products, release.version);

    await tx.billingCatalogRelease.updateMany({
      where: { environment: release.environment, status: 'ACTIVE' },
      data: { status: 'RETIRED' },
    });
    await tx.billingCatalogRelease.update({
      where: { id: release.id },
      data: { status: 'ACTIVE', activatedAt: new Date() },
    });
  });
}

export async function getActiveBillingCatalog(
  environment: BillingEnvironmentName = billingEnvironmentForApp(),
  client: BillingCatalogClient = prisma,
): Promise<BillingCatalogDto> {
  const release = await client.billingCatalogRelease.findFirst({
    where: { environment, status: 'ACTIVE' },
    select: {
      id: true,
      version: true,
      products: {
        where: { active: true },
        orderBy: [{ capacity: 'asc' }, { billingInterval: 'asc' }, { store: 'asc' }],
        select: {
          id: true,
          logicalProductId: true,
          store: true,
          storeProductId: true,
          basePlanId: true,
          revenueCatOfferingId: true,
          revenueCatPackageId: true,
          revenueCatProductIdentifier: true,
          capacity: true,
          billingInterval: true,
          intervalMonths: true,
          active: true,
        },
      },
    },
  });

  if (!release) return { available: false, environment, release: null, purchasesEnabled: false };
  try {
    assertCatalogEnvironment(release.version, environment);
    validateCatalogProducts(release.products, release.version);
  } catch (error) {
    throw new AppError(503, 'El catálogo de billing activo no es válido', 'BILLING_CATALOG_INVALID', {
      releaseId: release.id,
      reason: error instanceof Error ? error.message : 'unknown',
    });
  }

  return {
    available: true,
    environment,
    release: { id: release.id, version: release.version, products: release.products },
    purchasesEnabled: await resolvePurchasesEnabled(environment, true, client),
  };
}

// Read-only recognition of approved historical purchases, never new checkout
// options. In particular legacy tenka_capacity_3:quarterly remains known after
// the pilot replaces that purchasable matrix cell with the separate product.
export function billingReconciliationProducts(catalog: BillingCatalogDto): BillingCatalogProductInput[] {
  if (!catalog.release) return [];
  const products = [...catalog.release.products];
  if (catalog.release.version !== GOOGLE_THREE_QUARTERLY_PREVIEW_VERSION) return products;
  assertCatalogEnvironment(catalog.release.version, catalog.environment);
  const keys = new Set(products.map((product) => `${product.store}:${product.revenueCatProductIdentifier}`));
  for (const product of MX_2026_09_V1_CATALOG_MANIFEST.products) {
    const key = `${product.store}:${product.revenueCatProductIdentifier}`;
    if (!keys.has(key)) products.push({ ...product });
  }
  return products;
}
