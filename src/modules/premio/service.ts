import { NotFoundError } from '../../utils/errors';
import { premioRepository } from './repository';
import type { PremioEntity } from './entity';
import { prisma } from '../../config/database';
import type { AuthenticatedUser } from '../../types/auth';
import { assertOwnerOrAdmin } from '../../utils/authorization';
import { assertVisibleDivision, visibleDivisionWhere } from '../../utils/divisionVisibility';
import type { Pagination } from '../../utils/pagination';
import { observeResourceAccessShadowInTransaction } from '../billing/resourceAccessShadow';
import { lockDivisionPrizes, validatePrizeWrite } from './write';
import type { UpdateInput } from './validator';

async function assertDivisionOwner(divisionId: string, actor: AuthenticatedUser): Promise<void> {
  const division = await prisma.division.findUnique({
    where: { id: divisionId },
    select: { liga: { select: { userId: true } } },
  });
  if (!division) throw new NotFoundError('División');
  assertOwnerOrAdmin(actor, division.liga.userId, 'División');
}

async function findForWrite(id: string, actor: AuthenticatedUser): Promise<PremioEntity> {
  const premio = await premioRepository.findById(id);
  if (!premio) throw new NotFoundError('Premio');
  await assertVisibleDivision(premio.divisionId, actor);
  return premio;
}

export const premioService = {
  async list(pagination: Pagination, actor?: AuthenticatedUser) {
    const where = { division: visibleDivisionWhere(actor) };
    const [rows, total] = await Promise.all([
      prisma.premio.findMany({ where, orderBy: { createdAt: 'desc' }, skip: pagination.skip, take: pagination.take }),
      prisma.premio.count({ where }),
    ]);
    return { rows, total };
  },

  async getById(id: string, actor?: AuthenticatedUser): Promise<PremioEntity> {
    const t = await premioRepository.findVisibleById(id, actor);
    if (!t) throw new NotFoundError('Premio');
    return t;
  },

  async findByDivision(divisionId: string, actor?: AuthenticatedUser): Promise<PremioEntity[]> {
    const premios = await premioRepository.findVisibleByDivision(divisionId, actor);
    if (!premios) throw new NotFoundError('División');
    return premios;
  },

  async create(data: { tipo?: 'POSICION' | 'GOLEADOR'; posicion: number; titulo: string; monto?: number | null; descripcion?: string | null; divisionId: string }, actor: AuthenticatedUser): Promise<PremioEntity> {
    await assertDivisionOwner(data.divisionId, actor);
    return prisma.$transaction(async (tx) => {
      await observeResourceAccessShadowInTransaction(tx, { operation: 'prize.create', capability: 'MANAGE_DIVISION', actor, divisionId: data.divisionId, resourceType: 'DIVISION' });
      await lockDivisionPrizes(tx, data.divisionId);
      const prize = await validatePrizeWrite(tx, data.divisionId, data);
      return tx.premio.create({ data: { ...prize, divisionId: data.divisionId } });
    });
  },

  async update(id: string, data: UpdateInput, actor: AuthenticatedUser): Promise<PremioEntity> {
    const premio = await findForWrite(id, actor);
    await assertDivisionOwner(premio.divisionId, actor);
    return prisma.$transaction(async (tx) => {
      await observeResourceAccessShadowInTransaction(tx, { operation: 'prize.update', capability: 'MANAGE_DIVISION', actor, divisionId: premio.divisionId, resourceType: 'DIVISION' });
      await lockDivisionPrizes(tx, premio.divisionId);
      const current = await tx.premio.findUnique({ where: { id } });
      if (!current) throw new NotFoundError('Premio');
      const prize = await validatePrizeWrite(tx, premio.divisionId, {
        ...current, monto: current.monto === null ? null : Number(current.monto), ...data,
      }, id);
      return tx.premio.update({ where: { id }, data: prize });
    });
  },

  async delete(id: string, actor: AuthenticatedUser): Promise<void> {
    const premio = await findForWrite(id, actor);
    await assertDivisionOwner(premio.divisionId, actor);
    await prisma.$transaction(async (tx) => {
      await observeResourceAccessShadowInTransaction(tx, { operation: 'prize.delete', capability: 'MANAGE_DIVISION', actor, divisionId: premio.divisionId, resourceType: 'DIVISION' });
      await lockDivisionPrizes(tx, premio.divisionId);
      await tx.premio.deleteMany({ where: { id } });
    });
  },
};
