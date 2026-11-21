import type { UserRole } from '../types/auth';

// Legacy per-division capacity products remain retired. The launch catalog has
// only FREE and PLAN_1; future multi-league plans are not purchasable.
export const CAPACITY_BILLING_ENABLED = false;
export const FREE_DIVISION_LIMIT = 3;

export function managementLimits(role: UserRole, plan1 = false) {
  return {
    teams: null,
    leagues: role === 'CAPITAN' ? 0 : 1,
    divisions: role === 'CAPITAN' ? 0 : plan1 ? null : FREE_DIVISION_LIMIT,
    activeDivisions: null,
  };
}
