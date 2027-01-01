import { beforeEach, describe, expect, it, vi } from 'vitest';
const mocks = vi.hoisted(() => ({
  env: { BILLING_AD_FREE_ENABLED: true, BILLING_AD_FREE_PURCHASES_ENABLED: false, BILLING_REVENUECAT_ENABLED: true, BILLING_PERIODIC_RECONCILIATION_ENABLED: true, APP_ENV: 'local' },
  account: vi.fn(), coverage: vi.fn(), upsert: vi.fn(), attempts: vi.fn(), attempt: vi.fn(), create: vi.fn(), update: vi.fn(), updateMany: vi.fn(),
  control: vi.fn(), schedule: vi.fn(), reconcile: vi.fn(), ensure: vi.fn(), lock: vi.fn(), raw: vi.fn(),
}));
vi.mock('../../config/env', () => ({ env: mocks.env }));
vi.mock('./service', () => ({ acquireBillingAccountLock: mocks.lock, ensureBillingAccount: mocks.ensure }));
vi.mock('./catalog', () => ({ billingEnvironmentForApp: () => 'PREVIEW' }));
vi.mock('./revenueCatClient', () => ({ getRevenueCatCustomer: vi.fn() }));
vi.mock('./periodicReconciliationWorker', () => ({ schedulePeriodicReconciliationCandidate: mocks.schedule, reconcilePeriodicCandidateNow: mocks.reconcile }));
vi.mock('../../config/database', () => {
  const db = {
    user: { findUnique: async () => ({ rol: 'LIGA' }) },
    liga: { findMany: async () => [{ id: 'league-1', nombre: 'Liga', divisiones: [] }] },
    billingManagementSelection: { findUnique: async () => null },
    billingAccount: { findUnique: mocks.account }, billingAdFreeCoverage: { findUnique: mocks.coverage, upsert: mocks.upsert },
    billingAdFreeAttempt: { findUnique: mocks.attempt, findFirst: mocks.attempt, findMany: mocks.attempts, create: mocks.create, update: mocks.update, updateMany: mocks.updateMany },
    billingOperationalControl: { findUnique: mocks.control }, $queryRaw: mocks.raw,
    billingRevenueCatReconciliation: { createMany: mocks.schedule },
  };
  return { prisma: { ...db, $transaction: (fn: (tx: typeof db) => unknown) => fn(db) } };
});
import { getAdFreeCoverageForOwner, getAdFreeState, persistAdFreeSnapshot, reportAdFreeOutcome, startAdFreeAttempt } from './adFreeService';
import { adFreeSnapshot } from '../../test/fixtures/adFree';

describe('ad-free coverage and durable commerce', () => {
  const now = new Date('2026-11-09T12:00:00Z');
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.env.BILLING_AD_FREE_ENABLED = true;
    mocks.env.BILLING_AD_FREE_PURCHASES_ENABLED = false;
    mocks.account.mockResolvedValue({ id: 'billing-test', userId: 'owner', detachedAt: null });
    mocks.ensure.mockResolvedValue({ id: 'billing-test' });
    mocks.raw.mockResolvedValue([{ now }]);
    mocks.coverage.mockResolvedValue(null);
    mocks.attempt.mockResolvedValue(null);
    mocks.attempts.mockResolvedValue([]);
    mocks.create.mockResolvedValue({ id: 'new-attempt' });
    mocks.control.mockResolvedValue({ mode: 'ENABLED' });
  });

  it('returns the same owner coverage without exposing any billing or provider IDs', async () => {
    mocks.coverage.mockResolvedValue({ planCode: 'PLAN_1', activeUntil: new Date(now.getTime() + 60_000), blockedReason: null, providerSubscriptionId: 'secret-provider-id' });
    await expect(getAdFreeCoverageForOwner('owner')).resolves.toEqual({ adsSuppressed: true, validUntil: new Date(now.getTime() + 60_000) });
    expect(mocks.account).toHaveBeenCalledWith(expect.objectContaining({ where: { userId: 'owner' } }));
  });

  it('stops coverage exactly at expiration without waiting for a webhook', async () => {
    mocks.coverage.mockResolvedValue({ activeUntil: now, blockedReason: null });
    await expect(getAdFreeCoverageForOwner('owner')).resolves.toEqual({ adsSuppressed: false, validUntil: null });
  });

  it('never grants coverage to a detached account', async () => {
    mocks.account.mockResolvedValue({ id: 'billing-test', detachedAt: now });
    await expect(getAdFreeCoverageForOwner('owner')).resolves.toEqual({ adsSuppressed: false, validUntil: null });
    expect(mocks.coverage).not.toHaveBeenCalled();
  });

  it('exposes the verification reason so a blocked purchase is actionable', async () => {
    mocks.coverage.mockResolvedValue({ blockedReason: 'UNKNOWN_PRODUCT', planCode: null });
    await expect(getAdFreeState('owner')).resolves.toMatchObject({
      verificationBlocked: true, verificationBlockedReason: 'UNKNOWN_PRODUCT',
      management: { code: 'FREE' },
    });
  });

  it('rejects purchase while price/store setup remains pending', async () => {
    await expect(startAdFreeAttempt('owner', { store: 'GOOGLE', kind: 'PURCHASE' }, 'purchase-key')).rejects.toMatchObject({ code: 'AD_FREE_PURCHASES_DISABLED' });
    expect(mocks.create).not.toHaveBeenCalled();
  });

  it('prepares restoration while new purchases are disabled', async () => {
    await expect(startAdFreeAttempt('owner', { store: 'APPLE', kind: 'RESTORE' }, 'restore-key')).resolves.toMatchObject({ openStore: true, billingAccountId: 'billing-test' });
    expect(mocks.create).toHaveBeenCalledWith({ data: expect.objectContaining({ kind: 'RESTORE', store: 'APPLE', environment: 'PREVIEW' }) });
    expect(mocks.schedule).toHaveBeenCalledWith({ data: [{ billingAccountId: 'billing-test' }], skipDuplicates: true });
  });

  it('checks both stores canonically before preparing a new purchase', async () => {
    mocks.env.BILLING_AD_FREE_PURCHASES_ENABLED = true;
    mocks.reconcile.mockResolvedValue({ kind: 'SUCCESS' });
    mocks.coverage.mockResolvedValue({ activeUntil: new Date(now.getTime() + 60_000), blockedReason: null, store: 'APPLE' });
    await expect(startAdFreeAttempt('owner', { store: 'GOOGLE', kind: 'PURCHASE' }, 'purchase-key')).rejects.toMatchObject({ statusCode: 409 });
    expect(mocks.reconcile).toHaveBeenCalledWith('billing-test', expect.stringContaining('ad-free-preflight-'));
    expect(mocks.create).not.toHaveBeenCalled();
  });

  it('does not open a new purchase when canonical verification is in backoff', async () => {
    mocks.env.BILLING_AD_FREE_PURCHASES_ENABLED = true;
    mocks.reconcile.mockResolvedValue({ kind: 'BUSY', reason: 'PROVIDER_BACKOFF' });
    await expect(startAdFreeAttempt('owner', { store: 'GOOGLE', kind: 'PURCHASE' }, 'purchase-key')).rejects.toMatchObject({ code: 'AD_FREE_VERIFICATION_REQUIRED' });
    expect(mocks.create).not.toHaveBeenCalled();
    expect(mocks.schedule).not.toHaveBeenCalled();
  });

  it('never reopens the store for an idempotent replay', async () => {
    mocks.attempt.mockResolvedValueOnce({ id: 'previous', kind: 'RESTORE', store: 'APPLE', environment: 'PREVIEW', terminalAt: now });
    await expect(startAdFreeAttempt('owner', { store: 'APPLE', kind: 'RESTORE' }, 'restore-key')).resolves.toMatchObject({ attemptId: 'previous', openStore: false });
    expect(mocks.create).not.toHaveBeenCalled();
  });

  it('never returns an attempt from another environment on replay', async () => {
    mocks.attempt.mockResolvedValueOnce({ id: 'previous', kind: 'RESTORE', store: 'APPLE', environment: 'PRODUCTION' });
    await expect(startAdFreeAttempt('owner', { store: 'APPLE', kind: 'RESTORE' }, 'restore-key')).rejects.toMatchObject({ statusCode: 409 });
    expect(mocks.create).not.toHaveBeenCalled();
    expect(mocks.schedule).not.toHaveBeenCalled();
  });

  it('blocks a second operation while an ambiguous purchase is unresolved', async () => {
    mocks.attempt.mockResolvedValueOnce(null).mockResolvedValueOnce({ id: 'pending' });
    await expect(startAdFreeAttempt('owner', { store: 'APPLE', kind: 'RESTORE' }, 'restore-key')).rejects.toMatchObject({ code: 'AD_FREE_ATTEMPT_PENDING' });
  });

  it('cannot report an outcome for another owner', async () => {
    await expect(reportAdFreeOutcome('owner', 'foreign-attempt', 'SUCCESS')).rejects.toMatchObject({ statusCode: 404 });
    expect(mocks.attempt).toHaveBeenCalledWith({ where: { id: 'foreign-attempt', billingAccountId: 'billing-test', environment: 'PREVIEW' } });
    expect(mocks.updateMany).not.toHaveBeenCalled();
  });

  it.each(['APPLE', 'GOOGLE'] as const)('marks a %s purchase verified only after canonical evidence, under the account lock', async (store) => {
    mocks.attempts.mockResolvedValue([{ id: 'pending', kind: 'PURCHASE', sdkOutcome: 'AMBIGUOUS', createdAt: now }]);
    await persistAdFreeSnapshot('billing-test', adFreeSnapshot('billing-test', store));
    expect(mocks.lock).toHaveBeenCalled();
    expect(mocks.upsert).toHaveBeenCalledWith(expect.objectContaining({ create: expect.objectContaining({ store, planCode: 'PLAN_1', activeUntil: new Date(now.getTime() + 60_000) }) }));
    expect(mocks.update).toHaveBeenCalledWith({ where: { id: 'pending' }, data: { status: 'VERIFIED', terminalAt: now } });
  });

  it('does not settle an ambiguous purchase just because the provider has not observed it yet', async () => {
    mocks.attempts.mockResolvedValue([{ id: 'pending', kind: 'PURCHASE', sdkOutcome: 'AMBIGUOUS', createdAt: now }]);
    await persistAdFreeSnapshot('billing-test', { ...adFreeSnapshot(), subscriptions: [] });
    expect(mocks.update).not.toHaveBeenCalled();
  });

  it('does not overwrite newer canonical evidence', async () => {
    mocks.coverage.mockResolvedValue({ verifiedAt: new Date(now.getTime() + 1) });
    await persistAdFreeSnapshot('billing-test', adFreeSnapshot());
    expect(mocks.upsert).not.toHaveBeenCalled();
  });
});
