import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
const mocks = vi.hoisted(() => ({ catalog: vi.fn(), paid: vi.fn(), account: vi.fn() }));
vi.mock('../../config/database', () => ({ prisma: {} }));
vi.mock('../../utils/rawDatabaseSchema', () => ({ configureRawQuerySchema: vi.fn() }));
vi.mock('./service', () => ({ ensureBillingAccount: mocks.account, acquireBillingAccountLock: vi.fn() }));
vi.mock('./catalog', () => ({ billingEnvironmentForApp: () => 'PREVIEW', getActiveBillingCatalog: mocks.catalog }));
vi.mock('./paidAccessShadow', () => ({ resolvePaidAccessShadowInTransaction: mocks.paid }));
import { assertCommerceCapacity, assertMonthlyCommerce } from './monthlyCommercePolicy';
import { previewBillingChange, confirmBillingChange, confirmBillingChangeFinalStep } from './changePreviewService';
import { putBillingPurchaseSelection } from './purchaseSelectionService';
import { startBillingCheckout } from './checkoutService';

const actor = { userId: 'user', requestId: 'request' };
function setup() {
  const tx = {
    user: { findUnique: vi.fn().mockResolvedValue({ rol: 'LIGA' }) },
    billingChangeOperation: { findUnique: vi.fn().mockResolvedValue(null), findFirst: vi.fn().mockResolvedValue(null), create: vi.fn() },
    billingCheckoutAttempt: { findUnique: vi.fn().mockResolvedValue(null), create: vi.fn() },
    billingProductCatalog: { findUnique: vi.fn().mockResolvedValue({ logicalProductId: 'capacity_3', billingInterval: 'ANNUAL' }) },
    billingPurchaseSelection: { findFirst: vi.fn().mockResolvedValue({ id: 'selection', status: 'DRAFT', version: 1, billingInterval: 'ANNUAL' }), updateMany: vi.fn() },
    billingPeriod: { findFirst: vi.fn().mockResolvedValue(null) },
    billingProviderSubscription: { findFirst: vi.fn().mockResolvedValue(null) },
    billingLocalGrace: { findFirst: vi.fn().mockResolvedValue(null) },
    $queryRaw: vi.fn().mockResolvedValue([{ now: new Date(), verificationAt: new Date() }]),
  };
  const client = { $transaction: vi.fn((callback) => callback(tx)) };
  return { tx, client: client as never, transaction: client.$transaction };
}
beforeEach(() => {
  vi.clearAllMocks();
  mocks.account.mockResolvedValue({ id: 'billing' });
  mocks.catalog.mockResolvedValue({ available: true, purchasesEnabled: true, release: { id: 'release', products: [] } });
});

describe('monthly-only commerce rollout', () => {
  it('allows capacities 2 through 10 and rejects unavailable or invalid capacities', () => {
    for (let capacity = 2; capacity <= 10; capacity += 1) {
      expect(() => assertCommerceCapacity(capacity)).not.toThrow();
    }
    for (const capacity of [0, 1, 2.5, 11, 12, 13, 14, 15, NaN]) {
      expect(() => assertCommerceCapacity(capacity)).toThrow(expect.objectContaining({ code: 'BILLING_CAPACITY_LIMIT' }));
    }
  });

  it.each([11, 12, 13, 14, 15])('rejects a new monthly selection for %s divisions', async (capacity) => {
    const { client } = setup();
    mocks.catalog.mockResolvedValue({ available: true, release: { products: [{ logicalProductId: 'large', billingInterval: 'MONTHLY', capacity }] } });
    await expect(putBillingPurchaseSelection({ selection: { logicalProductId: 'large', billingInterval: 'MONTHLY', divisionIds: [], expectedVersion: 0 }, actor }, client))
      .rejects.toMatchObject({ code: 'BILLING_CAPACITY_LIMIT' });
  });

  it('rejects checkout from an old monthly draft above 10 without locking it', async () => {
    const { tx, client } = setup();
    tx.billingPurchaseSelection.findFirst.mockResolvedValue({ id: 'selection', status: 'DRAFT', version: 1, billingInterval: 'MONTHLY', targetCapacity: 11 } as never);
    await expect(startBillingCheckout({ checkout: { store: 'GOOGLE', purchaseSelectionId: 'selection', expectedVersion: 1 }, idempotencyKey: 'large-checkout', actor }, client))
      .rejects.toMatchObject({ code: 'BILLING_CAPACITY_LIMIT' });
    expect(tx.billingPurchaseSelection.updateMany).not.toHaveBeenCalled();
    expect(tx.billingCheckoutAttempt.create).not.toHaveBeenCalled();
  });

  it('blocks replay of a monthly checkout above 10', async () => {
    const { tx, client } = setup();
    const checkout = { store: 'GOOGLE' as const, purchaseSelectionId: 'selection', expectedVersion: 1 };
    tx.billingCheckoutAttempt.findUnique.mockResolvedValue({
      requestFingerprint: createHash('sha256').update(JSON.stringify(checkout)).digest('hex'),
      billingIntervalSnapshot: 'MONTHLY', targetCapacitySnapshot: 15,
    } as never);
    await expect(startBillingCheckout({ checkout, idempotencyKey: 'large-replay', actor }, client))
      .rejects.toMatchObject({ code: 'BILLING_CAPACITY_LIMIT' });
  });

  it('rejects a monthly change preview above 10 without creating commercial intent', async () => {
    const { tx, client } = setup();
    mocks.paid.mockResolvedValue({ state: 'NONE', capacity: 0, assignments: [] });
    mocks.catalog.mockResolvedValue({ available: true, purchasesEnabled: true, release: { id: 'release', products: [
      { id: 'large', store: 'GOOGLE', logicalProductId: 'capacity_11', billingInterval: 'MONTHLY', capacity: 11 },
    ] } });
    await expect(previewBillingChange({ change: { logicalProductId: 'capacity_11', billingInterval: 'MONTHLY' }, actor }, client))
      .rejects.toMatchObject({ code: 'BILLING_CAPACITY_LIMIT' });
    expect(tx.billingChangeOperation.create).not.toHaveBeenCalled();
    expect(tx.billingCheckoutAttempt.create).not.toHaveBeenCalled();
  });

  it('blocks replay of a capacity upgrade above 10', async () => {
    const { tx, client } = setup();
    const confirm = { targetVariantId: 'large', expectedSourceVariantId: 'monthly', previewFingerprint: 'a'.repeat(64) };
    tx.billingChangeOperation.findUnique.mockResolvedValue({
      requestFingerprint: createHash('sha256').update(JSON.stringify(confirm)).digest('hex'), checkoutAttempts: [{}],
      sourceVariant: { billingInterval: 'MONTHLY', capacity: 10 },
      intermediateVariant: { billingInterval: 'MONTHLY', capacity: 11 }, targetVariant: { billingInterval: 'MONTHLY', capacity: 11 },
    } as never);
    await expect(confirmBillingChange({ confirm, idempotencyKey: 'large-confirm-replay', actor }, client))
      .rejects.toMatchObject({ code: 'BILLING_CAPACITY_LIMIT' });
    expect(tx.billingCheckoutAttempt.create).not.toHaveBeenCalled();
  });

  it('allows monthly capacity changes and rejects every other interval, including unknown source metadata', () => {
    expect(() => assertMonthlyCommerce('MONTHLY', 'MONTHLY')).not.toThrow();
    for (const interval of ['QUARTERLY', 'ANNUAL', null, undefined]) {
      expect(() => assertMonthlyCommerce('MONTHLY', interval)).toThrow(expect.objectContaining({ code: 'BILLING_MONTHLY_ONLY' }));
    }
  });

  it.each(['QUARTERLY', 'ANNUAL'] as const)('rejects a new %s selection before creating any intent', async (billingInterval) => {
    const { client, transaction } = setup();
    await expect(putBillingPurchaseSelection({ selection: { logicalProductId: 'capacity_3', billingInterval, divisionIds: [], expectedVersion: 0 }, actor }, client))
      .rejects.toMatchObject({ code: 'BILLING_MONTHLY_ONLY' });
    expect(transaction).not.toHaveBeenCalled();
  });

  it.each(['QUARTERLY', 'ANNUAL'] as const)('blocks %s change previews before catalog or provider reads', async (billingInterval) => {
    const { client } = setup();
    await expect(previewBillingChange({ change: { logicalProductId: 'capacity_3', billingInterval }, actor }, client))
      .rejects.toMatchObject({ code: 'BILLING_MONTHLY_ONLY' });
    expect(mocks.catalog).not.toHaveBeenCalled();
    expect(mocks.paid).not.toHaveBeenCalled();
  });

  it('blocks confirmation from an old non-monthly preview without creating an attempt', async () => {
    const { tx, client } = setup();
    await expect(confirmBillingChange({ confirm: { targetVariantId: 'old-annual', expectedSourceVariantId: 'source', previewFingerprint: 'a'.repeat(64) }, idempotencyKey: 'confirm-monthly-policy', actor }, client))
      .rejects.toMatchObject({ code: 'BILLING_MONTHLY_ONLY' });
    expect(tx.billingChangeOperation.create).not.toHaveBeenCalled();
    expect(tx.billingCheckoutAttempt.create).not.toHaveBeenCalled();
  });

  it('blocks checkout from an existing annual draft without locking it', async () => {
    const { tx, client } = setup();
    await expect(startBillingCheckout({ checkout: { store: 'GOOGLE', purchaseSelectionId: 'selection', expectedVersion: 1 }, idempotencyKey: 'checkout-monthly-policy', actor }, client))
      .rejects.toMatchObject({ code: 'BILLING_MONTHLY_ONLY' });
    expect(tx.billingCheckoutAttempt.create).not.toHaveBeenCalled();
    expect(tx.billingPurchaseSelection.updateMany).not.toHaveBeenCalled();
  });

  it('does not replay an old two-step first confirmation toward an annual target', async () => {
    const { tx, client } = setup();
    const confirm = { targetVariantId: 'annual', expectedSourceVariantId: 'monthly', previewFingerprint: 'a'.repeat(64) };
    tx.billingChangeOperation.findUnique.mockResolvedValue({
      requestFingerprint: createHash('sha256').update(JSON.stringify(confirm)).digest('hex'), checkoutAttempts: [{}],
      sourceVariant: { billingInterval: 'MONTHLY' }, intermediateVariant: { billingInterval: 'MONTHLY' }, targetVariant: { billingInterval: 'ANNUAL' },
    } as never);
    await expect(confirmBillingChange({ confirm, idempotencyKey: 'legacy-confirm-replay', actor }, client)).rejects.toMatchObject({ code: 'BILLING_MONTHLY_ONLY' });
    expect(tx.billingCheckoutAttempt.create).not.toHaveBeenCalled();
  });

  it('does not reopen an already prepared quarterly checkout via idempotent replay', async () => {
    const { tx, client } = setup();
    const checkout = { store: 'GOOGLE' as const, purchaseSelectionId: 'selection', expectedVersion: 1 };
    tx.billingCheckoutAttempt.findUnique.mockResolvedValue({
      requestFingerprint: createHash('sha256').update(JSON.stringify(checkout)).digest('hex'), billingIntervalSnapshot: 'QUARTERLY',
    } as never);
    await expect(startBillingCheckout({ checkout, idempotencyKey: 'legacy-checkout-replay', actor }, client)).rejects.toMatchObject({ code: 'BILLING_MONTHLY_ONLY' });
    expect(tx.billingPurchaseSelection.updateMany).not.toHaveBeenCalled();
  });

  it('does not program a legacy periodicity second step', async () => {
    const { tx, client } = setup();
    tx.billingChangeOperation.findFirst.mockResolvedValue({
      id: 'old-change', status: 'SECOND_STEP_PENDING', version: 1,
      intermediateVariant: { billingInterval: 'MONTHLY' }, targetVariant: { billingInterval: 'QUARTERLY' },
    } as never);
    await expect(confirmBillingChangeFinalStep({ operation: { operationId: 'old-change' }, confirm: { expectedVersion: 1 }, idempotencyKey: 'final-monthly-policy', actor }, client))
      .rejects.toMatchObject({ code: 'BILLING_MONTHLY_ONLY' });
    expect(tx.billingCheckoutAttempt.create).not.toHaveBeenCalled();
  });

  it('preserves a legacy annual source without offering a conversion to monthly', async () => {
    const { tx, client } = setup();
    const annual = { id: 'annual', store: 'GOOGLE', logicalProductId: 'capacity_3', storeProductId: 'annual_product', basePlanId: 'annual', capacity: 3, billingInterval: 'ANNUAL' };
    mocks.catalog.mockResolvedValue({ available: true, purchasesEnabled: true, release: { id: 'release', products: [annual, { ...annual, id: 'monthly', billingInterval: 'MONTHLY' }] } });
    mocks.paid.mockResolvedValue({ state: 'PAID', capacity: 3, assignments: [] });
    tx.billingPeriod.findFirst.mockResolvedValue({ id: 'period', primaryProviderPeriod: { store: 'GOOGLE', storeEnvironment: 'SANDBOX', storeProductId: 'annual_product', basePlanId: 'annual', billingInterval: 'ANNUAL', subscription: { providerSubscriptionChainId: 'chain' } } } as never);
    await expect(previewBillingChange({ change: { logicalProductId: 'capacity_3', billingInterval: 'MONTHLY' }, actor }, client))
      .rejects.toMatchObject({ code: 'BILLING_MONTHLY_ONLY' });
    expect(tx.billingChangeOperation.create).not.toHaveBeenCalled();
  });
});
