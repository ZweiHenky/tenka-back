import 'dotenv/config';

async function audit() {
  const { assertSchemaAuditTarget } = require('../../scripts/db-safety.mjs');
  assertSchemaAuditTarget(process.argv.slice(2));
  const { prisma } = await import('../config/database');
  try {
    return await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SET TRANSACTION READ ONLY`;
      await tx.$executeRaw`SET LOCAL statement_timeout = '8s'`;
      const [meta] = await tx.$queryRaw<Array<{ legacy: boolean; reset: Date | null; valid: boolean }>>`
        SELECT current_schema() = 'public' AND current_setting('transaction_read_only') = 'on' AS valid,
          EXISTS (SELECT FROM pg_attribute WHERE attrelid = 'public."User"'::regclass
                  AND attname = 'jugadorId' AND NOT attisdropped) AS legacy,
          stats_reset AS reset FROM pg_stat_database WHERE datname = current_database()`;
      if (!meta?.valid) throw new Error('Unexpected schema or transaction mode');
      const [links] = await tx.$queryRaw<object[]>`
        SELECT count(*)::int AS players, count(j."userId")::int AS linked,
          count(*) FILTER (WHERE j."userId" IS NOT NULL AND u.id IS NULL)::int AS orphaned
        FROM public.jugadores j LEFT JOIN public."User" u ON u.id = j."userId"`;
      const legacy = meta.legacy ? (await tx.$queryRaw<object[]>`
        SELECT count(*)::int AS populated,
          count(*) FILTER (WHERE j.id IS NULL)::int AS missing,
          count(*) FILTER (WHERE j.id IS NOT NULL AND j."userId" IS NULL)::int AS legacy_only,
          count(*) FILTER (WHERE j."userId" <> u.id)::int AS conflicting,
          count(*) FILTER (WHERE j."userId" = u.id)::int AS matching
        FROM public."User" u LEFT JOIN public.jugadores j ON j.id = u."jugadorId"
        WHERE u."jugadorId" IS NOT NULL`)[0] : null;
      const indexes = await tx.$queryRaw`
        SELECT s.indexrelname AS name, pg_relation_size(i.indexrelid)::text AS bytes,
          s.idx_scan::text AS scans, i.indisvalid AND i.indisready AS valid, i.indisunique AS unique_index,
          pg_get_indexdef(i.indexrelid, 1, true) AS first_key
        FROM pg_stat_user_indexes s JOIN pg_index i ON i.indexrelid = s.indexrelid
        WHERE s.schemaname = 'public' AND s.indexrelname IN (
          'User_jugadorId_key', 'jugadores_userId_key',
          'partidos_referee_access_partidoId_idx', 'partidos_referee_access_partidoId_key',
          'ligas_canchas_ligaId_idx', 'ligas_canchas_ligaId_nombreNormalizado_key',
          'ligas_arbitros_ligaId_idx', 'ligas_arbitros_ligaId_nombre_key',
          'partidos_jornadaId_idx', 'partidos_jornadaId_fecha_idx',
          'partidos_rondaPlayoffId_idx', 'partidos_rondaPlayoffId_fecha_idx',
          'tandas_arbitrales_ligaId_idx', 'tandas_arbitrales_ligaId_nombre_key'
        ) ORDER BY s.indexrelname`;
      const retention = await tx.$queryRaw`
        SELECT 'notices' AS queue, status::text AS state, count(*)::int AS expired
        FROM public.notification_outbox
        WHERE "lockedBy" IS NULL AND "leaseUntil" IS NULL AND "aggregationKey" IS NULL
          AND "updatedAt" <= (NOW() AT TIME ZONE 'UTC') - CASE status
            WHEN 'SENT' THEN INTERVAL '30 days' WHEN 'CANCELLED' THEN INTERVAL '15 days'
            WHEN 'DEAD' THEN INTERVAL '90 days' END
        GROUP BY status
        UNION ALL
        SELECT 'tags', status::text, count(*)::int
        FROM public.onesignal_tag_cleanup_jobs
        WHERE "lockedBy" IS NULL AND "leaseUntil" IS NULL
          AND "updatedAt" <= (NOW() AT TIME ZONE 'UTC') - CASE status
            WHEN 'SYNCED' THEN INTERVAL '30 days' WHEN 'DEAD' THEN INTERVAL '90 days' END
        GROUP BY status`;
      return { statsReset: meta.reset, links, legacy, indexes, retention };
    }, { isolationLevel: 'RepeatableRead' });
  } finally {
    await prisma.$disconnect();
  }
}

audit().then((summary) => console.log(JSON.stringify(summary))).catch((error) => {
  const code = /^P\d{4}$/.test(error?.code) ? error.code : 'AUDIT_FAILED';
  console.error(`Auditoría de esquema bloqueada o fallida: ${code}`);
  process.exitCode = 1;
});
