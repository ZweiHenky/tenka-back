import { ForbiddenError } from '../../utils/errors';
import { dashboardRepository } from './repository';
import type { DashboardQuery } from './validator';

// Deliberately independent of app roles: dashboard access grants no global admin powers.
const OWNER_EMAIL = 'ronnhy7@gmail.com';

export async function authorizeDashboard(userId: string) {
  const user = await dashboardRepository.findViewer(userId);
  if (!user || !user.emailVerified || user.email.toLowerCase() !== OWNER_EMAIL || user.accounts.length === 0) {
    throw new ForbiddenError('Esta cuenta no tiene acceso al panel privado.');
  }
  return { name: user.name || 'Ronnhy', email: user.email };
}

export async function getAdminDashboard(userId: string) {
  const viewer = await authorizeDashboard(userId);
  return { viewer, ...await dashboardRepository.snapshot() };
}

export async function getDashboardDirectory(userId: string, directory: 'users' | 'leagues' | 'subscriptions', query: DashboardQuery) {
  await authorizeDashboard(userId);
  return dashboardRepository[directory](query);
}
