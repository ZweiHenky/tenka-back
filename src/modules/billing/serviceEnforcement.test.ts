import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  paid: vi.fn(),
}));
vi.mock('../../config/env', () => ({
  env: { BILLING_RESOURCE_ACCESS_ENFORCEMENT_ENABLED: true, LOG_LEVEL: 'silent', APP_ENV: 'test' },
}));
vi.mock('../../config/database', () => ({ prisma: {} }));
vi.mock('./leaguePlan', () => ({ resolveLeaguePlan: vi.fn().mockResolvedValue({ limits: { teams: null, leagues: 1, divisions: 3 }, selectedLeagueId: null }) }));
vi.mock('./catalog', () => ({
  billingEnvironmentForApp: vi.fn(),
  getActiveBillingCatalog: vi.fn(),
}));
vi.mock('./paidAccessShadow', () => ({
  resolvePaidAccessShadowInTransaction: mocks.paid,
}));

import { assertMigrationAllowsResourceCreation, getBillingState, resolveAccountAccessPolicy } from './service';
import { resolveDivisionAccessShadowInTransaction } from './resourceAccessResolver';
import { assertAccountQuotaDelta } from '../../utils/accountQuota';

function client(freeGrants: unknown[] = []) {
  return {
    user: { findUnique: vi.fn().mockResolvedValue({ rol: 'LIGA' }) },
    billingAccount: {
      findUnique: vi.fn().mockResolvedValue({ id: 'billing-1', freeGrants }),
    },
  } as never;
}

describe('authoritative account access policy', () => {
  beforeEach(() => vi.clearAllMocks());

  it('projects paid capacity and slot eligibility from materialized access', async () => {
    mocks.paid.mockResolvedValue({
      state: 'PAID', capacity: 3,
      assignments: [{ slotNumber: 1 }, { slotNumber: 2 }],
    });
    await expect(resolveAccountAccessPolicy('user-1', client())).resolves.toMatchObject({
      accessKind: 'PAID', effectiveAccess: 'PAID', effectiveCapacity: 3,
      ownedLeagueLimit: 3, ownedDivisionLimit: 3, canConsumePaidSlot: true,
    });
  });

  it('preserves grace capacity without allowing a new slot', async () => {
    mocks.paid.mockResolvedValue({
      state: 'LOCAL_GRACE', capacity: 3,
      assignments: [{ slotNumber: 1 }],
    });
    await expect(resolveAccountAccessPolicy('user-1', client())).resolves.toMatchObject({
      effectiveAccess: 'LOCAL_GRACE', effectiveCapacity: 3,
      ownedLeagueLimit: 3, canConsumePaidSlot: false,
    });
  });

  it('fails closed on malformed paid evidence or simultaneous free access', async () => {
    mocks.paid.mockResolvedValueOnce({ state: 'BLOCKED', reason: 'multiple_current_periods' });
    await expect(resolveAccountAccessPolicy('user-1', client())).rejects.toMatchObject({
      code: 'BILLING_EVIDENCE_INVALID',
    });

    mocks.paid.mockResolvedValueOnce({ state: 'PAID', capacity: 2, assignments: [] });
    await expect(resolveAccountAccessPolicy('user-1', client([{
      divisionIdSnapshot: 'division-1', divisionNameSnapshot: 'Division',
      leagueIdSnapshot: 'league-1', leagueNameSnapshot: 'Liga', grantedAt: new Date(),
    }]))).rejects.toMatchObject({ code: 'BILLING_EVIDENCE_INVALID' });
  });

  function migrationFallbackClient() {
    const now = new Date('2026-10-12T12:00:00Z');
    const deadline = new Date('2026-11-01T12:00:00Z');
    const account = {
      id: 'billing-1', userId: 'user-1', freeGrants: [{
        source: 'PAID_EXPIRATION', divisionId: 'division-1', divisionIdSnapshot: 'division-1',
        divisionNameSnapshot: 'Division 1', leagueIdSnapshot: 'league-1', leagueNameSnapshot: 'Liga',
        grantedAt: new Date('2026-10-10T12:00:00Z'),
      }],
      migrationAccess: {
        status: 'PURCHASED', activatedAt: new Date('2026-10-01T12:00:00Z'), deadline,
        preparedDivisionCount: 2, selectedFreeDivisionIdSnapshot: 'division-1',
        divisions: ['division-1', 'division-2'].map((id) => ({ divisionId: id, divisionIdSnapshot: id,
          division: { id, nombre: id, liga: { nombre: 'Liga' } } })),
      },
    };
    const tx = {
      user: { findUnique: vi.fn().mockResolvedValue({ rol: 'LIGA' }) },
      billingAccount: { findUnique: vi.fn().mockResolvedValue(account) },
      billingOperationalPause: { findFirst: vi.fn().mockResolvedValue(null) },
      $queryRaw: vi.fn().mockResolvedValue([{ now }]), $executeRawUnsafe: vi.fn(),
      division: { findUnique: vi.fn().mockResolvedValue({ id: 'division-2', liga: { userId: 'user-1' } }) },
    };
    return { tx, account, now, deadline };
  }

  it.each(['SELECTION_REQUIRED', 'SELECTED', 'PURCHASED'])('allows verified paid creation during %s without changing the migration', async (status) => {
    const { tx, account, deadline } = migrationFallbackClient();
    account.migrationAccess.status = status;
    account.freeGrants = [];
    mocks.paid.mockResolvedValue({ state: 'PAID', capacity: 3, assignments: [] });

    await expect(assertMigrationAllowsResourceCreation(tx as never, 'user-1')).resolves.toBeUndefined();
    expect(account.migrationAccess).toMatchObject({ status, deadline });
    expect(mocks.paid).not.toHaveBeenCalled();
  });

  it.each(['SELECTION_REQUIRED', 'SELECTED', 'PURCHASED'])('allows creation during historical %s without current paid access', async (status) => {
    const { tx, account } = migrationFallbackClient();
    account.migrationAccess.status = status;
    account.freeGrants = [];
    mocks.paid.mockResolvedValue({ state: 'NONE', reason: 'NO_CURRENT_PERIOD' });

    await expect(assertMigrationAllowsResourceCreation(tx as never, 'user-1'))
      .resolves.toBeUndefined();
  });

  it('allows creation during local grace', async () => {
    const { tx, account } = migrationFallbackClient();
    account.freeGrants = [];
    mocks.paid.mockResolvedValue({ state: 'LOCAL_GRACE', capacity: 3, assignments: [] });

    await expect(assertMigrationAllowsResourceCreation(tx as never, 'user-1'))
      .resolves.toBeUndefined();
  });

  it('does not use conflicting billing evidence to gate creation', async () => {
    const { tx } = migrationFallbackClient();
    mocks.paid.mockResolvedValue({ state: 'PAID', capacity: 3, assignments: [] });
    await expect(assertMigrationAllowsResourceCreation(tx as never, 'user-1'))
      .resolves.toBeUndefined();
  });

  it.each(['leagues', 'divisions'] as const)('uses general %s limits independently of purchased capacity', async (resource) => {
    const { tx, account } = migrationFallbackClient();
    account.freeGrants = [];
    mocks.paid.mockResolvedValue({ state: 'PAID', capacity: 3, assignments: [] });
    const count = vi.fn().mockResolvedValue(resource === 'leagues' ? 0 : 2);
    const quotaTx = {
      ...tx,
      equipo: { count: vi.fn().mockResolvedValue(0) },
      liga: { count },
      division: { ...tx.division, count },
    };
    await expect(assertMigrationAllowsResourceCreation(quotaTx as never, 'user-1')).resolves.toBeUndefined();
    await expect(assertAccountQuotaDelta(quotaTx as never, 'user-1', { [resource]: 1 }))
      .resolves.toMatchObject({ limits: { leagues: 1, divisions: 3 } });

    const limit = resource === 'leagues' ? 1 : 3;
    count.mockResolvedValue(limit);
    const result = expect(assertAccountQuotaDelta(quotaTx as never, 'user-1', { [resource]: 1 }));
    await result.rejects.toMatchObject({ statusCode: 422, details: { resource, limit, usage: limit } });
  });

  it('reports a purchased migration plus legitimate post-expiration fallback without restoring paid access or adding capacity', async () => {
    const { tx, deadline } = migrationFallbackClient();
    mocks.paid.mockResolvedValue({ state: 'NONE', reason: 'NO_CURRENT_PERIOD' });
    await expect(getBillingState('user-1', tx as never)).resolves.toMatchObject({
      effectiveAccess: 'MIGRATION', effectiveCapacity: 3, migrationOverlayActive: true, migrationDeadline: deadline,
      freeManagementGrant: { divisionId: 'division-1' },
    });
    await expect(resolveAccountAccessPolicy('user-1', tx as never)).resolves.toMatchObject({ canConsumePaidSlot: false });
    await expect(resolveDivisionAccessShadowInTransaction(tx as never, { divisionId: 'division-2', actor: { id: 'user-1', rol: 'LIGA' } }))
      .resolves.toMatchObject({ access: 'FULL', reason: 'MIGRATION', migrationDeadline: deadline });
  });

  it.each(['initial-free', 'foreign-division', 'before-activation', 'paid', 'grace', 'not-purchased', 'duplicate-grants'])(
    'retains contradiction checks for %s during migration', async (kind) => {
      const { tx, account } = migrationFallbackClient();
      mocks.paid.mockResolvedValue({ state: 'NONE', reason: 'NO_CURRENT_PERIOD' });
      if (kind === 'initial-free') account.freeGrants[0].source = 'INITIAL_FREE';
      if (kind === 'foreign-division') account.freeGrants[0].divisionId = account.freeGrants[0].divisionIdSnapshot = 'other-division';
      if (kind === 'before-activation') account.freeGrants[0].grantedAt = new Date('2026-09-01T12:00:00Z');
      if (kind === 'paid') mocks.paid.mockResolvedValue({ state: 'PAID', capacity: 2, assignments: [] });
      if (kind === 'grace') mocks.paid.mockResolvedValue({ state: 'LOCAL_GRACE', capacity: 2, assignments: [] });
      if (kind === 'not-purchased') account.migrationAccess.status = 'SELECTED';
      if (kind === 'duplicate-grants') account.freeGrants.push({ ...account.freeGrants[0] });
      await expect(resolveAccountAccessPolicy('user-1', tx as never)).rejects.toMatchObject({ code: 'BILLING_EVIDENCE_INVALID' });
      await expect(resolveDivisionAccessShadowInTransaction(tx as never, { divisionId: 'division-2', actor: { id: 'user-1', rol: 'LIGA' } }))
        .resolves.toMatchObject({ access: 'BLOCKED', reason: 'INVALID_BILLING_EVIDENCE' });
    },
  );

  it('returns only free access after the unchanged migration deadline', async () => {
    const { tx, account, deadline } = migrationFallbackClient();
    mocks.paid.mockResolvedValue({ state: 'NONE', reason: 'NO_CURRENT_PERIOD' });
    tx.$queryRaw.mockResolvedValue([{ now: new Date(deadline.getTime() + 1) }]);
    await expect(resolveAccountAccessPolicy('user-1', tx as never)).resolves.toMatchObject({
      effectiveAccess: 'FREE', effectiveCapacity: 1, freeDivisionId: 'division-1',
    });
    expect(account.migrationAccess.deadline).toBe(deadline);
    await expect(resolveDivisionAccessShadowInTransaction(tx as never, { divisionId: 'division-2', actor: { id: 'user-1', rol: 'LIGA' } }))
      .resolves.toMatchObject({ access: 'READ_ONLY', reason: 'EXPIRED' });
  });

  it('keeps the legitimate fallback during an operational pause without rewriting the deadline', async () => {
    const { tx, account, deadline } = migrationFallbackClient();
    mocks.paid.mockResolvedValue({ state: 'NONE', reason: 'NO_CURRENT_PERIOD' });
    tx.$queryRaw.mockResolvedValue([{ now: new Date(deadline.getTime() + 86_400_000) }]);
    tx.billingOperationalPause.findFirst.mockResolvedValue({ startedAt: new Date(deadline.getTime() - 86_400_000) } as never);
    await expect(resolveAccountAccessPolicy('user-1', tx as never)).resolves.toMatchObject({
      effectiveAccess: 'MIGRATION', effectiveCapacity: 2, migrationPaused: true, migrationDeadline: deadline,
    });
    await expect(resolveDivisionAccessShadowInTransaction(tx as never, { divisionId: 'division-2', actor: { id: 'user-1', rol: 'LIGA' } }))
      .resolves.toMatchObject({ access: 'FULL', reason: 'MIGRATION', migrationPaused: true });
    expect(account.migrationAccess.deadline).toBe(deadline);
  });
});
