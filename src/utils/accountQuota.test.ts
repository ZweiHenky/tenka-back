import { describe, expect, it, vi } from 'vitest';
import { acquireAccountQuotaLock, assertAccountQuotaDelta, getAccountQuota } from './accountQuota';

const now = new Date('2026-11-09T12:00:00Z');

function quotaClient(role: 'CAPITAN' | 'LIGA' | 'ADMINISTRADOR', usage: [number, number, number, number], plan1 = false) {
  const divisionCount = vi.fn()
    .mockResolvedValueOnce(usage[2])
    .mockResolvedValueOnce(usage[3]);
  return {
    user: { findUnique: vi.fn().mockResolvedValue({ rol: role }) },
    billingAccount: {
      findUnique: vi.fn().mockResolvedValue(role === 'LIGA'
        ? { id: 'billing-1', detachedAt: null }
        : null),
    },
    equipo: { count: vi.fn().mockResolvedValue(usage[0]) },
    liga: { count: vi.fn().mockResolvedValue(usage[1]), findMany: vi.fn().mockResolvedValue([{ id: 'league-1', nombre: 'Liga', divisiones: Array.from({ length: usage[2] }, (_, i) => ({ id: `division-${i}`, nombre: `Division ${i}` })) }]) },
    billingManagementSelection: { findUnique: vi.fn().mockResolvedValue(null) },
    billingAdFreeCoverage: { findUnique: vi.fn().mockResolvedValue(plan1 ? {
      planCode: 'PLAN_1', activeUntil: new Date(now.getTime() + 60_000), blockedReason: null,
    } : null) },
    $queryRaw: vi.fn().mockResolvedValue([{ now }]),
    division: { count: divisionCount },
    $executeRawUnsafe: vi.fn(),
  } as any;
}

describe('launch account quotas resolved from league plans', () => {
  it.each([
    ['CAPITAN', { teams: null, leagues: 0, divisions: 0, activeDivisions: null }],
    ['LIGA', { teams: null, leagues: 1, divisions: 3, activeDivisions: null }],
    ['ADMINISTRADOR', { teams: null, leagues: 1, divisions: 3, activeDivisions: null }],
  ] as const)('returns persisted %s limits and ownership usage', async (role, limits) => {
    await expect(getAccountQuota('user-1', quotaClient(role, [3, 1, 2, 1]))).resolves.toEqual({
      role,
      limits,
      usage: { teams: 3, leagues: 1, divisions: 2, activeDivisions: 1 },
    });
  });

  it('uses the billing owner bootstrap lock before an account exists', async () => {
    const tx = quotaClient('CAPITAN', [0, 0, 0, 0]);
    await acquireAccountQuotaLock(tx, 'user-1');
    expect(tx.$executeRawUnsafe).toHaveBeenCalledWith(
      'SELECT pg_advisory_xact_lock(hashtext($1))',
      'billing-owner:user-1',
    );
  });

  it('uses the stable billing account lock when an account exists', async () => {
    const tx = quotaClient('LIGA', [0, 0, 0, 0]);
    await acquireAccountQuotaLock(tx, 'user-1');
    expect(tx.$executeRawUnsafe).toHaveBeenCalledWith(
      'SELECT pg_advisory_xact_lock(hashtext($1))',
      'billing-account:billing-1',
    );
  });

  it('hands off from the bootstrap lock to an account created while waiting', async () => {
    const tx = quotaClient('CAPITAN', [0, 0, 0, 0]);
    tx.billingAccount.findUnique
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ id: 'billing-created' });

    await acquireAccountQuotaLock(tx, 'user-1');

    expect(tx.$executeRawUnsafe.mock.calls).toEqual([
      ['SELECT pg_advisory_xact_lock(hashtext($1))', 'billing-owner:user-1'],
      ['SELECT pg_advisory_xact_lock(hashtext($1))', 'billing-account:billing-created'],
    ]);
  });

  it('returns a stable 422 error for a positive delta at the limit', async () => {
    await expect(assertAccountQuotaDelta(quotaClient('LIGA', [10, 1, 3, 0]), 'user-1', { divisions: 1 }))
      .rejects.toMatchObject({
        statusCode: 422,
        code: 'QUOTA_DIVISIONS_EXCEEDED',
        details: { resource: 'divisions', limit: 3, usage: 3, delta: 1 },
      });
  });

  it('grandfathers existing excess for zero/decreasing deltas but blocks further growth', async () => {
    await expect(assertAccountQuotaDelta(quotaClient('LIGA', [41, 2, 7, 2]), 'user-1', {
      teams: 0, leagues: -1, divisions: 0, activeDivisions: 0,
    })).resolves.toBeDefined();
    await expect(assertAccountQuotaDelta(quotaClient('LIGA', [41, 2, 7, 2]), 'user-1', { divisions: 1 }))
      .rejects.toMatchObject({ code: 'QUOTA_DIVISIONS_EXCEEDED' });
  });

  it('allows the third division of the selected league and counts every sporting state', async () => {
    const tx = quotaClient('LIGA', [100, 1, 2, 1]);
    await expect(assertAccountQuotaDelta(tx, 'user-1', { divisions: 1 })).resolves.toBeDefined();
    expect(tx.division.count).toHaveBeenCalledWith({ where: { liga: { userId: 'user-1' }, ligaId: 'league-1' } });
    expect(tx.billingAdFreeCoverage.findUnique).toHaveBeenCalledWith({ where: {
      billingAccountId_environment: { billingAccountId: 'billing-1', environment: 'PREVIEW' },
    } });
  });

  it('allows division growth with verified Plan 1 while retaining the single-league limit', async () => {
    const tx = quotaClient('LIGA', [100, 1, 20, 12], true);
    await expect(assertAccountQuotaDelta(tx, 'user-1', { divisions: 1 }))
      .resolves.toMatchObject({ limits: { divisions: null, leagues: 1 } });
    await expect(assertAccountQuotaDelta(quotaClient('LIGA', [100, 1, 20, 12], true), 'user-1', { leagues: 1 }))
      .rejects.toMatchObject({ code: 'QUOTA_LEAGUES_EXCEEDED' });
  });

  it.each(['CAPITAN', 'LIGA'] as const)('allows more owned teams for %s', async (role) => {
    await expect(assertAccountQuotaDelta(quotaClient(role, [100, 8, 4, 1]), 'user-1', { teams: 1 }))
      .resolves.toBeDefined();
  });

  it('rejects a second league on the launch plans', async () => {
    await expect(assertAccountQuotaDelta(quotaClient('LIGA', [100, 8, 5, 5]), 'user-1', { leagues: 1 }))
      .rejects.toMatchObject({ code: 'QUOTA_LEAGUES_EXCEEDED' });
  });
});
