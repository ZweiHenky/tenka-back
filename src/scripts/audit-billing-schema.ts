import 'dotenv/config';

type Table = {
  name: string;
  dates: string[];
  dimensions: string[];
};

async function audit() {
  const { assertSchemaAuditTarget } = require('../../scripts/db-safety.mjs');
  assertSchemaAuditTarget(process.argv.slice(2));
  const { prisma } = await import('../config/database');
  const { Prisma } = await import('../generated/prisma/client');
  try {
    return await prisma.$transaction(async tx => {
      await tx.$executeRaw`SET TRANSACTION READ ONLY`;
      await tx.$executeRaw`SET LOCAL statement_timeout = '8s'`;
      const [meta] = await tx.$queryRaw<{ valid: boolean; reset: Date | null }[]>`
        SELECT current_schema() = 'public' AND current_setting('transaction_read_only') = 'on' AS valid,
          stats_reset AS reset FROM pg_stat_database WHERE datname = current_database()`;
      if (!meta?.valid) throw new Error('Invalid audit context');
      const tables = await tx.$queryRaw<Table[]>`
        SELECT c.relname::text AS name,
          ARRAY(SELECT a.attname::text FROM pg_attribute a WHERE a.attrelid=c.oid AND NOT a.attisdropped
            AND a.attname IN ('createdAt','updatedAt','verifiedAt','observedAt','receivedAt','appliedAt','requestedAt')) AS dates,
          ARRAY(SELECT a.attname::text FROM pg_attribute a JOIN pg_type t ON t.oid=a.atttypid
            WHERE a.attrelid=c.oid AND NOT a.attisdropped AND t.typtype='e'
            AND a.attname IN ('environment','storeEnvironment','store','status','providerStatus','mode','state','source')) AS dimensions,
          pg_total_relation_size(c.oid)::text AS bytes,
          ARRAY(SELECT conname::text FROM pg_constraint WHERE conrelid=c.oid) AS constraints,
          ARRAY(SELECT DISTINCT conrelid::regclass::text FROM pg_constraint WHERE confrelid=c.oid) AS dependents,
          ARRAY(SELECT tgname::text FROM pg_trigger WHERE tgrelid=c.oid AND NOT tgisinternal) AS triggers,
          (SELECT jsonb_object_agg(indexrelname,idx_scan) FROM pg_stat_user_indexes WHERE relid=c.oid) AS scans
        FROM pg_class c WHERE c.relnamespace='public'::regnamespace AND c.relkind='r'
          AND (c.relname ~ '^billing_[a-z_]+$' OR c.relname IN ('free_management_grants','division_capacity_assignments'))
        ORDER BY c.relname`;
      if (!tables.length) throw new Error('Missing billing schema');
      // Identifiers only come from the restricted catalog query above.
      const column = (name: string) => {
        if (!/^[a-zA-Z_]+$/.test(name)) throw new Error('Unexpected identifier');
        return Prisma.raw(`"${name}"`);
      };
      const queries = tables.map(({ name, dates, dimensions }) => {
        const fields = dimensions.map(key => Prisma.sql`${column(key)}::text AS ${column(key)}`);
        if (name === 'billing_checkout_attempts') fields.push(Prisma.sql`"terminalAt" IS NULL AS pending`);
        if (name === 'billing_change_operations') fields.push(Prisma.sql`"nextReconciliationAt" IS NOT NULL AS scheduled`);
        if (name === 'billing_ad_free_attempts') fields.push(Prisma.sql`"terminalAt" IS NULL AS pending`);
        if (name === 'billing_ad_free_coverage') fields.push(Prisma.sql`coalesce("activeUntil" > now(), false) AND "blockedReason" IS NULL AS current`);
        const groups = fields.length ? Prisma.sql`GROUP BY ${Prisma.join(fields.map((_, i) => Prisma.raw(String(i+1))))}` : Prisma.empty;
        for (const key of dates) fields.push(Prisma.sql`max(${column(key)}) AS ${column(key)}`);
        fields.push(Prisma.sql`count(*) AS rows`);
        return Prisma.sql`SELECT ${name}::text AS name, to_jsonb(s) AS summary
          FROM (SELECT ${Prisma.join(fields)} FROM public.${column(name)} ${groups} HAVING count(*) > 0) s`;
      });
      const activity = await tx.$queryRaw(Prisma.join(queries, ' UNION ALL '));
      const archive = tables.some(t => t.name === 'billing_capacity_archive')
        ? await tx.$queryRaw`SELECT "sourceTable", count(*)::int AS rows
          FROM public.billing_capacity_archive GROUP BY 1 ORDER BY 1`
        : null;
      const [capacity] = await tx.$queryRaw<object[]>`
        SELECT
          (SELECT count(*)::int FROM public.billing_periods WHERE LEAST("effectiveEnd","endedEarlyAt") > now()) AS unexpired,
          (SELECT count(*)::int FROM public.billing_local_graces WHERE status = 'ACTIVE') AS grace,
          (SELECT count(*)::int FROM public.free_management_grants WHERE "convertedToAssignmentId" IS NOT NULL) AS conversions,
          (SELECT count(*)::int FROM public.billing_provider_subscriptions
            WHERE "storeEnvironment" <> 'SANDBOX' OR "providerStatus" NOT IN ('EXPIRED','REVOKED')) AS unresolved`;
      return { meta, tables, activity, capacity, archive };
    }, { isolationLevel: 'RepeatableRead', timeout: 20000 });
  } finally {
    await prisma.$disconnect();
  }
}

audit().then(result => console.log(JSON.stringify(result))).catch(() => {
  console.error('Auditoría de cobros interrumpida. Revisa el destino y el esquema.');
  process.exitCode = 1;
});
