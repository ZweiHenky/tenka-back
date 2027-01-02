import { prisma } from '../../config/database';
import type { Prisma, PrismaClient } from '../../generated/prisma/client';
import { AppError } from '../../utils/errors';
import { assertLeaguePlanAccess, type ResourceActor } from './leaguePlan';
import type { ManagementCapability } from './resourceAccessPolicy';

type ResourceAccessInput = {
  operation: string;
  capability: ManagementCapability;
  actor?: ResourceActor;
  divisionId?: string;
  leagueId?: string;
  resourceType?: 'DIVISION' | 'LEAGUE' | 'SHARED_RESOURCE';
  affectedDivisionIds?: string[];
};

export async function assertResourceAccessInTransaction(tx: Prisma.TransactionClient, input: ResourceAccessInput) {
  await assertLeaguePlanAccess(tx, input);
}

export const observeResourceAccessShadowInTransaction = assertResourceAccessInTransaction;

export async function observeResourceAccessShadow(
  input: Parameters<typeof observeResourceAccessShadowInTransaction>[1],
  client: PrismaClient = prisma,
): Promise<void> {
  // Authorization must share the functional transaction and account lock.
  void input;
  void client;
  throw new AppError(503, 'Se requiere una transacción para validar el plan', 'BILLING_ENFORCEMENT_TRANSACTION_REQUIRED');
}
