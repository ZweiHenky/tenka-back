import { prisma } from '../../config/database';
import { env } from '../../config/env';
import type { Prisma } from '../../generated/prisma/client';
import type { UserRole } from '../../types/auth';
import { AppError, ConflictError, NotFoundError, ValidationError } from '../../utils/errors';
import { acquireAccountQuotaLock } from '../../utils/accountQuota';
import { FREE_DIVISION_LIMIT, managementLimits } from '../../utils/managementLimits';
import { adFreeIsActive } from './adFreePolicy';
import type { ManagementCapability } from './resourceAccessPolicy';
import type { ResourceActor } from './resourceAccessResolver';

export type LeaguePlanClient = Pick<Prisma.TransactionClient, 'user' | 'liga' | 'division' | 'billingAccount' | 'billingAdFreeCoverage' | 'billingManagementSelection' | '$queryRaw'>;

export async function resolveLeaguePlan(userId: string, client: LeaguePlanClient = prisma, role?: UserRole) {
  const resolvedRole = role ?? (await client.user.findUnique({ where: { id: userId }, select: { rol: true } }))?.rol;
  if (!resolvedRole) throw new NotFoundError('Usuario');
  const leagues = await client.liga.findMany({ where: { userId }, orderBy: { id: 'asc' }, select: {
    id: true, nombre: true, divisiones: { orderBy: { id: 'asc' }, select: { id: true, nombre: true } },
  } });
  const selection = await client.billingManagementSelection.findUnique({ where: { userId } });
  const account = env.BILLING_AD_FREE_ENABLED ? await client.billingAccount.findUnique({ where: { userId }, select: { id: true, detachedAt: true } }) : null;
  const coverage = account && !account.detachedAt ? await client.billingAdFreeCoverage.findUnique({ where: {
    billingAccountId_environment: { billingAccountId: account.id, environment: env.APP_ENV === 'production' ? 'PRODUCTION' : 'PREVIEW' },
  } }) : null;
  const [{ now }] = await client.$queryRaw<Array<{ now: Date }>>`SELECT NOW() AS now`;
  const paid = resolvedRole !== 'CAPITAN' && coverage?.planCode === 'PLAN_1' && adFreeIsActive(coverage, now);
  // A sole league/all <=3 divisions are unambiguous. Never choose an arbitrary
  // first league or first three divisions for a legacy owner with excess.
  const league = selection ? leagues.find((item) => item.id === selection.leagueId) : leagues.length === 1 ? leagues[0] : undefined;
  const freeDivisionIds = league
    ? selection ? selection.freeDivisionIds.filter((id) => league.divisiones.some((division) => division.id === id))
      : league.divisiones.length <= FREE_DIVISION_LIMIT ? league.divisiones.map(({ id }) => id) : []
    : [];
  const selectionRequired = leagues.length > 0 && (!league || (!paid && league.divisiones.length > 0 && freeDivisionIds.length === 0));
  return {
    role: resolvedRole, code: paid ? 'PLAN_1' as const : 'FREE' as const,
    limits: managementLimits(resolvedRole, paid), leagues, selectedLeagueId: league?.id ?? null,
    freeDivisionIds, selectionVersion: selection?.version ?? 0, selectionRequired,
    paidUntil: paid ? coverage!.activeUntil : null,
    managedDivisionIds: paid ? league?.divisiones.map(({ id }) => id) ?? [] : freeDivisionIds,
  };
}

export async function putLeaguePlanSelection(userId: string, input: { leagueId: string; freeDivisionIds: string[]; expectedVersion: number }) {
  if (input.freeDivisionIds.length > FREE_DIVISION_LIMIT || new Set(input.freeDivisionIds).size !== input.freeDivisionIds.length) throw new ValidationError('Elige hasta tres divisiones distintas');
  return prisma.$transaction(async (tx) => {
    await acquireAccountQuotaLock(tx, userId);
    const plan = await resolveLeaguePlan(userId, tx);
    if (plan.role === 'CAPITAN') throw new AppError(403, 'Se requiere una cuenta organizadora', 'BILLING_ROLE_REQUIRED');
    if (plan.selectionVersion !== input.expectedVersion) throw new ConflictError('La selección cambió. Actualiza antes de guardar');
    const league = plan.leagues.find(({ id }) => id === input.leagueId);
    if (!league || input.freeDivisionIds.some((id) => !league.divisiones.some((division) => division.id === id))) throw new ValidationError('La liga y las divisiones deben pertenecer a tu cuenta');
    if (league.divisiones.length && !input.freeDivisionIds.length) throw new ValidationError('Selecciona al menos una división para el plan gratuito');
    await tx.billingManagementSelection.upsert({ where: { userId },
      create: { userId, leagueId: league.id, freeDivisionIds: input.freeDivisionIds },
      update: { leagueId: league.id, freeDivisionIds: input.freeDivisionIds, version: { increment: 1 } },
    });
    return resolveLeaguePlan(userId, tx);
  });
}

export async function recordCreatedLeague(tx: Prisma.TransactionClient, userId: string, leagueId: string) {
  await tx.billingManagementSelection.upsert({ where: { userId }, create: { userId, leagueId, freeDivisionIds: [] },
    update: { leagueId, freeDivisionIds: [], version: { increment: 1 } },
  });
}

export async function recordCreatedDivision(tx: Prisma.TransactionClient, userId: string, leagueId: string, divisionId: string) {
  const plan = await resolveLeaguePlan(userId, tx);
  if (plan.code !== 'FREE' || plan.selectedLeagueId !== leagueId) return;
  const freeDivisionIds = [...new Set([...plan.freeDivisionIds, divisionId])];
  if (freeDivisionIds.length > FREE_DIVISION_LIMIT) throw new AppError(422, 'El plan gratuito incluye hasta tres divisiones', 'QUOTA_DIVISIONS_EXCEEDED');
  await tx.billingManagementSelection.upsert({ where: { userId }, create: { userId, leagueId, freeDivisionIds },
    update: { leagueId, freeDivisionIds, version: { increment: 1 } },
  });
}

export async function leaguePlanAccess(client: LeaguePlanClient, userId: string, leagueId: string, divisionId?: string) {
  const plan = await resolveLeaguePlan(userId, client);
  return managementAccessForPlan(plan, leagueId, divisionId);
}

export function managementAccessForPlan(plan: Awaited<ReturnType<typeof resolveLeaguePlan>>, leagueId: string, divisionId?: string) {
  if (plan.role === 'CAPITAN') return { managementAccess: 'BLOCKED' as const, managementReason: 'ROLE_REQUIRED' };
  const full = plan.selectedLeagueId === leagueId && (!divisionId || plan.managedDivisionIds.includes(divisionId));
  return { managementAccess: full ? 'FULL' as const : 'READ_ONLY' as const,
    managementReason: plan.selectionRequired ? 'SELECTION_REQUIRED' : full ? plan.code === 'PLAN_1' ? 'PLAN_1' : 'FREE' : 'OUTSIDE_PLAN' };
}

export async function assertLeaguePlanAccess(tx: Prisma.TransactionClient, input: {
  actor?: ResourceActor; divisionId?: string; leagueId?: string; capability: ManagementCapability; resourceType?: string; affectedDivisionIds?: string[];
}) {
  const league = input.divisionId
    ? (await tx.division.findUnique({ where: { id: input.divisionId }, select: { liga: { select: { id: true, userId: true } } } }))?.liga
    : input.leagueId ? await tx.liga.findUnique({ where: { id: input.leagueId }, select: { id: true, userId: true } }) : null;
  if (!league) throw new NotFoundError(input.divisionId ? 'División' : 'Liga');
  if (input.actor?.rol === 'ADMINISTRADOR') return;
  if (input.actor && input.actor.id !== league.userId) throw new AppError(403, 'No autorizado', 'BILLING_ROLE_REQUIRED');
  await acquireAccountQuotaLock(tx, league.userId);
  const plan = await resolveLeaguePlan(league.userId, tx);
  if (plan.role === 'CAPITAN') throw new AppError(403, 'Se requiere una cuenta organizadora', 'BILLING_ROLE_REQUIRED');
  // Explicit deletion remains available so owners can clean up excess resources.
  if (input.capability === 'DELETE_RESOURCE') return;
  const selected = plan.selectedLeagueId === league.id;
  if (!selected || (input.divisionId && !plan.managedDivisionIds.includes(input.divisionId))) {
    throw new AppError(403, 'Este recurso está en modo lectura. Revisa tu selección y tu plan.', 'BILLING_RESOURCE_READ_ONLY');
  }
  if (input.capability === 'CREATE_DIVISION' && plan.code === 'FREE') {
    const count = plan.leagues.find(({ id }) => id === league.id)!.divisiones.length;
    if (count >= FREE_DIVISION_LIMIT) throw new AppError(422, 'El plan gratuito incluye hasta tres divisiones', 'QUOTA_DIVISIONS_EXCEEDED', { resource: 'divisions', limit: 3, usage: count, delta: 1 });
  }
  if (input.resourceType === 'SHARED_RESOURCE' || input.capability === 'MANAGE_SHARED_RESOURCE') {
    const affected = input.affectedDivisionIds ?? plan.leagues.find(({ id }) => id === league.id)!.divisiones.map(({ id }) => id);
    if (affected.some((id) => !plan.managedDivisionIds.includes(id))) throw new AppError(403, 'El cambio afecta divisiones en modo lectura', 'BILLING_SHARED_RESOURCE_LOCKED');
  }
}
