import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { randomUUID } from 'node:crypto';
import { PrismaClient } from '../../generated/prisma/client';
import { enqueueScheduleChange } from '../../modules/notification/scheduleChangeOutbox';
import { pruneNotificationHistory } from '../../modules/notification/retention';
import {
  getIntegrationPgConnectionString,
  INTEGRATION_SCHEMA,
} from './database';

let prisma: PrismaClient;
let observer: Pool;

beforeAll(() => {
  const connectionString = getIntegrationPgConnectionString();
  prisma = new PrismaClient({
    adapter: new PrismaPg(
      { connectionString, max: 1 },
      { schema: INTEGRATION_SCHEMA },
    ),
  });
  observer = new Pool({ connectionString, max: 4 });
});

async function createDivisionFixture(suffix: string): Promise<string> {
  const user = await prisma.user.create({ data: { id: `user-${suffix}`, email: `${suffix}@integration.test` } });
  const ubicacion = await prisma.ubicacion.create({ data: { id: `location-${suffix}`, lat: 0, lng: 0, nombreCompleto: 'Test', estado: 'Test', municipio: 'Test', timeZone: 'UTC' } });
  const liga = await prisma.liga.create({ data: { id: `league-${suffix}`, nombre: 'Test', nombreNormalizado: `test-${suffix}`, descripcion: 'Test', userId: user.id, ubicacionId: ubicacion.id } });
  const [categoria, tipo, estadoLiga, tipoCompetencia] = await Promise.all([
    prisma.categoria.create({ data: { id: `category-${suffix}`, nombre: 'Test' } }),
    prisma.tipo.create({ data: { id: `type-${suffix}`, nombre: 'Test' } }),
    prisma.estadoLiga.create({ data: { id: `status-${suffix}`, nombre: 'En Curso', codigo: 'EN_CURSO' } }),
    prisma.tipoCompetencia.create({ data: { id: `competition-${suffix}`, nombre: 'Test', codigo: 'LIGA_Y_ELIMINATORIAS' } }),
  ]);
  const division = await prisma.division.create({ data: {
    id: `division-${suffix}`, nombre: 'Test', maxEquipos: 8, ligaId: liga.id,
    categoriaId: categoria.id, tipoId: tipo.id, estadoLigaId: estadoLiga.id, tipoCompetenciaId: tipoCompetencia.id,
  } });
  return division.id;
}

afterAll(async () => {
  await prisma.$disconnect();
  await observer.end();
});

test('a rolled-back Prisma transaction is never visible to an independent pg connection', async () => {
  const id = `rollback-${Date.now()}`;
  const rollback = new Error('intentional rollback');

  await expect(
    prisma.$transaction(async (transaction) => {
      await transaction.categoria.create({ data: { id, nombre: 'rollback smoke test' } });

      const duringTransaction = await observer.query<{ count: string }>(
        `SELECT count(*) FROM "${INTEGRATION_SCHEMA}"."categorias" WHERE id = $1`,
        [id],
      );
      expect(Number(duringTransaction.rows[0].count)).toBe(0);

      throw rollback;
    }),
  ).rejects.toBe(rollback);

  const afterRollback = await observer.query<{ count: string }>(
    `SELECT count(*) FROM "${INTEGRATION_SCHEMA}"."categorias" WHERE id = $1`,
    [id],
  );
  expect(Number(afterRollback.rows[0].count)).toBe(0);
});

test('jornada and notification outbox rows roll back together', async () => {
  const suffix = `outbox-rollback-${Date.now()}`;
  const divisionId = await createDivisionFixture(suffix);
  const jornadaId = `jornada-${suffix}`;

  await expect(prisma.$transaction(async (transaction) => {
    await transaction.jornada.create({ data: { id: jornadaId, numero: 1, divisionId } });
    await transaction.notificationOutbox.createMany({ data: [
      { eventKey: `jornada-generated:${jornadaId}:registered`, jornadaId, divisionId, audience: 'REGISTERED', providerIdempotencyKey: randomUUID() },
      { eventKey: `jornada-generated:${jornadaId}:followers`, jornadaId, divisionId, audience: 'FOLLOWERS', providerIdempotencyKey: randomUUID() },
    ] });
    throw new Error('intentional outbox rollback');
  })).rejects.toThrow('intentional outbox rollback');

  expect(await prisma.jornada.count({ where: { id: jornadaId } })).toBe(0);
  expect(await prisma.notificationOutbox.count({ where: { jornadaId } })).toBe(0);
});

test('two workers claim each outbox row exactly once with skip locked', async () => {
  const suffix = `outbox-claim-${Date.now()}`;
  const divisionId = await createDivisionFixture(suffix);
  const jornada = await prisma.jornada.create({ data: { id: `jornada-${suffix}`, numero: 1, divisionId } });
  await prisma.notificationOutbox.createMany({ data: Array.from({ length: 6 }, (_, index) => ({
    eventKey: `claim:${suffix}:${index}`,
    jornadaId: jornada.id,
    divisionId,
    audience: index % 2 ? 'FOLLOWERS' : 'REGISTERED',
    providerIdempotencyKey: randomUUID(),
  })) });

  // Prisma stamps nextAttemptAt with the application clock (@default(now())) while the claim
  // compares against the server's NOW(). A few hundred ms of drift between the two is enough to
  // leave every row "not yet due", so anchor them to the database clock instead.
  await observer.query(
    `UPDATE "${INTEGRATION_SCHEMA}".notification_outbox
        SET "nextAttemptAt" = NOW() - INTERVAL '1 minute'
      WHERE "divisionId" = $1`,
    [divisionId],
  );

  // Scoped to this test's division: an unfiltered claim would also pick up rows left by
  // other tests in this file.
  const claim = async (workerId: string) => observer.query<{ id: string }>(`
    WITH due AS (
      SELECT id FROM "${INTEGRATION_SCHEMA}".notification_outbox
      WHERE status = 'PENDING' AND "nextAttemptAt" <= NOW() AND "divisionId" = $2
      ORDER BY "nextAttemptAt" FOR UPDATE SKIP LOCKED LIMIT 3
    )
    UPDATE "${INTEGRATION_SCHEMA}".notification_outbox job
    SET status = 'PROCESSING', "lockedBy" = $1, "leaseUntil" = NOW() + INTERVAL '60 seconds', "updatedAt" = NOW()
    FROM due WHERE job.id = due.id RETURNING job.id
  `, [workerId, divisionId]);

  const [first, second] = await Promise.all([claim('worker-a'), claim('worker-b')]);
  const ids = [...first.rows, ...second.rows].map((row) => row.id);
  // What matters is that every row is claimed exactly once. The split depends on how the two
  // connections interleave, so only the per-worker LIMIT is guaranteed.
  expect(ids).toHaveLength(6);
  expect(new Set(ids).size).toBe(6);
  expect(first.rows.length).toBeLessThanOrEqual(3);
  expect(second.rows.length).toBeLessThanOrEqual(3);
});

test('la retención respeta plazos, trabajos activos, bloqueos y lotes concurrentes', async () => {
  const suffix = randomUUID();
  const divisionId = await createDivisionFixture(suffix);
  const { rows: [clock] } = await observer.query<{ now: Date }>('SELECT NOW() AS now');
  const ago = (days: number) => new Date(clock.now.getTime() - days * 86400000);
  const notice = (status: 'SENT' | 'CANCELLED' | 'DEAD' | 'PENDING' | 'PROCESSING', days: number) => ({
    divisionId, audience: 'REGISTERED' as const, status, eventKey: randomUUID(),
    providerIdempotencyKey: randomUUID(), updatedAt: ago(days), createdAt: ago(150),
  });
  const locked = notice('SENT', 36);
  const kept = [notice('SENT', 29), notice('CANCELLED', 14), notice('DEAD', 89),
    notice('PENDING', 120), notice('PROCESSING', 120), { ...notice('SENT', 100), lockedBy: 'other' }];
  await prisma.notificationOutbox.createMany({ data: [
    ...kept, locked, notice('CANCELLED', 16), notice('DEAD', 91),
    ...Array.from({ length: 500 }, () => notice('SENT', 31)),
  ] });
  const tag = (status: 'SYNCED' | 'DEAD' | 'PENDING' | 'PROCESSING', days: number) => ({
    oneSignalId: suffix, tag: randomUUID(), desired: false, status, updatedAt: ago(days),
  });
  const keptTags = [tag('SYNCED', 29), tag('DEAD', 89), tag('PENDING', 120), tag('PROCESSING', 120)];
  await prisma.oneSignalTagCleanupJob.createMany({ data: [...keptTags, tag('SYNCED', 31), tag('DEAD', 91)] });
  const connection = await observer.connect();
  try {
    await connection.query('BEGIN');
    await connection.query(`SELECT id FROM "${INTEGRATION_SCHEMA}".notification_outbox WHERE "eventKey" = $1 FOR UPDATE`, [locked.eventKey]);
    const batches = await Promise.all([pruneNotificationHistory(), pruneNotificationHistory()]);
    expect(batches.reduce((sum, batch) => sum + batch.processedCount, 0)).toBe(502);
    expect(batches.every((batch) => batch.processedCount >= 250)).toBe(true);
    expect((await pruneNotificationHistory()).processedCount).toBe(2);
    expect((await pruneNotificationHistory()).processedCount).toBe(0);
  } finally {
    await connection.query('ROLLBACK');
    connection.release();
  }
  expect((await pruneNotificationHistory()).processedCount).toBe(1);
  const remaining = await prisma.notificationOutbox.findMany({ where: { divisionId } });
  expect(remaining.map((row) => row.eventKey).sort()).toEqual(kept.map((row) => row.eventKey).sort());
  const tags = await prisma.oneSignalTagCleanupJob.findMany({ where: { oneSignalId: suffix } });
  expect(tags.map((row) => row.tag).sort()).toEqual(keptTags.map((row) => row.tag).sort());
}, 30_000);

test('schedule changes merge atomically and retain one provider idempotency key', async () => {
  const suffix = `schedule-merge-${Date.now()}`;
  const divisionId = await createDivisionFixture(suffix);
  const division = await prisma.division.findUniqueOrThrow({ where: { id: divisionId }, select: { ligaId: true } });
  await prisma.user.createMany({ data: [
    { id: `owner-a-${suffix}`, email: `owner-a-${suffix}@integration.test` },
    { id: `owner-b-${suffix}`, email: `owner-b-${suffix}@integration.test` },
  ] });
  await prisma.equipo.createMany({ data: [
    { id: `team-a-${suffix}`, nombre: 'A', nombreNormalizado: `a-${suffix}`, userId: `owner-a-${suffix}` },
    { id: `team-b-${suffix}`, nombre: 'B', nombreNormalizado: `b-${suffix}`, userId: `owner-b-${suffix}` },
  ] });

  await prisma.$transaction((tx) => enqueueScheduleChange(tx, {
    divisionId, ligaId: division.ligaId,
    changes: { teamIds: [`team-a-${suffix}`], jornadaIds: ['jornada-a'], partidoIds: ['partido-a'] },
  }));
  const first = await prisma.notificationOutbox.findFirstOrThrow({ where: { aggregationKey: `schedule-change:${divisionId}` } });
  await prisma.$transaction((tx) => enqueueScheduleChange(tx, {
    divisionId, ligaId: division.ligaId,
    changes: { teamIds: [`team-b-${suffix}`], jornadaIds: ['jornada-b'], partidoIds: ['partido-b'] },
  }));

  const rows = await prisma.notificationOutbox.findMany({ where: { divisionId, eventType: 'SCHEDULE_CHANGED' } });
  expect(rows).toHaveLength(1);
  expect(rows[0].providerIdempotencyKey).toBe(first.providerIdempotencyKey);
  expect(rows[0].targetUserIds).toEqual([`owner-a-${suffix}`, `owner-b-${suffix}`]);
  expect(rows[0].payload).toMatchObject({
    jornadaIds: ['jornada-a', 'jornada-b'],
    partidoIds: ['partido-a', 'partido-b'],
  });
  expect(rows[0].nextAttemptAt.getTime()).toBeGreaterThanOrEqual(first.nextAttemptAt.getTime());
});

test('claim clearing the aggregation key lets a concurrent schedule change create a fresh pending event', async () => {
  const suffix = `schedule-claim-${Date.now()}`;
  const divisionId = await createDivisionFixture(suffix);
  const division = await prisma.division.findUniqueOrThrow({ where: { id: divisionId }, select: { ligaId: true } });
  const ownerId = `owner-${suffix}`;
  const teamId = `team-${suffix}`;
  await prisma.user.create({ data: { id: ownerId, email: `${ownerId}@integration.test` } });
  await prisma.equipo.create({ data: { id: teamId, nombre: 'Team', nombreNormalizado: suffix, userId: ownerId } });
  const enqueue = (partidoId: string) => prisma.$transaction((tx) => enqueueScheduleChange(tx, {
    divisionId, ligaId: division.ligaId,
    changes: { teamIds: [teamId], jornadaIds: ['jornada'], partidoIds: [partidoId] },
  }));

  await enqueue('partido-a');
  await prisma.notificationOutbox.updateMany({ where: { aggregationKey: `schedule-change:${divisionId}` }, data: { nextAttemptAt: new Date(0) } });
  const claimed = await observer.query<{ id: string }>(`
    WITH due AS (
      SELECT id FROM "${INTEGRATION_SCHEMA}".notification_outbox
      WHERE status = 'PENDING' AND "nextAttemptAt" <= NOW()
      FOR UPDATE SKIP LOCKED LIMIT 1
    )
    UPDATE "${INTEGRATION_SCHEMA}".notification_outbox job
    SET status = 'PROCESSING', "aggregationKey" = NULL, "updatedAt" = NOW()
    FROM due WHERE job.id = due.id RETURNING job.id
  `);
  expect(claimed.rows).toHaveLength(1);

  await enqueue('partido-b');
  const rows = await prisma.notificationOutbox.findMany({ where: { divisionId, eventType: 'SCHEDULE_CHANGED' }, orderBy: { createdAt: 'asc' } });
  expect(rows).toHaveLength(2);
  expect(rows[0].status).toBe('PROCESSING');
  expect(rows[0].aggregationKey).toBeNull();
  expect(rows[1].status).toBe('PENDING');
  expect(rows[1].aggregationKey).toBe(`schedule-change:${divisionId}`);
  expect(rows[1].providerIdempotencyKey).not.toBe(rows[0].providerIdempotencyKey);
});
