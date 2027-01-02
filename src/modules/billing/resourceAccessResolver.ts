import type { Prisma } from '../../generated/prisma/client';
import type { UserRole } from '../../types/auth';
import { resolvePaidAccessShadowInTransaction, type PaidAccessShadowResult } from './paidAccessShadow';
import { acquireBillingAccountLock } from './service';

export type ManagementAccess = 'FULL' | 'LIMITED_SETUP' | 'READ_ONLY' | 'BLOCKED';
export type ManagementReason =
  | 'ADMIN'
  | 'PAID_ASSIGNED'
  | 'FREE'
  | 'LOCAL_GRACE'
  | 'UNASSIGNED'
  | 'EXPIRED'
  | 'CAPACITY_REQUIRED'
  | 'ROLE_REQUIRED'
  | 'SHARED_RESOURCE_LOCKED'
  | 'INVALID_BILLING_EVIDENCE';

export interface ResourceAccessDecision {
  access: ManagementAccess;
  reason: ManagementReason;
  basis: 'ADMIN' | 'FREE' | 'PAID' | 'LOCAL_GRACE';
  resourceType: 'DIVISION' | 'LEAGUE' | 'SHARED_RESOURCE';
  paidCapacity?: number;
  assignedCount?: number;
}

export interface ResourceActor {
  id: string;
  rol: UserRole;
}

interface OwnerContext {
  ownerRole: UserRole | null;
  activeFreeDivisionId: string | null;
  paid: PaidAccessShadowResult;
}

async function ownerContext(
  tx: Prisma.TransactionClient,
  ownerUserId: string,
): Promise<OwnerContext> {
  const accountIdentity = await tx.billingAccount.findUnique({
    where: { userId: ownerUserId },
    select: { id: true },
  });
  if (!accountIdentity) {
    const owner = await tx.user.findUnique({ where: { id: ownerUserId }, select: { rol: true } });
    return {
      ownerRole: owner?.rol ?? null,
      activeFreeDivisionId: null,
      paid: { state: 'NONE', reason: 'NO_CURRENT_PERIOD' },
    };
  }
  await acquireBillingAccountLock(tx, accountIdentity.id);
  const owner = await tx.user.findUnique({ where: { id: ownerUserId }, select: { rol: true } });
  const account = await tx.billingAccount.findUnique({
    where: { id: accountIdentity.id },
    select: {
      id: true,
      userId: true,
      freeGrants: {
        where: { endedAt: null },
        take: 2,
        select: { divisionId: true },
      },
    },
  });
  if (!account || account.userId !== ownerUserId) {
    return {
      ownerRole: owner?.rol ?? null,
      activeFreeDivisionId: null,
      paid: { state: 'BLOCKED', reason: 'detached_account_during_resolution' },
    };
  }
  if (account.freeGrants.length > 1) {
    return {
      ownerRole: owner?.rol ?? null,
      activeFreeDivisionId: null,
      paid: { state: 'BLOCKED', reason: 'multiple_active_free_grants' },
    };
  }
  const paid = await resolvePaidAccessShadowInTransaction(account.id, tx);
  return {
    ownerRole: owner?.rol ?? null,
    activeFreeDivisionId: account.freeGrants[0]?.divisionId ?? null,
    paid,
  };
}

function invalidOwnerContext(
  context: OwnerContext,
  resourceType: ResourceAccessDecision['resourceType'],
): ResourceAccessDecision | null {
  if (context.ownerRole !== 'LIGA') {
    return { access: 'BLOCKED', reason: 'ROLE_REQUIRED', basis: 'FREE', resourceType };
  }
  if (context.paid.state === 'BLOCKED') {
    return { access: 'BLOCKED', reason: 'INVALID_BILLING_EVIDENCE', basis: 'PAID', resourceType };
  }
  if ((context.paid.state === 'PAID' || context.paid.state === 'LOCAL_GRACE') && context.activeFreeDivisionId) {
    return { access: 'BLOCKED', reason: 'INVALID_BILLING_EVIDENCE', basis: context.paid.state === 'LOCAL_GRACE' ? 'LOCAL_GRACE' : 'PAID', resourceType };
  }
  return null;
}

function classifyDivision(
  divisionId: string,
  context: OwnerContext,
): ResourceAccessDecision {
  const invalid = invalidOwnerContext(context, 'DIVISION');
  if (invalid) return invalid;
  if (context.paid.state === 'PAID' || context.paid.state === 'LOCAL_GRACE') {
    const localGrace = context.paid.state === 'LOCAL_GRACE';
    const assigned = context.paid.assignments.some((assignment) => assignment.divisionId === divisionId);
    return {
      access: assigned ? 'FULL' : 'READ_ONLY',
      reason: assigned ? (localGrace ? 'LOCAL_GRACE' : 'PAID_ASSIGNED') : 'UNASSIGNED',
      basis: localGrace ? 'LOCAL_GRACE' : 'PAID',
      resourceType: 'DIVISION',
      paidCapacity: context.paid.capacity,
      assignedCount: context.paid.assignments.length,
    };
  }
  return {
    access: context.activeFreeDivisionId === divisionId ? 'FULL' : 'READ_ONLY',
    reason: context.activeFreeDivisionId === divisionId ? 'FREE' : 'EXPIRED',
    basis: 'FREE',
    resourceType: 'DIVISION',
  };
}

export async function resolveDivisionAccessShadowInTransaction(
  tx: Prisma.TransactionClient,
  input: { divisionId: string; actor?: ResourceActor },
): Promise<ResourceAccessDecision> {
  const division = await tx.division.findUnique({
    where: { id: input.divisionId },
    select: { id: true, liga: { select: { userId: true } } },
  });
  if (!division) {
    return { access: 'BLOCKED', reason: 'INVALID_BILLING_EVIDENCE', basis: 'FREE', resourceType: 'DIVISION' };
  }
  if (input.actor?.rol === 'ADMINISTRADOR') {
    return { access: 'FULL', reason: 'ADMIN', basis: 'ADMIN', resourceType: 'DIVISION' };
  }
  if (input.actor && input.actor.id !== division.liga.userId) {
    return { access: 'BLOCKED', reason: 'ROLE_REQUIRED', basis: 'FREE', resourceType: 'DIVISION' };
  }
  return classifyDivision(division.id, await ownerContext(tx, division.liga.userId));
}

export async function resolveLeagueAccessShadowInTransaction(
  tx: Prisma.TransactionClient,
  input: {
    leagueId: string;
    actor?: ResourceActor;
    resourceType?: 'LEAGUE' | 'SHARED_RESOURCE';
    affectedDivisionIds?: string[];
  },
): Promise<ResourceAccessDecision> {
  const resourceType = input.resourceType ?? 'LEAGUE';
  const league = await tx.liga.findUnique({
    where: { id: input.leagueId },
    select: { userId: true, divisiones: { select: { id: true } } },
  });
  if (!league) {
    return { access: 'BLOCKED', reason: 'INVALID_BILLING_EVIDENCE', basis: 'FREE', resourceType };
  }
  if (input.actor?.rol === 'ADMINISTRADOR') {
    return { access: 'FULL', reason: 'ADMIN', basis: 'ADMIN', resourceType };
  }
  if (input.actor && input.actor.id !== league.userId) {
    return { access: 'BLOCKED', reason: 'ROLE_REQUIRED', basis: 'FREE', resourceType };
  }
  const context = await ownerContext(tx, league.userId);
  const invalid = invalidOwnerContext(context, resourceType);
  if (invalid) return invalid;

  const requestedIds = input.affectedDivisionIds ? new Set(input.affectedDivisionIds) : null;
  const leagueIds = new Set(league.divisiones.map(({ id }) => id));
  if (requestedIds && [...requestedIds].some((id) => !leagueIds.has(id))) {
    return {
      access: 'BLOCKED',
      reason: 'INVALID_BILLING_EVIDENCE',
      basis: context.paid.state === 'LOCAL_GRACE' ? 'LOCAL_GRACE' : context.paid.state === 'PAID' ? 'PAID' : 'FREE',
      resourceType,
    };
  }
  const affected = requestedIds
    ? league.divisiones.filter(({ id }) => requestedIds.has(id))
    : league.divisiones;
  if (affected.length === 0) {
    const paidCapacity = context.paid.state === 'PAID' || context.paid.state === 'LOCAL_GRACE' ? context.paid.capacity : undefined;
    const assignedCount = context.paid.state === 'PAID' || context.paid.state === 'LOCAL_GRACE' ? context.paid.assignments.length : undefined;
    const hasCapacity = context.paid.state === 'PAID'
      ? context.paid.assignments.length < context.paid.capacity
      : context.paid.state === 'LOCAL_GRACE' ? false : !context.activeFreeDivisionId;
    return {
      access: hasCapacity ? 'LIMITED_SETUP' : 'READ_ONLY',
      reason: hasCapacity ? 'CAPACITY_REQUIRED' : 'UNASSIGNED',
      basis: context.paid.state === 'LOCAL_GRACE' ? 'LOCAL_GRACE' : context.paid.state === 'PAID' ? 'PAID' : 'FREE',
      resourceType,
      paidCapacity,
      assignedCount,
    };
  }
  const decisions = affected.map(({ id }) => classifyDivision(id, context));
  const blocked = decisions.find(({ access }) => access === 'BLOCKED');
  if (blocked) return { ...blocked, resourceType };
  const full = decisions.filter(({ access }) => access === 'FULL');
  if (resourceType === 'SHARED_RESOURCE' && full.length !== decisions.length) {
    const paid = decisions.find(({ basis }) => basis === 'PAID' || basis === 'LOCAL_GRACE');
    return {
      access: 'READ_ONLY',
      reason: 'SHARED_RESOURCE_LOCKED',
      basis: paid?.basis ?? 'FREE',
      resourceType,
      paidCapacity: paid?.paidCapacity,
      assignedCount: paid?.assignedCount,
    };
  }
  if (full.length > 0) return { ...full[0], resourceType };
  const paid = decisions.find(({ basis }) => basis === 'PAID' || basis === 'LOCAL_GRACE');
  return {
    access: 'READ_ONLY',
    reason: 'UNASSIGNED',
    basis: paid?.basis ?? 'FREE',
    resourceType,
    paidCapacity: paid?.paidCapacity,
    assignedCount: paid?.assignedCount,
  };
}
