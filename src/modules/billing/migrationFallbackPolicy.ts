import type { PaidAccessShadowResult } from './paidAccessShadow';

// A verified purchase can expire before the original migration deadline. Its
// ordinary free fallback is valid alongside the captured-resource overlay; it
// neither restores paid access nor adds slots or extends that deadline.
export function permitsPurchasedMigrationFallback(input: {
  migrationStatus: string;
  activatedAt: Date | null;
  now: Date;
  paid: PaidAccessShadowResult;
  capturedDivisionIds: ReadonlySet<string>;
  grant: { source: string; divisionId: string | null; divisionIdSnapshot: string; grantedAt: Date };
}): boolean {
  return input.migrationStatus === 'PURCHASED'
    && input.paid.state === 'NONE' && input.paid.reason === 'NO_CURRENT_PERIOD'
    && input.grant.source === 'PAID_EXPIRATION'
    && input.activatedAt !== null && input.activatedAt <= input.now
    && input.grant.grantedAt >= input.activatedAt && input.grant.grantedAt <= input.now
    && input.grant.divisionId !== null && input.grant.divisionId === input.grant.divisionIdSnapshot
    && input.capturedDivisionIds.has(input.grant.divisionId);
}
