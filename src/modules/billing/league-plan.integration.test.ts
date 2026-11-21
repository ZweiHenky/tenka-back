import { afterEach, describe, expect, test } from 'vitest';
import { prisma } from '../../config/database';
import { env } from '../../config/env';
import { ensureBillingAccount } from './service';
import { ligaService } from '../liga/service';
import { divisionService } from '../division/service';
import { putLeaguePlanSelection, resolveLeaguePlan, assertLeaguePlanAccess } from './leaguePlan';
import { persistAdFreeSnapshot, getAdFreeCoverageForOwner } from './adFreeService';
import { adFreeSnapshot } from '../../test/fixtures/adFree';
import { truncateIntegrationBillingData } from '../../test/integration/cleanup';
import { getAccountQuota } from '../../utils/accountQuota';

const prefix = 'it-league-plan';
const userId = `${prefix}-owner`;
const actor = { id: userId, email: `${userId}@example.test`, rol: 'LIGA' as const };
const previousFlag = env.BILLING_AD_FREE_ENABLED;
afterEach(async () => {
  env.BILLING_AD_FREE_ENABLED = previousFlag;
  await prisma.$transaction((tx) => truncateIntegrationBillingData(tx));
  await prisma.liga.deleteMany({ where: { userId } });
  await prisma.user.deleteMany({ where: { id: userId } });
  await prisma.ubicacion.deleteMany({ where: { id: prefix } });
  await prisma.categoria.deleteMany({ where: { id: prefix } });
  await prisma.tipo.deleteMany({ where: { id: prefix } });
  await prisma.estadoLiga.deleteMany({ where: { id: prefix } });
  await prisma.tipoCompetencia.deleteMany({ where: { id: prefix } });
});

async function setup() {
  env.BILLING_AD_FREE_ENABLED = true;
  await prisma.user.create({ data: { id: userId, email: actor.email, rol: 'LIGA' } });
  const account = await prisma.$transaction((tx) => ensureBillingAccount(tx, userId));
  await prisma.ubicacion.create({ data: { id: prefix, lat: 0, lng: 0, nombreCompleto: 'Test', estado: 'Test', municipio: 'Test', timeZone: 'UTC' } });
  await prisma.categoria.create({ data: { id: prefix, nombre: prefix } });
  await prisma.tipo.create({ data: { id: prefix, nombre: prefix } });
  await prisma.estadoLiga.create({ data: { id: prefix, nombre: prefix, codigo: 'EN_CURSO' } });
  await prisma.tipoCompetencia.create({ data: { id: prefix, nombre: prefix, codigo: 'LIGA_Y_ELIMINATORIAS' } });
  const league = await ligaService.create({ nombre: prefix, descripcion: 'Plan test', ubicacionId: prefix }, actor);
  const base = { ligaId: league.id, maxEquipos: 8, categoriaId: prefix, tipoId: prefix, estadoLigaId: prefix, tipoCompetenciaId: prefix };
  return { account, league, base };
}

describe('Free and Plan 1 launch', () => {
  test('enforces free limits, unlocks paid divisions and restores read-only excess on expiry without deleting data', async () => {
    const { account, league, base } = await setup();
    const divisions = [];
    for (let i = 1; i <= 3; i++) divisions.push(await divisionService.create({ ...base, nombre: `División ${i}` }, actor));
    await expect(divisionService.create({ ...base, nombre: 'Cuarta gratis' }, actor)).rejects.toMatchObject({ code: 'QUOTA_DIVISIONS_EXCEEDED' });
    await expect(ligaService.create({ nombre: `${prefix}-second`, descripcion: '', ubicacionId: prefix }, actor)).rejects.toMatchObject({ code: 'QUOTA_LEAGUES_EXCEEDED' });

    const [{ now }] = await prisma.$queryRaw<Array<{ now: Date }>>`SELECT NOW() AS now`;
    const snapshot = adFreeSnapshot(account.id, 'GOOGLE', now);
    snapshot.subscriptions[0].endsAtMs = snapshot.subscriptions[0].currentPeriodEndsAtMs = now.getTime() + 3_600_000;
    snapshot.subscriptions[0].transactions[0].expirationDateMs = snapshot.subscriptions[0].transactions[0].effectiveExpirationDateMs = now.getTime() + 3_600_000;
    await persistAdFreeSnapshot(account.id, snapshot);
    await expect(getAccountQuota(userId)).resolves.toMatchObject({ limits: { leagues: 1, divisions: null } });
    const fourth = await divisionService.create({ ...base, nombre: 'Cuarta pagada' }, actor);
    await divisionService.create({ ...base, nombre: 'Quinta pagada' }, actor);
    await expect(ligaService.create({ nombre: `${prefix}-paid-second`, descripcion: '', ubicacionId: prefix }, actor)).rejects.toMatchObject({ code: 'QUOTA_LEAGUES_EXCEEDED' });
    await expect(ligaService.getById(league.id)).resolves.toMatchObject({ adCoverage: { adsSuppressed: true } });
    expect(await ligaService.getById(league.id)).not.toHaveProperty('managementAccess');

    const expired = structuredClone(snapshot);
    expired.observedAt = new Date(now.getTime() + 1).toISOString();
    Object.assign(expired.subscriptions[0], { status: 'expired', givesAccess: false });
    await persistAdFreeSnapshot(account.id, expired);
    await expect(getAccountQuota(userId)).resolves.toMatchObject({ limits: { leagues: 1, divisions: 3 } });
    await expect(divisionService.update(fourth.id, { nombre: 'No guardar' }, actor)).rejects.toMatchObject({ code: 'BILLING_RESOURCE_READ_ONLY' });
    await expect(divisionService.update(divisions[0].id, { nombre: 'Gratis editable' }, actor)).resolves.toMatchObject({ nombre: 'Gratis editable' });
    await expect(prisma.$transaction((tx) => assertLeaguePlanAccess(tx, { divisionId: fourth.id, capability: 'WRITE_RESULT' }))).rejects.toMatchObject({ code: 'BILLING_RESOURCE_READ_ONLY' });
    await expect(divisionService.getById(fourth.id, actor)).resolves.toMatchObject({ managementAccess: 'READ_ONLY' });
    await expect(getAdFreeCoverageForOwner(userId, league.id)).resolves.toEqual({ adsSuppressed: false, validUntil: null });
    expect(await prisma.division.count({ where: { ligaId: league.id } })).toBe(5);
  }, 90_000);

  test('requires explicit legacy selection, validates ownership/version and scopes paid ads to the selected league', async () => {
    const { account, league, base } = await setup();
    await prisma.billingManagementSelection.deleteMany({ where: { userId } });
    const second = await prisma.liga.create({ data: { nombre: `${prefix}-legacy`, nombreNormalizado: `${prefix}-legacy`, descripcion: '', userId, ubicacionId: prefix } });
    const divisions = [];
    for (let i = 0; i < 4; i++) divisions.push(await prisma.division.create({ data: { ...base, nombre: `Legacy ${i}` } }));
    await expect(resolveLeaguePlan(userId)).resolves.toMatchObject({ selectionRequired: true, selectedLeagueId: null });
    await expect(divisionService.update(divisions[0].id, { nombre: 'No guardar' }, actor)).rejects.toMatchObject({ code: 'BILLING_RESOURCE_READ_ONLY' });
    await expect(putLeaguePlanSelection(userId, { leagueId: second.id, freeDivisionIds: [divisions[0].id], expectedVersion: 0 })).rejects.toMatchObject({ statusCode: 422 });
    const selected = await putLeaguePlanSelection(userId, { leagueId: league.id, freeDivisionIds: divisions.slice(1).map(({ id }) => id), expectedVersion: 0 });
    await expect(putLeaguePlanSelection(userId, { leagueId: league.id, freeDivisionIds: [divisions[0].id], expectedVersion: 0 })).rejects.toMatchObject({ statusCode: 409 });
    expect(selected.managedDivisionIds).toEqual(divisions.slice(1).map(({ id }) => id));
    const [{ now }] = await prisma.$queryRaw<Array<{ now: Date }>>`SELECT NOW() AS now`;
    await persistAdFreeSnapshot(account.id, adFreeSnapshot(account.id, 'APPLE', now));
    await expect(getAdFreeCoverageForOwner(userId, league.id)).resolves.toMatchObject({ adsSuppressed: true });
    await expect(getAdFreeCoverageForOwner(userId, second.id)).resolves.toEqual({ adsSuppressed: false, validUntil: null });
    await expect(ligaService.getById(second.id, actor)).resolves.toMatchObject({ managementAccess: 'READ_ONLY' });
  }, 90_000);
});
