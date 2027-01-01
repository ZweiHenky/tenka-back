import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../utils/developmentDatabase', () => ({ assertDevelopmentScriptContext: vi.fn() }));

import {
  auditBillingMigrationCandidates,
  validateBillingMigrationPreparation,
} from './migrationPreparation';

const NOW = new Date('2026-09-25T12:00:00Z');

function rawQuery(strings: TemplateStringsArray) {
  return Promise.resolve(strings.join('').includes('NOW()') ? [{ now: NOW }] : []);
}

describe('billing migration preparation', () => {
  beforeEach(() => vi.clearAllMocks());

  it('audits candidates without writing or exposing account identities', async () => {
    const tx = {
      $queryRaw: vi.fn(rawQuery),
      user: { findMany: vi.fn().mockResolvedValue([
        {
          rol: 'LIGA',
          ligas: [{ divisiones: [{ id: 'division-1' }, { id: 'division-2' }] }],
          billingAccount: {
            id: 'billing-private',
            providerIdentities: [{ revenueCatAppUserId: 'billing-private', kind: 'CANONICAL', status: 'ACTIVE' }],
            freeGrants: [],
            billingPeriods: [],
            migrationAccess: null,
          },
        },
        { rol: 'CAPITAN', ligas: [], billingAccount: null },
      ]) },
      billingAccount: { count: vi.fn().mockResolvedValue(1) },
    };
    const client = { $transaction: vi.fn((callback) => callback(tx)) } as never;

    await expect(auditBillingMigrationCandidates(client)).resolves.toMatchObject({
      usersScanned: 2,
      ligaUsers: 1,
      ligaWithMultipleDivisions: 1,
      multiDivisionCandidates: 1,
      detachedAccounts: 1,
    });
    expect(JSON.stringify(await auditBillingMigrationCandidates(client))).not.toContain('billing-private');
  });

  it('validates PREPARED rows and live snapshot ownership read-only', async () => {
    const client = {
      billingMigrationAccess: { findMany: vi.fn().mockResolvedValue([{
        status: 'PREPARED', preparedDivisionCount: 2, selectedFreeDivisionIdSnapshot: null,
        startedAt: null, deadline: null, activatedAt: null, appliedAt: null,
        billingAccount: {
          id: 'billing-1', userId: 'owner-1', user: { rol: 'LIGA' },
          providerIdentities: [{ revenueCatAppUserId: 'billing-1', kind: 'CANONICAL', status: 'ACTIVE' }],
        },
        divisions: ['1', '2'].map((suffix) => ({
          divisionId: `division-${suffix}`, divisionIdSnapshot: `division-${suffix}`,
          divisionCreatedAtSnapshot: NOW, leagueIdSnapshot: 'league-1',
          division: { id: `division-${suffix}`, createdAt: NOW, ligaId: 'league-1', liga: { userId: 'owner-1' } },
        })),
      }]) },
    } as never;

    await expect(validateBillingMigrationPreparation(client)).resolves.toEqual({
      migrationsScanned: 1, snapshotsScanned: 2, valid: 1, invalid: 0, issues: [],
    });
  });
});
