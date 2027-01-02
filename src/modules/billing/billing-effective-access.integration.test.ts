import { afterEach, describe, expect, test } from 'vitest';
import { prisma } from '../../config/database';
import { ensureBillingAccount } from './service';
import { truncateIntegrationBillingData } from '../../test/integration/cleanup';
import { divisionService } from '../division/service';
import { ligaService } from '../liga/service';

const USER_ID = 'it-billing-effective-access-user';
const DOMAIN_PREFIX = 'it-billing-effective-access';
const DIVISION_IDS_FOR_TEST = ['a', 'b', 'c'].map((suffix) => `${DOMAIN_PREFIX}-division-${suffix}`);
const FOREIGN_USER_ID = `${DOMAIN_PREFIX}-foreign-user`;
async function cleanup() {
  await prisma.$transaction(async (tx) => {
    await truncateIntegrationBillingData(tx);
  });
  await prisma.division.deleteMany({ where: { id: { startsWith: `${DOMAIN_PREFIX}-division-` } } });
  await prisma.liga.deleteMany({ where: { userId: USER_ID } });
  await prisma.ubicacion.deleteMany({ where: { id: `${DOMAIN_PREFIX}-location` } });
  await prisma.categoria.deleteMany({ where: { id: `${DOMAIN_PREFIX}-category` } });
  await prisma.tipo.deleteMany({ where: { id: `${DOMAIN_PREFIX}-type` } });
  await prisma.estadoLiga.deleteMany({ where: { id: `${DOMAIN_PREFIX}-status` } });
  await prisma.tipoCompetencia.deleteMany({ where: { id: `${DOMAIN_PREFIX}-competition` } });
  await prisma.user.deleteMany({ where: { id: USER_ID } });
  await prisma.user.deleteMany({ where: { id: FOREIGN_USER_ID } });
}

afterEach(cleanup);
async function setup() {
  await prisma.user.create({ data: { id: USER_ID, email: `${USER_ID}@example.test`, rol: 'LIGA' } });
  const account = await prisma.$transaction((tx) => ensureBillingAccount(tx, USER_ID));
  return { account };
}

async function createDivisions() {
  await prisma.ubicacion.create({
    data: { id: `${DOMAIN_PREFIX}-location`, lat: 0, lng: 0, nombreCompleto: 'Test', estado: 'Test', municipio: 'Test', timeZone: 'UTC' },
  });
  await prisma.liga.create({
    data: {
      id: `${DOMAIN_PREFIX}-league`, nombre: 'Liga billing', nombreNormalizado: DOMAIN_PREFIX,
      descripcion: 'Test', userId: USER_ID, ubicacionId: `${DOMAIN_PREFIX}-location`,
    },
  });
  await Promise.all([
    prisma.categoria.create({ data: { id: `${DOMAIN_PREFIX}-category`, nombre: 'Billing Test' } }),
    prisma.tipo.create({ data: { id: `${DOMAIN_PREFIX}-type`, nombre: 'Billing Test' } }),
    prisma.estadoLiga.create({ data: { id: `${DOMAIN_PREFIX}-status`, nombre: 'Billing Test', codigo: 'EN_CURSO' } }),
    prisma.tipoCompetencia.create({ data: { id: `${DOMAIN_PREFIX}-competition`, nombre: 'Billing Test', codigo: 'LIGA_Y_ELIMINATORIAS' } }),
  ]);
  for (const suffix of ['a', 'b', 'c']) {
    await prisma.division.create({
      data: {
        id: `${DOMAIN_PREFIX}-division-${suffix}`, nombre: `Division ${suffix}`, maxEquipos: 8,
        ligaId: `${DOMAIN_PREFIX}-league`, categoriaId: `${DOMAIN_PREFIX}-category`,
        tipoId: `${DOMAIN_PREFIX}-type`, estadoLigaId: `${DOMAIN_PREFIX}-status`,
        tipoCompetenciaId: `${DOMAIN_PREFIX}-competition`,
      },
    });
  }
}

describe('league plan access after capacity retirement', () => {
  test('rejects a second league and fourth free division while keeping existing divisions editable', async () => {
    await setup();
    await createDivisions();
    const actor = { id: USER_ID, email: `${USER_ID}@example.test`, rol: 'LIGA' as const };
    await expect(ligaService.create({
      nombre: `${DOMAIN_PREFIX} segunda liga`, descripcion: 'Sin suscripción',
      ubicacionId: `${DOMAIN_PREFIX}-location`,
    }, actor)).rejects.toMatchObject({ code: 'QUOTA_LEAGUES_EXCEEDED' });
    const base = {
      maxEquipos: 8, ligaId: `${DOMAIN_PREFIX}-league`,
      categoriaId: `${DOMAIN_PREFIX}-category`, tipoId: `${DOMAIN_PREFIX}-type`,
      estadoLigaId: `${DOMAIN_PREFIX}-status`, tipoCompetenciaId: `${DOMAIN_PREFIX}-competition`,
    };
    await expect(divisionService.create({ ...base, nombre: 'Cuarta rechazada' }, actor))
      .rejects.toMatchObject({
        statusCode: 422, code: 'QUOTA_DIVISIONS_EXCEEDED',
        details: { resource: 'divisions', limit: 3, usage: 3, delta: 1 },
      });
    await expect(divisionService.update(`${DOMAIN_PREFIX}-division-c`, { nombre: 'Tercera editable sin pago' }, actor))
      .resolves.toMatchObject({ nombre: 'Tercera editable sin pago' });
    expect(await prisma.division.count({ where: { liga: { userId: USER_ID } } })).toBe(3);
    expect(await prisma.freeManagementGrant.count({ where: { userId: USER_ID } })).toBe(0);
  }, 45_000);

  test('serializes the third free division under contention', async () => {
    await setup();
    await createDivisions();
    const base = {
      maxEquipos: 8,
      ligaId: `${DOMAIN_PREFIX}-league`,
      categoriaId: `${DOMAIN_PREFIX}-category`,
      tipoId: `${DOMAIN_PREFIX}-type`,
      estadoLigaId: `${DOMAIN_PREFIX}-status`,
      tipoCompetenciaId: `${DOMAIN_PREFIX}-competition`,
    };
    const actor = { id: USER_ID, email: `${USER_ID}@example.test`, rol: 'LIGA' as const };
    await prisma.division.delete({ where: { id: `${DOMAIN_PREFIX}-division-c` } });
    const contenders = await Promise.allSettled([
      divisionService.create({ ...base, nombre: 'Contendiente uno' }, actor),
      divisionService.create({ ...base, nombre: 'Contendiente dos' }, actor),
    ]);

    expect(contenders.filter(({ status }) => status === 'fulfilled')).toHaveLength(1);
    expect(contenders.filter(({ status }) => status === 'rejected')).toHaveLength(1);
    expect(await prisma.division.count({ where: { ligaId: `${DOMAIN_PREFIX}-league` } })).toBe(3);
  }, 30_000);

  test('allows free mutations beyond the historical free grant and preserves deletion', async () => {
    const { account } = await setup();
    await createDivisions();
    await prisma.freeManagementGrant.create({
      data: {
        userId: USER_ID, billingAccountId: account.id,
        divisionId: `${DOMAIN_PREFIX}-division-a`, divisionIdSnapshot: `${DOMAIN_PREFIX}-division-a`,
        divisionNameSnapshot: 'Division a', leagueId: `${DOMAIN_PREFIX}-league`,
        leagueIdSnapshot: `${DOMAIN_PREFIX}-league`, leagueNameSnapshot: 'Liga billing',
        source: 'INITIAL_FREE',
      },
    });
    const actor = { id: USER_ID, email: `${USER_ID}@example.test`, rol: 'LIGA' as const };
    await expect(divisionService.update(
      `${DOMAIN_PREFIX}-division-a`, { nombre: 'Division gratuita editable' }, actor,
    )).resolves.toMatchObject({ nombre: 'Division gratuita editable' });
    await expect(divisionService.update(
      `${DOMAIN_PREFIX}-division-b`, { nombre: 'Editable sin grant' }, actor,
    )).resolves.toMatchObject({ nombre: 'Editable sin grant' });
    await expect(prisma.division.findUniqueOrThrow({ where: { id: `${DOMAIN_PREFIX}-division-b` } }))
      .resolves.toMatchObject({ nombre: 'Editable sin grant' });
    await expect(divisionService.delete(`${DOMAIN_PREFIX}-division-b`, actor)).resolves.toBeUndefined();
    await expect(prisma.division.findUnique({ where: { id: `${DOMAIN_PREFIX}-division-b` } })).resolves.toBeNull();
  }, 30_000);

  test('exposes free plan management only to owners and hides it from other users', async () => {
    await setup();
    await createDivisions();
    await prisma.user.create({ data: { id: FOREIGN_USER_ID, email: `${FOREIGN_USER_ID}@example.test`, rol: 'CAPITAN' } });
    const [assignedId, unassignedId] = DIVISION_IDS_FOR_TEST;
    const owner = { id: USER_ID, email: `${USER_ID}@example.test`, rol: 'LIGA' as const };
    const foreign = { id: FOREIGN_USER_ID, email: `${FOREIGN_USER_ID}@example.test`, rol: 'CAPITAN' as const };
    const listed = await divisionService.listByLiga(`${DOMAIN_PREFIX}-league`, owner);
    for (const value of [
      await divisionService.getById(assignedId, owner),
      await divisionService.getById(unassignedId, owner),
      ...listed,
      await ligaService.getById(`${DOMAIN_PREFIX}-league`, owner),
    ]) {
      expect(value).toMatchObject({ managementAccess: 'FULL', managementReason: 'FREE' });
      expect(value).not.toHaveProperty('migrationOverlayActive');
    }

    const foreignDivision = await divisionService.getById(assignedId, foreign);
    const foreignList = await divisionService.listByLiga(`${DOMAIN_PREFIX}-league`, foreign);
    const foreignLeague = await ligaService.getById(`${DOMAIN_PREFIX}-league`, foreign);
    for (const value of [foreignDivision, ...foreignList, foreignLeague]) {
      expect(value).not.toHaveProperty('managementAccess');
      expect(value).not.toHaveProperty('managementReason');
      expect(value).not.toHaveProperty('migrationOverlayActive');
    }
  }, 45_000);

  test('allows shared-resource mutations for a free league', async () => {
    await setup();
    await createDivisions();
    const referee = await prisma.ligaArbitro.create({
      data: { ligaId: `${DOMAIN_PREFIX}-league`, nombre: 'Arbitro original' },
    });
    const actor = { id: USER_ID, email: `${USER_ID}@example.test`, rol: 'LIGA' as const };
    await expect(ligaService.updateArbitro(
      `${DOMAIN_PREFIX}-league`, referee.id, { nombre: 'Editable sin plan' }, actor,
    )).resolves.toMatchObject({ nombre: 'Editable sin plan' });
    await expect(prisma.ligaArbitro.findUniqueOrThrow({ where: { id: referee.id } }))
      .resolves.toMatchObject({ nombre: 'Editable sin plan' });
  }, 30_000);
});
