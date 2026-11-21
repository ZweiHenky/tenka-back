import { afterEach, describe, expect, it, vi } from 'vitest';
import { env } from '../../config/env';
const mocks = vi.hoisted(() => ({ identity: vi.fn(), reconcile: vi.fn() }));
vi.mock('./canonicalIdentity', () => ({ assertCanonicalBillingIdentity: mocks.identity }));
vi.mock('./periodicReconciliationWorker', () => ({ reconcilePeriodicCandidateNow: mocks.reconcile }));
import { processScheduledChangeFollowups } from './scheduledChangeWorker';

const originalRevenueCat = env.BILLING_REVENUECAT_ENABLED;
const originalPeriodic = env.BILLING_PERIODIC_RECONCILIATION_ENABLED;
afterEach(() => {
  env.BILLING_REVENUECAT_ENABLED = originalRevenueCat;
  env.BILLING_PERIODIC_RECONCILIATION_ENABLED = originalPeriodic;
  vi.clearAllMocks();
});

function client() {
  const execute = vi.fn().mockResolvedValue(0);
  const query = vi.fn().mockImplementation((parts: TemplateStringsArray) => parts.join('').includes('WITH due')
    ? [{ id: 'scheduled-operation', billingAccountId: 'billing_test' }] : [{ due: null }]);
  const tx = { $queryRaw: query, $executeRaw: execute };
  return { db: { $transaction: vi.fn((callback) => callback(tx)) } as never, execute, query };
}

describe('durable scheduled change followup', () => {
  it('tracks a scheduled commercial operation even when broad periodic polling is disabled', async () => {
    env.BILLING_REVENUECAT_ENABLED = true;
    env.BILLING_PERIODIC_RECONCILIATION_ENABLED = false;
    mocks.identity.mockResolvedValue(undefined);
    mocks.reconcile.mockResolvedValue({ kind: 'SUCCESS', result: { issues: [] } });
    const { db, execute } = client();
    await expect(processScheduledChangeFollowups(1, db)).resolves.toEqual({ processedCount: 1, nextDueAt: null });
    expect(mocks.reconcile).toHaveBeenCalledWith('billing_test', expect.stringContaining('change-followup:'), db);
    expect(execute.mock.calls[0][0].join('')).toContain('"status" = \'SCHEDULED\'');
  });
  it('preserves provider backoff and never converts a network failure into completion', async () => {
    env.BILLING_REVENUECAT_ENABLED = true;
    mocks.identity.mockResolvedValue(undefined);
    const due = new Date(Date.now() + 60 * 60_000);
    mocks.reconcile.mockResolvedValue({ kind: 'BUSY', nextDueAt: due });
    const { db, execute } = client();
    await processScheduledChangeFollowups(1, db);
    expect(execute.mock.calls[0]).toContain(due);
    expect(execute.mock.calls[0][0].join('')).not.toContain("'COMPLETED'");
  });
  it('does not call the provider for an invalid identity', async () => {
    env.BILLING_REVENUECAT_ENABLED = true;
    mocks.identity.mockRejectedValue(new Error('invalid identity'));
    const { db } = client();
    await processScheduledChangeFollowups(1, db);
    expect(mocks.reconcile).not.toHaveBeenCalled();
  });
});
