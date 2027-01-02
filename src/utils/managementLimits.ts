import type { UserRole } from '../types/auth';

export const FREE_DIVISION_LIMIT = 3;

export function managementLimits(role: UserRole, plan1 = false) {
  return {
    teams: null,
    leagues: role === 'CAPITAN' ? 0 : 1,
    divisions: role === 'CAPITAN' ? 0 : plan1 ? null : FREE_DIVISION_LIMIT,
    activeDivisions: null,
  };
}
