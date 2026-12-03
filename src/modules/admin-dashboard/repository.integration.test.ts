import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { prisma } from '../../config/database';
import { dashboardRepository } from './repository';
import { recordUserPlatform } from '../user/platform';
import { configureRawQuerySchema } from '../../utils/rawDatabaseSchema';

const prefix = 'it-dashboard';
const query = { search: prefix, page: 1, category: 'Todas' };

describe('dashboard read projections', () => {
  beforeAll(async () => {
    await prisma.user.createMany({ data: Array.from({ length: 21 }, (_, i) => ({
      id: `${prefix}-user-${String(i).padStart(2, '0')}`, name: `${prefix} Persona ${i}`, email: `${prefix}-${i}@example.test`, rol: 'LIGA',
      createdAt: new Date('2026-01-01T00:00:00Z'),
    })) });
    await prisma.ubicacion.create({ data: { id: prefix, nombreCompleto: prefix, estado: 'Test', municipio: 'Test', lat: 0, lng: 0, timeZone: 'UTC' } });
    await prisma.categoria.create({ data: { id: prefix, nombre: prefix } });
    await prisma.tipo.create({ data: { id: prefix, nombre: prefix } });
    await prisma.estadoLiga.create({ data: { id: prefix, nombre: 'Etiqueta renombrada', codigo: 'BORRADOR' } });
    await prisma.tipoCompetencia.create({ data: { id: prefix, nombre: prefix, codigo: 'LIGA_Y_ELIMINATORIAS' } });
    await prisma.liga.create({ data: { id: prefix, nombre: prefix, nombreNormalizado: prefix, descripcion: prefix, userId: `${prefix}-user-00`, ubicacionId: prefix } });
    for (const id of [`${prefix}-a`, `${prefix}-b`]) {
      await prisma.division.create({ data: { id, nombre: id, ligaId: prefix, maxEquipos: 2, categoriaId: prefix, tipoId: prefix, estadoLigaId: prefix, tipoCompetenciaId: prefix } });
    }
    await prisma.equipo.create({ data: { id: prefix, nombre: prefix, nombreNormalizado: prefix, userId: `${prefix}-user-00` } });
    await prisma.jugador.create({ data: { id: prefix, nombre: prefix, posicion: 'DELANTERO' } });
    for (const divisionId of [`${prefix}-a`, `${prefix}-b`]) {
      await prisma.divisionEquipo.create({ data: { divisionId, equipoId: prefix } });
      await prisma.divisionJugador.create({ data: { divisionId, equipoId: prefix, jugadorId: prefix, dorsal: 1 } });
    }
    await prisma.jornada.create({ data: { id: prefix, divisionId: `${prefix}-a`, numero: 1 } });
    await prisma.rondaPlayoff.create({ data: { id: prefix, divisionId: `${prefix}-a`, nombre: 'Final', orden: 1 } });
    await prisma.partido.create({ data: { id: prefix, jornadaId: prefix, rondaPlayoffId: prefix } });
  });

  afterAll(async () => {
    await prisma.liga.deleteMany({ where: { id: prefix } });
    await prisma.equipo.deleteMany({ where: { id: prefix } });
    await prisma.jugador.deleteMany({ where: { id: prefix } });
    await prisma.user.deleteMany({ where: { id: { startsWith: `${prefix}-user-` } } });
    await prisma.ubicacion.deleteMany({ where: { id: prefix } });
    await prisma.categoria.deleteMany({ where: { id: prefix } });
    await prisma.tipo.deleteMany({ where: { id: prefix } });
    await prisma.estadoLiga.deleteMany({ where: { id: prefix } });
    await prisma.tipoCompetencia.deleteMany({ where: { id: prefix } });
  });

  it('paginates deterministically when registration dates tie and exposes only selected fields', async () => {
    const first = await dashboardRepository.users(query);
    const second = await dashboardRepository.users({ ...query, page: 2 });
    expect(first.total).toBe(21);
    expect(first.items).toHaveLength(20);
    expect(second.items.map(u => u.id)).toEqual([`${prefix}-user-20`]);
    expect(first.items[0]).toEqual({ id: `${prefix}-user-00`, name: `${prefix} Persona 0`, email: `${prefix}-0@example.test`,
      role: 'LIGA', createdAt: '2026-01-01T00:00:00.000Z', leagues: 1, teams: 1 });
    expect((await dashboardRepository.users({ ...query, search: `${prefix}-20@` })).total).toBe(1);
  });

  it('counts shared teams/players once and playoff matches once even with a jornada', async () => {
    const result = await dashboardRepository.leagues({ ...query, category: 'BORRADOR' });
    expect(result.total).toBe(1);
    expect(result.items[0]).toMatchObject({ id: prefix, teams: 1, players: 1, matches: 1, divisions: 2, states: ['Etiqueta renombrada'] });
    expect((await dashboardRepository.leagues({ ...query, category: 'EN_CURSO' })).total).toBe(0);
  });

  it('does not infer paid access from being an organizer or owning a league', async () => {
    const result = await dashboardRepository.subscriptions(query);
    expect(result.total).toBe(21);
    expect(result.items.every(u => u.plan === 'Gratis' && u.activeUntil === null)).toBe(true);
  });

  it('executes UTC aggregate queries in the configured schema with real catalogs and no fabricated telemetry', async () => {
    const result = await dashboardRepository.snapshot();
    expect(result.mode).toBe('live');
    expect(result.trend).toHaveLength(90);
    expect(result.trend.at(-1)?.registered).toBe(result.totals.users);
    expect(result.totals.matches).toBeGreaterThanOrEqual(1);
    expect(result.catalogs).toContainEqual(expect.objectContaining({ name: 'Etiqueta renombrada', code: 'BORRADOR' }));
    expect(result).not.toHaveProperty('usage');
    expect(result).not.toHaveProperty('services');
  });

  it('counts exclusive platforms, repeated reports and unknown accounts without duplicating users', async () => {
    await Promise.all([recordUserPlatform(`${prefix}-user-00`, 'ANDROID'), recordUserPlatform(`${prefix}-user-00`, 'ANDROID')]);
    await recordUserPlatform(`${prefix}-user-01`, 'IOS');
    await recordUserPlatform(`${prefix}-user-02`, 'ANDROID');
    await recordUserPlatform(`${prefix}-user-02`, 'IOS');
    const result = await dashboardRepository.snapshot();
    expect(result.platforms).toEqual({ androidOnly: 1, iosOnly: 1, both: 1, unknown: result.totals.users - 3 });
    expect(Object.values(result.platforms).reduce((sum, n) => sum + n, 0)).toBe(result.totals.users);
  });

  it('preserves first detection, throttles writes, advances after 24h and cascades on account deletion', async () => {
    const userId = `${prefix}-cascade`;
    await prisma.user.create({ data: { id: userId, email: `${userId}@example.test` } });
    try {
      await recordUserPlatform(userId, 'IOS');
      const key = { userId_platform: { userId, platform: 'IOS' as const } };
      const first = await prisma.userPlatformObservation.findUniqueOrThrow({ where: key });
      await recordUserPlatform(userId, 'IOS');
      expect(await prisma.userPlatformObservation.findUniqueOrThrow({ where: key })).toEqual(first);
      const aged = await prisma.$transaction(async tx => {
        await configureRawQuerySchema(tx);
        const [clock] = await tx.$queryRaw<Array<{ first: Date; last: Date }>>`SELECT NOW() - INTERVAL '3 days' AS first, NOW() - INTERVAL '2 days' AS last`;
        return tx.userPlatformObservation.update({ where: key, data: { firstSeenAt: clock.first, lastSeenAt: clock.last } });
      });
      await recordUserPlatform(userId, 'IOS');
      const updated = await prisma.userPlatformObservation.findUniqueOrThrow({ where: key });
      expect(updated.firstSeenAt).toEqual(aged.firstSeenAt);
      expect(updated.lastSeenAt.getTime()).toBeGreaterThan(aged.lastSeenAt.getTime());
    } finally { await prisma.user.delete({ where: { id: userId } }); }
    expect(await prisma.userPlatformObservation.count({ where: { userId } })).toBe(0);
  });
});
