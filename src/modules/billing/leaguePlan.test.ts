import { beforeEach, describe, expect, it, vi } from 'vitest';
const mocks = vi.hoisted(() => ({ transaction: vi.fn() }));
vi.mock('../../config/env', () => ({ env: { BILLING_AD_FREE_ENABLED: true, APP_ENV: 'local', LOG_LEVEL: 'silent' } }));
vi.mock('../../config/database', () => ({ prisma: { $transaction: mocks.transaction } }));
import { assertLeaguePlanAccess, leaguePlanAccess, putLeaguePlanSelection, resolveLeaguePlan } from './leaguePlan';

const now = new Date('2026-11-09T12:00:00Z');
function setup(options: { paid?: boolean; count?: number; extraLeague?: boolean; selected?: boolean; expired?: boolean } = {}) {
  const divisions = Array.from({ length: options.count ?? 3 }, (_, i) => ({ id: `d${i + 1}`, nombre: `División ${i + 1}` }));
  const leagues = [{ id: 'l1', nombre: 'Liga 1', divisiones: divisions }, ...(options.extraLeague ? [{ id: 'l2', nombre: 'Liga 2', divisiones: [{ id: 'foreign-division', nombre: 'Otra división' }] }] : [])];
  let selection: { leagueId: string; freeDivisionIds: string[]; version: number } | null = options.selected ? { leagueId: 'l1', freeDivisionIds: divisions.slice(0, 3).map(({ id }) => id), version: 1 } : null;
  const coverage = { planCode: options.paid ? 'PLAN_1' : null, activeUntil: new Date(now.getTime() + (options.expired ? 0 : 60_000)), blockedReason: null };
  const client = {
    user: { findUnique: vi.fn().mockResolvedValue({ rol: 'LIGA' }) },
    liga: { findMany: vi.fn().mockResolvedValue(leagues), findUnique: vi.fn().mockResolvedValue({ id: 'l1', userId: 'owner' }) },
    division: { findUnique: vi.fn().mockResolvedValue({ liga: { id: 'l1', userId: 'owner' } }) },
    billingAccount: { findUnique: vi.fn().mockResolvedValue({ id: 'billing-1', userId: 'owner', detachedAt: null }) },
    billingAdFreeCoverage: { findUnique: vi.fn().mockResolvedValue(coverage) },
    billingManagementSelection: {
      findUnique: vi.fn().mockImplementation(async () => selection),
      upsert: vi.fn().mockImplementation(async ({ create, update }) => { selection = selection ? { leagueId: update.leagueId, freeDivisionIds: update.freeDivisionIds, version: selection.version + 1 } : { ...create, version: 1 }; return selection; }),
    },
    $queryRaw: vi.fn().mockResolvedValue([{ now }]), $executeRawUnsafe: vi.fn(),
  };
  mocks.transaction.mockImplementation(async (fn) => fn(client));
  return { client, coverage, leagues };
}

describe('launch league plans', () => {
  beforeEach(() => vi.clearAllMocks());

  it('includes one league and three divisions in Free without an active subscription', async () => {
    const { client } = setup();
    await expect(resolveLeaguePlan('owner', client as never)).resolves.toMatchObject({ code: 'FREE', selectedLeagueId: 'l1', managedDivisionIds: ['d1', 'd2', 'd3'], limits: { leagues: 1, divisions: 3 }, selectionRequired: false });
  });

  it('does not arbitrarily select a league or divisions for a legacy owner with excess', async () => {
    await expect(resolveLeaguePlan('owner', setup({ count: 5 }).client as never)).resolves.toMatchObject({ code: 'FREE', managedDivisionIds: [], selectionRequired: true });
    await expect(resolveLeaguePlan('owner', setup({ extraLeague: true }).client as never)).resolves.toMatchObject({ selectedLeagueId: null, managedDivisionIds: [], selectionRequired: true });
  });

  it('unlocks all divisions only in the selected league with verified Plan 1', async () => {
    const { client } = setup({ paid: true, count: 20, extraLeague: true, selected: true });
    const plan = await resolveLeaguePlan('owner', client as never);
    expect(plan.limits).toMatchObject({ leagues: 1, divisions: null });
    expect(plan.managedDivisionIds).toHaveLength(20);
    await expect(leaguePlanAccess(client as never, 'owner', 'l2', 'foreign-division')).resolves.toMatchObject({ managementAccess: 'READ_ONLY', managementReason: 'OUTSIDE_PLAN' });
  });

  it('expires to the persisted free selection at the database deadline', async () => {
    const { client } = setup({ paid: true, expired: true, count: 5, selected: true });
    await expect(resolveLeaguePlan('owner', client as never)).resolves.toMatchObject({ code: 'FREE', managedDivisionIds: ['d1', 'd2', 'd3'], limits: { divisions: 3 } });
    await expect(leaguePlanAccess(client as never, 'owner', 'l1', 'd4')).resolves.toMatchObject({ managementAccess: 'READ_ONLY' });
  });

  it.each([null, 'PLAN_2', 'PLAN_3'])('does not grant a level for legacy or reserved %s coverage', async (planCode) => {
    const { client, coverage } = setup({ count: 5, selected: true });
    coverage.planCode = planCode;
    await expect(resolveLeaguePlan('owner', client as never)).resolves.toMatchObject({ code: 'FREE', limits: { divisions: 3 } });
  });

  it('accepts an explicit owned selection with optimistic versioning', async () => {
    setup({ count: 5, extraLeague: true });
    await expect(putLeaguePlanSelection('owner', { leagueId: 'l1', freeDivisionIds: ['d2', 'd4', 'd5'], expectedVersion: 0 })).resolves.toMatchObject({ selectedLeagueId: 'l1', managedDivisionIds: ['d2', 'd4', 'd5'], selectionVersion: 1 });
    await expect(putLeaguePlanSelection('owner', { leagueId: 'l1', freeDivisionIds: ['d1'], expectedVersion: 0 })).rejects.toMatchObject({ statusCode: 409 });
  });

  it.each([
    { leagueId: 'someone-elses-league', freeDivisionIds: ['d1'] },
    { leagueId: 'l1', freeDivisionIds: ['someone-elses-division'] },
    { leagueId: 'l1', freeDivisionIds: ['d1', 'd1'] },
    { leagueId: 'l1', freeDivisionIds: ['d1', 'd2', 'd3', 'd4'] },
  ])('rejects foreign or invalid selections', async (input) => {
    setup({ count: 5 });
    await expect(putLeaguePlanSelection('owner', { ...input, expectedVersion: 0 })).rejects.toMatchObject({ statusCode: 422 });
  });

  it('protects mutations and referee results outside the free selection', async () => {
    const { client } = setup({ count: 5, selected: true });
    await expect(assertLeaguePlanAccess(client as never, { divisionId: 'd4', capability: 'MANAGE_DIVISION', actor: { id: 'owner', rol: 'LIGA' } })).rejects.toMatchObject({ code: 'BILLING_RESOURCE_READ_ONLY' });
    await expect(assertLeaguePlanAccess(client as never, { divisionId: 'd4', capability: 'WRITE_RESULT' })).rejects.toMatchObject({ code: 'BILLING_RESOURCE_READ_ONLY' });
    await expect(assertLeaguePlanAccess(client as never, { divisionId: 'd1', capability: 'WRITE_RESULT' })).resolves.toBeUndefined();
  });

  it('rejects shared-resource changes affecting read-only divisions', async () => {
    const { client } = setup({ count: 5, selected: true });
    await expect(assertLeaguePlanAccess(client as never, { leagueId: 'l1', capability: 'MANAGE_SHARED_RESOURCE', resourceType: 'SHARED_RESOURCE', actor: { id: 'owner', rol: 'LIGA' } })).rejects.toMatchObject({ code: 'BILLING_SHARED_RESOURCE_LOCKED' });
  });

  it('rejects a fourth free division but allows paid creation', async () => {
    const free = setup();
    await expect(assertLeaguePlanAccess(free.client as never, { leagueId: 'l1', capability: 'CREATE_DIVISION' })).rejects.toMatchObject({ code: 'QUOTA_DIVISIONS_EXCEEDED' });
    const paid = setup({ paid: true, count: 10 });
    await expect(assertLeaguePlanAccess(paid.client as never, { leagueId: 'l1', capability: 'CREATE_DIVISION' })).resolves.toBeUndefined();
  });
});
