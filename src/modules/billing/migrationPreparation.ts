import type { PrismaClient } from '../../generated/prisma/client';
import { assertDevelopmentScriptContext } from '../../utils/developmentDatabase';

export interface BillingMigrationCandidateAudit {
  usersScanned: number;
  ligaUsers: number;
  attachedLigaAccounts: number;
  ligaWithoutAccount: number;
  ligaWithZeroDivisions: number;
  ligaWithOneDivision: number;
  ligaWithMultipleDivisions: number;
  multiDivisionAlreadyPrepared: number;
  multiDivisionCandidates: number;
  accountsWithActiveFreeGrant: number;
  accountsWithStoreHistory: number;
  accountsWithCurrentStorePeriod: number;
  canonicalIdentityIssues: number;
  incompatibleAttachedRoles: number;
  detachedAccounts: number;
}

export interface BillingMigrationValidationResult {
  migrationsScanned: number;
  snapshotsScanned: number;
  valid: number;
  invalid: number;
  issues: Array<{ code: string; count: number }>;
}

function increment(map: Map<string, number>, code: string): void {
  map.set(code, (map.get(code) ?? 0) + 1);
}

function issueList<T extends string>(map: Map<string, number>): Array<{ code: T; count: number }> {
  return [...map.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([code, count]) => ({ code: code as T, count }));
}

function hasValidCanonicalIdentity(account: {
  id: string;
  providerIdentities: Array<{ revenueCatAppUserId: string; kind: string; status: string }>;
}): boolean {
  const canonical = account.providerIdentities.filter(({ kind }) => kind === 'CANONICAL');
  return canonical.length === 1
    && canonical[0].status === 'ACTIVE'
    && canonical[0].revenueCatAppUserId === account.id;
}

export async function auditBillingMigrationCandidates(
  client: PrismaClient,
): Promise<BillingMigrationCandidateAudit> {
  assertDevelopmentScriptContext();
  return client.$transaction(async (tx) => {
    const [{ now }] = await tx.$queryRaw<Array<{ now: Date }>>`SELECT NOW() AS now`;
    const [users, detachedAccounts] = await Promise.all([
      tx.user.findMany({
        select: {
          rol: true,
          ligas: { select: { divisiones: { select: { id: true } } } },
          billingAccount: {
            select: {
              id: true,
              providerIdentities: {
                select: { revenueCatAppUserId: true, kind: true, status: true },
              },
              freeGrants: { where: { endedAt: null }, select: { id: true } },
              billingPeriods: {
                where: { source: 'STORE' },
                select: { effectiveStart: true, effectiveEnd: true, endedEarlyAt: true },
              },
              migrationAccess: { select: { id: true } },
            },
          },
        },
      }),
      tx.billingAccount.count({ where: { userId: null } }),
    ]);

    const result: BillingMigrationCandidateAudit = {
      usersScanned: users.length,
      ligaUsers: 0,
      attachedLigaAccounts: 0,
      ligaWithoutAccount: 0,
      ligaWithZeroDivisions: 0,
      ligaWithOneDivision: 0,
      ligaWithMultipleDivisions: 0,
      multiDivisionAlreadyPrepared: 0,
      multiDivisionCandidates: 0,
      accountsWithActiveFreeGrant: 0,
      accountsWithStoreHistory: 0,
      accountsWithCurrentStorePeriod: 0,
      canonicalIdentityIssues: 0,
      incompatibleAttachedRoles: 0,
      detachedAccounts,
    };

    for (const user of users) {
      if (user.billingAccount && user.rol !== 'LIGA') result.incompatibleAttachedRoles += 1;
      if (user.rol !== 'LIGA') continue;
      result.ligaUsers += 1;
      const divisionCount = user.ligas.reduce((count, league) => count + league.divisiones.length, 0);
      if (divisionCount === 0) result.ligaWithZeroDivisions += 1;
      else if (divisionCount === 1) result.ligaWithOneDivision += 1;
      else result.ligaWithMultipleDivisions += 1;

      const account = user.billingAccount;
      if (!account) {
        result.ligaWithoutAccount += 1;
        continue;
      }
      result.attachedLigaAccounts += 1;
      if (!hasValidCanonicalIdentity(account)) result.canonicalIdentityIssues += 1;
      if (account.freeGrants.length > 0) result.accountsWithActiveFreeGrant += 1;
      if (account.billingPeriods.length > 0) result.accountsWithStoreHistory += 1;
      if (account.billingPeriods.some((period) => period.effectiveStart <= now
        && period.effectiveEnd > now && (!period.endedEarlyAt || period.endedEarlyAt > now))) {
        result.accountsWithCurrentStorePeriod += 1;
      }
      if (divisionCount > 1) {
        if (account.migrationAccess) result.multiDivisionAlreadyPrepared += 1;
        else result.multiDivisionCandidates += 1;
      }
    }
    return result;
  }, { isolationLevel: 'RepeatableRead', maxWait: 5_000, timeout: 30_000 });
}

export async function validateBillingMigrationPreparation(
  client: PrismaClient,
): Promise<BillingMigrationValidationResult> {
  assertDevelopmentScriptContext();
  const migrations = await client.billingMigrationAccess.findMany({
    include: {
      billingAccount: {
        select: {
          id: true,
          userId: true,
          user: { select: { rol: true } },
          providerIdentities: { select: { revenueCatAppUserId: true, kind: true, status: true } },
        },
      },
      divisions: {
        select: {
          divisionId: true,
          divisionIdSnapshot: true,
          divisionCreatedAtSnapshot: true,
          leagueIdSnapshot: true,
          division: { select: { id: true, createdAt: true, ligaId: true, liga: { select: { userId: true } } } },
        },
      },
    },
  });
  const issues = new Map<string, number>();
  let valid = 0;
  let snapshotsScanned = 0;
  for (const migration of migrations) {
    const before = [...issues.values()].reduce((sum, count) => sum + count, 0);
    snapshotsScanned += migration.divisions.length;
    if (!migration.billingAccount.userId) increment(issues, 'DETACHED_ACCOUNT');
    if (migration.billingAccount.user?.rol !== 'LIGA') increment(issues, 'ROLE_REQUIRED');
    if (!hasValidCanonicalIdentity(migration.billingAccount)) increment(issues, 'CANONICAL_IDENTITY_INVALID');
    if (migration.status !== 'PREPARED' || migration.startedAt || migration.deadline
      || migration.activatedAt || migration.appliedAt || migration.selectedFreeDivisionIdSnapshot) {
      increment(issues, 'PREPARED_STATE_INVALID');
    }
    if (migration.divisions.length !== migration.preparedDivisionCount) increment(issues, 'SNAPSHOT_COUNT_MISMATCH');
    for (const snapshot of migration.divisions) {
      if (snapshot.division && (
        snapshot.division.id !== snapshot.divisionIdSnapshot
        || snapshot.division.ligaId !== snapshot.leagueIdSnapshot
        || snapshot.division.createdAt.getTime() !== snapshot.divisionCreatedAtSnapshot.getTime()
        || snapshot.division.liga.userId !== migration.billingAccount.userId
      )) increment(issues, 'LIVE_SNAPSHOT_MISMATCH');
    }
    const after = [...issues.values()].reduce((sum, count) => sum + count, 0);
    if (before === after) valid += 1;
  }
  return {
    migrationsScanned: migrations.length,
    snapshotsScanned,
    valid,
    invalid: migrations.length - valid,
    issues: issueList(issues),
  };
}

export function formatBillingMigrationCandidateAudit(result: BillingMigrationCandidateAudit): string {
  return `Billing migration candidate audit: ${Object.entries(result).map(([key, value]) => `${key}=${value}`).join(' ')}.`;
}

export function formatBillingMigrationValidationResult(result: BillingMigrationValidationResult): string {
  const issues = result.issues.length === 0 ? 'none' : result.issues.map(({ code, count }) => `${code}=${count}`).join(',');
  return `Billing migration validation: migrationsScanned=${result.migrationsScanned}`
    + ` snapshotsScanned=${result.snapshotsScanned} valid=${result.valid}`
    + ` invalid=${result.invalid} issues=${issues}.`;
}
