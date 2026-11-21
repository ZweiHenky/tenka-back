import { afterEach, describe, expect, test, vi } from 'vitest';
import { prisma } from '../../config/database';
import { truncateIntegrationBillingData } from '../../test/integration/cleanup';
import type { PrismaClient } from '../../generated/prisma/client';
import { configureRawQuerySchema } from '../../utils/rawDatabaseSchema';

const confirmationMocks = vi.hoisted(() => ({ catalog: vi.fn(), account: vi.fn(), paid: vi.fn() }));
vi.mock('./catalog', () => ({
  billingEnvironmentForApp: () => 'PREVIEW', getActiveBillingCatalog: confirmationMocks.catalog,
}));
vi.mock('./paidAccessShadow', () => ({ resolvePaidAccessShadowInTransaction: confirmationMocks.paid }));
vi.mock('./service', async (importOriginal) => ({
  ...await importOriginal<typeof import('./service')>(), ensureBillingAccount: confirmationMocks.account,
}));
import { confirmBillingChange, previewBillingChange } from './changePreviewService';
import { checkoutAttemptWorkerInternals } from './checkoutAttemptWorker';
import { effectiveAccessMaterializerInternals } from './effectiveAccessMaterializer';

const PREFIX = 'it-billing-change-operation';
const HASH = 'a'.repeat(64);

async function seedVerifiedEvidence() {
  await prisma.billingCatalogRelease.create({
    data: {
      id: `${PREFIX}-release`, version: `${PREFIX}-v1`, environment: 'PREVIEW',
      products: {
        create: [
          {
            id: 'source', logicalProductId: 'tenka_capacity_3', store: 'GOOGLE',
            storeProductId: 'tenka_capacity_3', basePlanId: 'monthly',
            revenueCatOfferingId: 'capacity_3', revenueCatPackageId: '$rc_monthly',
            revenueCatProductIdentifier: 'tenka_capacity_3:monthly', capacity: 3,
            billingInterval: 'MONTHLY', intervalMonths: 1,
          },
          {
            id: 'intermediate', logicalProductId: 'tenka_capacity_6', store: 'GOOGLE',
            storeProductId: 'tenka_capacity_6', basePlanId: 'monthly',
            revenueCatOfferingId: 'capacity_6', revenueCatPackageId: '$rc_monthly',
            revenueCatProductIdentifier: 'tenka_capacity_6:monthly', capacity: 6,
            billingInterval: 'MONTHLY', intervalMonths: 1,
          },
          {
            id: 'target', logicalProductId: 'tenka_capacity_6', store: 'GOOGLE',
            storeProductId: 'tenka_capacity_6_annual', basePlanId: 'annual',
            revenueCatOfferingId: 'capacity_6', revenueCatPackageId: '$rc_annual',
            revenueCatProductIdentifier: 'tenka_capacity_6_annual:annual', capacity: 6,
            billingInterval: 'ANNUAL', intervalMonths: 12,
          },
        ],
      },
    },
  });
  const account = await prisma.billingAccount.create({
    data: { id: `${PREFIX}-account`, ownerUserIdSnapshot: `${PREFIX}-owner` },
  });
  const [chain, otherChain, appleChain] = await Promise.all([
    prisma.billingProviderSubscriptionChain.create({
      data: {
        id: `${PREFIX}-chain`, billingAccountId: account.id,
        store: 'GOOGLE', providerChainReference: `${PREFIX}-google`,
      },
    }),
    prisma.billingProviderSubscriptionChain.create({
      data: {
        id: `${PREFIX}-other-chain`, billingAccountId: account.id,
        store: 'GOOGLE', providerChainReference: `${PREFIX}-other-google`,
      },
    }),
    prisma.billingProviderSubscriptionChain.create({
      data: {
        id: `${PREFIX}-apple-chain`, billingAccountId: account.id,
        store: 'APPLE', providerChainReference: `${PREFIX}-apple`,
      },
    }),
  ]);
  return { account, chain, otherChain, appleChain };
}

async function createVerifiedChangeEvidence(input: {
  accountId: string;
  operationId: string;
  chainId: string;
  purpose: 'PRODUCT_CHANGE_FIRST_STEP' | 'PRODUCT_CHANGE_FINAL_STEP';
  suffix: string;
  startedAt?: Date;
}) {
  const finalStep = input.purpose === 'PRODUCT_CHANGE_FINAL_STEP';
  const attempt = await prisma.billingCheckoutAttempt.create({
    data: {
      id: `${PREFIX}-attempt-${input.suffix}`, billingAccountId: input.accountId,
      changeOperationId: input.operationId, purpose: input.purpose,
      store: 'GOOGLE', catalogReleaseIdSnapshot: `${PREFIX}-release`,
      logicalProductIdSnapshot: 'tenka_capacity_6',
      billingIntervalSnapshot: finalStep ? 'ANNUAL' : 'MONTHLY',
      targetCapacitySnapshot: 6, offeringIdSnapshot: 'capacity_6',
      packageIdSnapshot: finalStep ? '$rc_annual' : '$rc_monthly',
      storeProductIdSnapshot: finalStep ? 'tenka_capacity_6_annual' : 'tenka_capacity_6', basePlanIdSnapshot: finalStep ? 'annual' : 'monthly',
      revenueCatProductIdentifierSnapshot: finalStep ? 'tenka_capacity_6_annual:annual' : 'tenka_capacity_6:monthly',
      idempotencyKey: `${PREFIX}-attempt-${input.suffix}-key`, requestFingerprint: HASH, startedAt: input.startedAt ?? new Date(),
    },
  });
  return prisma.billingVerification.create({
    data: {
      id: `${PREFIX}-verification-${input.suffix}`, billingAccountId: input.accountId, checkoutAttemptId: attempt.id,
      store: 'GOOGLE', idempotencyKey: `${PREFIX}-verification-${input.suffix}-key`, requestFingerprint: HASH,
      providerSubscriptionChainId: input.chainId, status: 'VERIFIED', requestedAt: new Date(),
      verifiedAt: new Date(),
    },
  });
}

function operationData(billingAccountId: string, providerSubscriptionChainId: string, suffix = 'main') {
  return {
    id: `${PREFIX}-${suffix}`,
    billingAccountId,
    providerSubscriptionChainId,
    store: 'GOOGLE' as const,
    idempotencyKey: `${PREFIX}-${suffix}-key`,
    requestFingerprint: HASH,
    type: 'GOOGLE_TWO_STEP' as const,
    sourceVariantId: 'source',
    intermediateVariantId: 'intermediate',
    targetVariantId: 'target',
  };
}

afterEach(async () => {
  await prisma.$transaction(async (tx) => {
    await truncateIntegrationBillingData(tx);
    await tx.billingProductCatalog.deleteMany({ where: { catalogReleaseId: `${PREFIX}-release` } });
    await tx.billingCatalogRelease.deleteMany({ where: { id: `${PREFIX}-release` } });
  });
});

describe('billing change operation database invariants', () => {
  test.each([false, true])('confirms and canonically closes a single capacity change (downgrade=%s)', async (downgrade) => {
    const { account, chain } = await seedVerifiedEvidence();
    const release = await prisma.billingCatalogRelease.findUniqueOrThrow({ where: { id: `${PREFIX}-release` }, include: { products: true } });
    const source = release.products.find(({ id }) => id === (downgrade ? 'intermediate' : 'source'))!;
    const target = release.products.find(({ id }) => id === (downgrade ? 'source' : 'intermediate'))!;
    const [{ now }] = await prisma.$queryRaw<Array<{ now: Date }>>`SELECT date_trunc('milliseconds', NOW()) AS now`;
    const end = new Date(now.getTime() + 86_400_000);
    const subscription = await prisma.billingProviderSubscription.create({ data: {
      providerSubscriptionChainId: chain.id, providerSubscriptionKey: `${PREFIX}-single-source`, store: 'GOOGLE', storeEnvironment: 'SANDBOX',
      providerStatus: 'ACTIVE', providerStatusUpdatedAt: now, entitlementActive: true, ownershipType: 'PURCHASED', canonicalEvidenceReference: HASH,
    } });
    const transaction = await prisma.billingTransaction.create({ data: {
      billingAccountId: account.id, providerSubscriptionId: subscription.id, store: 'GOOGLE', storeEnvironment: 'SANDBOX',
      providerTransactionId: `${PREFIX}-single-source-tx`, eventType: 'INITIAL_PURCHASE', purchasedAt: now,
      logicalProductId: source.logicalProductId, storeProductId: source.storeProductId, basePlanId: source.basePlanId,
      capacity: source.capacity, billingInterval: source.billingInterval,
    } });
    const providerPeriod = await prisma.billingProviderPeriod.create({ data: {
      billingAccountId: account.id, providerSubscriptionId: subscription.id, billingTransactionId: transaction.id,
      store: 'GOOGLE', storeEnvironment: 'SANDBOX', providerPeriodKey: `${PREFIX}-single-period`, dedupeKey: `${PREFIX}-single-period`,
      providerPeriodStart: now, providerPeriodEnd: end, providerStatus: 'ACTIVE', entitlementActive: true,
      logicalProductId: source.logicalProductId, storeProductId: source.storeProductId, basePlanId: source.basePlanId,
      capacity: source.capacity, billingInterval: source.billingInterval,
    } });
    const period = await prisma.billingPeriod.create({ data: {
      billingAccountId: account.id, source: 'STORE', materializationKey: `${PREFIX}-single-period`,
      logicalProductIdSnapshot: source.logicalProductId, capacityAtStart: source.capacity, billingIntervalAtStart: source.billingInterval,
      effectiveStart: now, effectiveEnd: end, providerStartedAt: now, primaryProviderPeriodId: providerPeriod.id,
      providerSources: { create: { billingProviderPeriodId: providerPeriod.id, isPrimary: true } },
    } });
    confirmationMocks.account.mockResolvedValue(account);
    confirmationMocks.catalog.mockResolvedValue({ available: true, purchasesEnabled: true, release });
    confirmationMocks.paid.mockResolvedValue({ state: 'PAID', capacity: source.capacity, assignments: [] });
    const client = { $transaction: (callback: (tx: unknown) => Promise<unknown>, options: object) => prisma.$transaction(async (tx) => {
      return callback(new Proxy(tx, { get(object, key) {
        if (key === 'user') return { findUnique: async () => ({ rol: 'LIGA' }) };
        return Reflect.get(object, key);
      } }));
    }, options) } as unknown as PrismaClient;
    const actor = { userId: `${PREFIX}-owner`, requestId: `${PREFIX}-single` };
    const preview = await previewBillingChange({ change: { logicalProductId: target.logicalProductId, billingInterval: target.billingInterval }, actor }, client);
    const request = { confirm: { targetVariantId: target.id, expectedSourceVariantId: source.id, previewFingerprint: preview.previewFingerprint }, idempotencyKey: `${PREFIX}-single-confirm`, actor };
    const result = await confirmBillingChange(request, client);
    expect(result.instruction.replacementMode).toBe(downgrade ? 'DEFERRED' : 'CHARGE_PRORATED_PRICE');
    await expect(confirmBillingChange(request, client)).resolves.toMatchObject({ operation: result.operation, attempt: result.attempt });
    const normalized = { issues: [], subscriptions: [{
      providerChainReference: chain.providerChainReference, storeEnvironment: 'SANDBOX', ownershipType: 'PURCHASED',
      providerStatus: 'ACTIVE', entitlementActive: true, eligibleForNewAccess: true, pendingPayment: false,
      canonicalEvidenceReference: HASH, currentProduct: source, pendingProduct: null, transactions: [], periods: [],
    }] };
    const reconcile = (evidence: unknown) => prisma.$transaction(async (tx) => {
      await configureRawQuerySchema(tx);
      const [{ observedAt }] = await tx.$queryRaw<Array<{ observedAt: Date }>>`SELECT NOW() AS "observedAt"`;
      await effectiveAccessMaterializerInternals.reconcileGoogleTwoStepChangeOperation(tx, account.id, evidence as never, observedAt);
    });
    await reconcile(normalized);
    expect((await prisma.billingChangeOperation.findUniqueOrThrow({ where: { id: result.operation.id } })).status).toBe('FIRST_PURCHASE_PENDING');
    await reconcile({ ...normalized, subscriptions: [{ ...normalized.subscriptions[0],
      currentProduct: downgrade ? source : target, pendingProduct: downgrade ? target : null, pendingEffectiveAt: downgrade ? end : null,
    }] });
    expect(await prisma.billingChangeOperation.findUniqueOrThrow({ where: { id: result.operation.id } })).toMatchObject({
      type: 'GOOGLE_CAPACITY_CHANGE', status: downgrade ? 'SCHEDULED' : 'COMPLETED', firstVerificationId: expect.any(String), secondVerificationId: null,
      sourceBillingPeriodId: period.id,
    });
    const verifiedAttempt = await prisma.billingCheckoutAttempt.findUniqueOrThrow({ where: { id: result.attempt.id } });
    expect(verifiedAttempt).toMatchObject({ status: 'VERIFIED' });
    expect(verifiedAttempt.startedAt).toEqual((await prisma.billingChangeOperation.findUniqueOrThrow({ where: { id: result.operation.id } })).createdAt);
    if (downgrade) {
      await reconcile({ ...normalized, subscriptions: [{ ...normalized.subscriptions[0], currentProduct: target }] });
      expect(await prisma.billingChangeOperation.findUniqueOrThrow({ where: { id: result.operation.id } })).toMatchObject({ status: 'COMPLETED', nextReconciliationAt: null });
    }
    expect(await prisma.billingCheckoutAttempt.count({ where: { changeOperationId: result.operation.id } })).toBe(1);
    expect(await prisma.billingPeriod.findUniqueOrThrow({ where: { id: period.id } })).toMatchObject({ capacityAtStart: source.capacity });
  }, 40_000);

  test('recovers an expired scheduled target from canonical history and clears its followup without recreating access', async () => {
    const { account, chain, otherChain } = await seedVerifiedEvidence();
    const [{ now }] = await prisma.$queryRaw<Array<{ now: Date }>>`SELECT date_trunc('milliseconds', NOW()) AS now`;
    const started = new Date(now.getTime() - 60 * 60_000);
    const effectiveAt = new Date(started.getTime() + 60_000);
    const operation = await prisma.billingChangeOperation.create({ data: {
      ...operationData(account.id, chain.id, 'historical-schedule'), createdAt: started, status: 'FIRST_PURCHASE_PENDING',
    } });
    await prisma.billingChangeOperation.update({ where: { id: operation.id }, data: { status: 'FIRST_VERIFICATION_PENDING', version: { increment: 1 } } });
    const first = await createVerifiedChangeEvidence({ accountId: account.id, operationId: operation.id, chainId: chain.id,
      purpose: 'PRODUCT_CHANGE_FIRST_STEP', suffix: 'historical-first', startedAt: started });
    await prisma.billingChangeOperation.update({ where: { id: operation.id }, data: { status: 'FIRST_VERIFIED', firstVerificationId: first.id, version: { increment: 1 } } });
    await prisma.billingChangeOperation.update({ where: { id: operation.id }, data: { status: 'SECOND_STEP_PENDING', version: { increment: 1 } } });
    const final = await createVerifiedChangeEvidence({ accountId: account.id, operationId: operation.id, chainId: chain.id,
      purpose: 'PRODUCT_CHANGE_FINAL_STEP', suffix: 'historical-final', startedAt: new Date(started.getTime() + 30_000) });
    await prisma.billingCheckoutAttempt.update({ where: { id: final.checkoutAttemptId }, data: { status: 'VERIFIED', terminalAt: now, version: { increment: 1 } } });
    const scheduled = await prisma.billingChangeOperation.update({ where: { id: operation.id }, data: {
      status: 'SCHEDULED', secondVerificationId: final.id, scheduledAt: effectiveAt, version: { increment: 1 },
    } });
    expect(scheduled.nextReconciliationAt).not.toBeNull();
    const variant = await prisma.billingProductCatalog.findUniqueOrThrow({ where: { id: 'target' } });
    const common = { storeEnvironment: 'SANDBOX', ownershipType: 'PURCHASED', providerStatus: 'EXPIRED',
      canonicalEvidenceReference: HASH, entitlementActive: false, pendingPayment: false, eligibleForNewAccess: false,
      transactions: [], periods: [] };
    const normalized = { customerId: account.id, observedAt: now, issues: [], subscriptions: [
      { ...common, providerChainReference: chain.providerChainReference, providerAccessEndsAt: effectiveAt },
      { ...common, providerChainReference: otherChain.providerChainReference,
        transactions: [{ ...variant, providerTransactionId: 'history-target', purchasedAt: effectiveAt }],
        periods: [{ ...variant, providerTransactionId: 'history-target', providerPeriodStart: effectiveAt,
          providerPeriodEnd: new Date(effectiveAt.getTime() + 600_000), canonicalEvidenceReference: HASH }],
      },
    ] };
    await prisma.$transaction(async (tx) => {
      await configureRawQuerySchema(tx);
      await effectiveAccessMaterializerInternals.reconcileGoogleTwoStepChangeOperation(tx, account.id, normalized as never, now);
    });
    expect(await prisma.billingChangeOperation.findUniqueOrThrow({ where: { id: operation.id } })).toMatchObject({
      status: 'COMPLETED', completedAt: effectiveAt, nextReconciliationAt: null, reconciliationLeaseUntil: null,
    });
    expect(await prisma.billingPeriod.count({ where: { billingAccountId: account.id } })).toBe(0);
    expect(await prisma.billingVerification.findUniqueOrThrow({ where: { id: final.id } })).toMatchObject({ status: 'VERIFIED' });
    const closedVersion = (await prisma.billingChangeOperation.findUniqueOrThrow({ where: { id: operation.id } })).version;
    await prisma.$transaction(async (tx) => {
      await configureRawQuerySchema(tx);
      await effectiveAccessMaterializerInternals.reconcileGoogleTwoStepChangeOperation(tx, account.id, normalized as never, now);
    });
    expect((await prisma.billingChangeOperation.findUniqueOrThrow({ where: { id: operation.id } })).version).toBe(closedVersion);
  }, 30_000);

  test('atomically closes an expired final attempt, preserves first evidence and releases active-operation uniqueness', async () => {
    const { account, chain } = await seedVerifiedEvidence();
    const [{ now }] = await prisma.$transaction(async (tx) => {
      await configureRawQuerySchema(tx);
      return tx.$queryRaw<Array<{ now: Date }>>`SELECT date_trunc('milliseconds', NOW()) AS now`;
    });
    const startedAt = new Date(now.getTime() - 3 * 60 * 60_000);
    const operation = await prisma.billingChangeOperation.create({
      data: { ...operationData(account.id, chain.id), status: 'FIRST_PURCHASE_PENDING', createdAt: startedAt },
    });
    await prisma.billingChangeOperation.update({
      where: { id: operation.id }, data: { status: 'FIRST_VERIFICATION_PENDING', version: { increment: 1 } },
    });
    const first = await createVerifiedChangeEvidence({
      accountId: account.id, operationId: operation.id, chainId: chain.id,
      purpose: 'PRODUCT_CHANGE_FIRST_STEP', suffix: 'settled-first',
    });
    await prisma.billingChangeOperation.update({
      where: { id: operation.id }, data: { status: 'FIRST_VERIFIED', firstVerificationId: first.id, version: { increment: 1 } },
    });
    await prisma.billingChangeOperation.update({
      where: { id: operation.id }, data: { status: 'SECOND_STEP_PENDING', version: { increment: 1 } },
    });
    await prisma.billingProviderSubscription.create({ data: {
      providerSubscriptionChainId: chain.id, providerSubscriptionKey: `${PREFIX}-settled-source`,
      store: 'GOOGLE', storeEnvironment: 'SANDBOX', ownershipType: 'PURCHASED',
      providerStatus: 'EXPIRED', entitlementActive: false, canonicalEvidenceReference: HASH,
      providerStatusUpdatedAt: now, providerAccessEndsAt: new Date(now.getTime() - 2 * 60 * 60_000),
      currentLogicalProductId: 'tenka_capacity_6', currentStoreProductId: 'tenka_capacity_6', currentBasePlanId: 'monthly',
      currentCapacity: 6, currentBillingInterval: 'MONTHLY',
    } });
    await prisma.billingRevenueCatReconciliation.create({ data: { billingAccountId: account.id, lastSucceededAt: now } });
    const attempt = await prisma.billingCheckoutAttempt.create({ data: {
      billingAccountId: account.id, changeOperationId: operation.id, purpose: 'PRODUCT_CHANGE_FINAL_STEP',
      store: 'GOOGLE', status: 'VERIFICATION_PENDING', startedAt, sdkOutcomeAt: startedAt, nextVerificationAt: now,
      lockedBy: 'settled-worker', leaseUntil: new Date(now.getTime() + 300_000), lastVerificationAt: now,
      catalogReleaseIdSnapshot: `${PREFIX}-release`, logicalProductIdSnapshot: 'tenka_capacity_6',
      billingIntervalSnapshot: 'ANNUAL', targetCapacitySnapshot: 6, offeringIdSnapshot: 'capacity_6', packageIdSnapshot: '$rc_annual',
      storeProductIdSnapshot: 'tenka_capacity_6_annual', basePlanIdSnapshot: 'annual', revenueCatProductIdentifierSnapshot: 'tenka_capacity_6_annual:annual',
      idempotencyKey: `${PREFIX}-settled-final`, requestFingerprint: HASH,
    } });
    const finalVerification = await prisma.billingVerification.create({ data: {
      billingAccountId: account.id, checkoutAttemptId: attempt.id, store: 'GOOGLE', requestedAt: startedAt,
      idempotencyKey: `${PREFIX}-settled-verification`, requestFingerprint: HASH,
    } });
    const claimed = { ...attempt, lastVerificationAt: now };
    await expect(checkoutAttemptWorkerInternals.closeExpiredAmbiguousFinalStep(claimed, 'settled-worker', prisma)).resolves.toBe(true);
    await expect(checkoutAttemptWorkerInternals.closeExpiredAmbiguousFinalStep(claimed, 'settled-worker', prisma)).resolves.toBe(false);
    expect(await prisma.billingCheckoutAttempt.findUniqueOrThrow({ where: { id: attempt.id } })).toMatchObject({
      status: 'ABANDONED', nextVerificationAt: null, lockedBy: null,
    });
    expect(await prisma.billingVerification.findUniqueOrThrow({ where: { id: finalVerification.id } })).toMatchObject({ status: 'REJECTED', verifiedAt: null });
    expect(await prisma.billingChangeOperation.findUniqueOrThrow({ where: { id: operation.id } })).toMatchObject({ status: 'ABANDONED', firstVerificationId: first.id });
    expect(await prisma.billingVerification.findUniqueOrThrow({ where: { id: first.id } })).toMatchObject({ status: 'VERIFIED' });
    await expect(prisma.billingChangeOperation.create({ data: operationData(account.id, chain.id, 'new-after-settled') })).resolves.toMatchObject({ status: 'DRAFT' });
  }, 30_000);

  test('accepts a different verification chain only with exact canonical replacement continuity', async () => {
    const { account, chain, otherChain } = await seedVerifiedEvidence();
    const operation = await prisma.billingChangeOperation.create({
      data: { ...operationData(account.id, chain.id), status: 'FIRST_PURCHASE_PENDING' },
    });
    await prisma.billingChangeOperation.update({
      where: { id: operation.id }, data: { status: 'FIRST_VERIFICATION_PENDING', version: { increment: 1 } },
    });
    const verification = await createVerifiedChangeEvidence({
      accountId: account.id, operationId: operation.id, chainId: otherChain.id,
      purpose: 'PRODUCT_CHANGE_FIRST_STEP', suffix: 'replacement',
    });
    const update = () => prisma.billingChangeOperation.update({
      where: { id: operation.id },
      data: { status: 'FIRST_VERIFIED', firstVerificationId: verification.id, version: { increment: 1 } },
    });
    await expect(update()).rejects.toThrow('verification must be verified evidence');
    const boundary = new Date(operation.createdAt.getTime() + 60_000);
    const common = {
      store: 'GOOGLE' as const, storeEnvironment: 'SANDBOX' as const,
      providerStatusUpdatedAt: boundary, ownershipType: 'PURCHASED' as const,
      canonicalEvidenceReference: HASH,
    };
    await prisma.billingProviderSubscription.create({ data: {
      ...common, providerSubscriptionChainId: chain.id, providerSubscriptionKey: `${PREFIX}-original`,
      providerStatus: 'EXPIRED', entitlementActive: false, providerAccessEndsAt: boundary,
    } });
    const replacement = await prisma.billingProviderSubscription.create({ data: {
      ...common, providerSubscriptionChainId: otherChain.id, providerSubscriptionKey: `${PREFIX}-replacement`,
      providerStatus: 'ACTIVE', entitlementActive: true,
    } });
    // A purchase beyond the one-second provider precision bound is not sufficient.
    await prisma.billingTransaction.create({ data: {
      billingAccountId: account.id, providerSubscriptionId: replacement.id, store: 'GOOGLE', storeEnvironment: 'SANDBOX',
      providerTransactionId: `${PREFIX}-unrelated`, eventType: 'UNKNOWN',
      logicalProductId: 'tenka_capacity_6', storeProductId: 'tenka_capacity_6', basePlanId: 'monthly',
      capacity: 6, billingInterval: 'MONTHLY', purchasedAt: new Date(boundary.getTime() + 1_001),
    } });
    await expect(update()).rejects.toThrow('verification must be verified evidence');
    await prisma.billingTransaction.create({ data: {
      billingAccountId: account.id, providerSubscriptionId: replacement.id, store: 'GOOGLE', storeEnvironment: 'SANDBOX',
      providerTransactionId: `${PREFIX}-replacement-purchase`, eventType: 'UNKNOWN',
      logicalProductId: 'tenka_capacity_6', storeProductId: 'tenka_capacity_6', basePlanId: 'monthly',
      capacity: 6, billingInterval: 'MONTHLY', purchasedAt: new Date(boundary.getTime() + 22),
    } });
    await expect(update()).resolves.toMatchObject({ status: 'FIRST_VERIFIED', providerSubscriptionChainId: chain.id });
  }, 30_000);

  test('blocks a legacy annual preview before creating intent under the monthly-only rollout', async () => {
    const { account, chain } = await seedVerifiedEvidence();
    const release = await prisma.billingCatalogRelease.findUniqueOrThrow({
      where: { id: `${PREFIX}-release` }, include: { products: true },
    });
    confirmationMocks.account.mockResolvedValue(account);
    confirmationMocks.catalog.mockResolvedValue({ available: true, purchasesEnabled: true, release });
    confirmationMocks.paid.mockResolvedValue({ state: 'PAID', capacity: 3, assignments: [] });

    // Keep real PostgreSQL writes/triggers; isolate the already-verified access reads.
    // An older captured database time deterministically reproduces the mixed-clock failure.
    const client = {
      $transaction: (callback: (tx: unknown) => Promise<unknown>, options: object) => prisma.$transaction(async (tx) => {
        await configureRawQuerySchema(tx);
        const [{ now }] = await tx.$queryRaw<Array<{ now: Date }>>`
          SELECT date_trunc('milliseconds', NOW()) - INTERVAL '1 minute' AS now
        `;
        return callback(new Proxy(tx, {
          get(target, key) {
            if (key === 'user') return { findUnique: async () => ({ rol: 'LIGA' }) };
            if (key === 'billingPeriod') return { findFirst: async () => ({
              primaryProviderPeriod: {
                store: 'GOOGLE', storeEnvironment: 'SANDBOX', billingInterval: 'MONTHLY',
                storeProductId: 'tenka_capacity_3', basePlanId: 'monthly',
                subscription: { providerSubscriptionChainId: chain.id },
              },
            }) };
            if (key === '$queryRaw') return (sql: TemplateStringsArray, ...values: unknown[]) =>
              sql[0].includes('SELECT NOW()')
                ? Promise.resolve([{ now, verificationAt: new Date(now.getTime() + 300_000) }])
                : target.$queryRaw(sql, ...values);
            return Reflect.get(target, key);
          },
        }));
      }, options),
    } as unknown as PrismaClient;
    await expect(previewBillingChange({
      change: { logicalProductId: 'tenka_capacity_6', billingInterval: 'ANNUAL' },
      actor: { userId: `${PREFIX}-owner`, requestId: `${PREFIX}-preview` },
    }, client)).rejects.toMatchObject({ code: 'BILLING_MONTHLY_ONLY' });
    expect(await prisma.billingChangeOperation.count({ where: { billingAccountId: account.id } })).toBe(0);
    expect(await prisma.billingCheckoutAttempt.count({ where: { billingAccountId: account.id } })).toBe(0);
  });

  test('enforces normalized identity plus GOOGLE account and store membership', async () => {
    const { account, chain, otherChain, appleChain } = await seedVerifiedEvidence();

    await expect(prisma.billingChangeOperation.create({
      data: { ...operationData(account.id, chain.id, 'spaced-key'), idempotencyKey: ' spaced-key ' },
    })).rejects.toThrow();
    await expect(prisma.billingChangeOperation.create({
      data: { ...operationData(account.id, chain.id, 'uppercase-hash'), requestFingerprint: 'A'.repeat(64) },
    })).rejects.toThrow();
    await expect(prisma.billingChangeOperation.create({
      data: { ...operationData(account.id, appleChain.id, 'apple'), store: 'APPLE' },
    })).rejects.toThrow();

    const foreignAccount = await prisma.billingAccount.create({
      data: { id: `${PREFIX}-foreign-account`, ownerUserIdSnapshot: `${PREFIX}-foreign-owner` },
    });
    await expect(prisma.billingChangeOperation.create({
      data: operationData(foreignAccount.id, chain.id, 'foreign-account'),
    })).rejects.toThrow('chain must match account and store');
    await prisma.billingChangeOperation.create({ data: operationData(account.id, chain.id, 'active-main') });
    await expect(prisma.billingChangeOperation.create({
      data: operationData(account.id, otherChain.id, 'active-other-chain'),
    })).rejects.toThrow();
  });

  test('allows ordered progression and binds first verification exactly once', async () => {
    const { account, chain } = await seedVerifiedEvidence();
    const operation = await prisma.billingChangeOperation.create({
      data: operationData(account.id, chain.id),
    });

    await expect(prisma.billingChangeOperation.update({
      where: { id: operation.id }, data: { status: 'ABANDONED', version: { increment: 1 } },
    })).rejects.toThrow();
    await prisma.billingChangeOperation.update({
      where: { id: operation.id }, data: { status: 'DRAFT', lastErrorCode: 'RETRY', version: { increment: 1 } },
    });
    await prisma.billingChangeOperation.update({
      where: { id: operation.id }, data: { status: 'FIRST_PURCHASE_PENDING', version: { increment: 1 } },
    });
    await prisma.billingChangeOperation.update({
      where: { id: operation.id }, data: { status: 'FIRST_VERIFICATION_PENDING', version: { increment: 1 } },
    });
    const verification = await createVerifiedChangeEvidence({
      accountId: account.id, operationId: operation.id, chainId: chain.id,
      purpose: 'PRODUCT_CHANGE_FIRST_STEP', suffix: 'first',
    });

    const mismatchAccount = await prisma.billingAccount.create({
      data: { id: `${PREFIX}-mismatch-account`, ownerUserIdSnapshot: `${PREFIX}-mismatch-owner` },
    });
    const mismatchOperationChain = await prisma.billingProviderSubscriptionChain.create({
      data: {
        billingAccountId: mismatchAccount.id, store: 'GOOGLE',
        providerChainReference: `${PREFIX}-mismatch-operation-chain`,
      },
    });
    const mismatchEvidenceChain = await prisma.billingProviderSubscriptionChain.create({
      data: {
        billingAccountId: mismatchAccount.id, store: 'GOOGLE',
        providerChainReference: `${PREFIX}-mismatch-evidence-chain`,
      },
    });
    const mismatched = await prisma.billingChangeOperation.create({
      data: operationData(mismatchAccount.id, mismatchOperationChain.id, 'mismatched-evidence'),
    });
    await prisma.billingChangeOperation.update({
      where: { id: mismatched.id }, data: { status: 'FIRST_PURCHASE_PENDING', version: { increment: 1 } },
    });
    await prisma.billingChangeOperation.update({
      where: { id: mismatched.id }, data: { status: 'FIRST_VERIFICATION_PENDING', version: { increment: 1 } },
    });
    const mismatchedVerification = await createVerifiedChangeEvidence({
      accountId: mismatchAccount.id, operationId: mismatched.id, chainId: mismatchEvidenceChain.id,
      purpose: 'PRODUCT_CHANGE_FIRST_STEP', suffix: 'mismatched',
    });
    await expect(prisma.billingChangeOperation.update({
      where: { id: mismatched.id },
      data: { status: 'FIRST_VERIFIED', firstVerificationId: mismatchedVerification.id, version: { increment: 1 } },
    })).rejects.toThrow('verification must be verified evidence');

    await prisma.billingChangeOperation.update({
      where: { id: operation.id },
      data: { status: 'FIRST_VERIFIED', firstVerificationId: verification.id, version: { increment: 1 } },
    });
    await expect(prisma.billingChangeOperation.update({
      where: { id: operation.id }, data: { firstVerificationId: null, version: { increment: 1 } },
    })).rejects.toThrow('first verification is immutable');
    await prisma.billingChangeOperation.update({
      where: { id: operation.id }, data: { status: 'SECOND_STEP_PENDING', version: { increment: 1 } },
    });

    const scheduledAt = new Date('2026-10-07T12:00:00Z');
    const secondVerification = await createVerifiedChangeEvidence({
      accountId: account.id, operationId: operation.id, chainId: chain.id,
      purpose: 'PRODUCT_CHANGE_FINAL_STEP', suffix: 'final',
    });
    await expect(prisma.billingChangeOperation.update({
      where: { id: operation.id },
      data: {
        status: 'ABANDONED', abandonIdempotencyKey: `${PREFIX}-abandon-key`,
        abandonRequestFingerprint: HASH, version: { increment: 1 },
      },
    })).rejects.toThrow('active final attempt cannot be abandoned');
    await expect(prisma.billingChangeOperation.update({
      where: { id: operation.id }, data: { status: 'COMPLETED', completedAt: scheduledAt, version: { increment: 1 } },
    })).rejects.toThrow();
    await prisma.billingChangeOperation.update({
      where: { id: operation.id },
      data: {
        status: 'SCHEDULED', scheduledAt,
        secondVerificationId: secondVerification.id, version: { increment: 1 },
      },
    });
    await expect(prisma.billingChangeOperation.update({
      where: { id: operation.id },
      data: { scheduledAt: new Date('2026-10-07T12:00:02Z'), version: { increment: 1 } },
    })).rejects.toThrow('scheduled timestamp is immutable');
    await prisma.billingChangeOperation.update({
      where: { id: operation.id },
      data: { status: 'COMPLETED', completedAt: new Date('2026-10-07T11:59:59Z'), version: { increment: 1 } },
    });
    await expect(prisma.billingChangeOperation.update({
      where: { id: operation.id }, data: { lastErrorCode: null, version: { increment: 1 } },
    })).rejects.toThrow('terminal billing change operation');
    await expect(prisma.billingChangeOperation.delete({ where: { id: operation.id } }))
      .rejects.toThrow('cannot be deleted');
  }, 30_000);
});
