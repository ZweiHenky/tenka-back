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
          ARRAY(SELECT tgname::text FROM pg_trigger WHERE tgrelid=c.oid AND NOT tgisinternal
            AND tgenabled NOT IN ('O','A')) AS "inactiveTriggers",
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
      const [capacity] = archive ? await tx.$queryRaw<object[]>`
        SELECT
          (SELECT count(*)::int FROM public.billing_periods WHERE LEAST("effectiveEnd","endedEarlyAt") > now()) AS unexpired,
          (SELECT count(*)::int FROM public.billing_local_graces WHERE status = 'ACTIVE') AS grace,
          (SELECT count(*)::int FROM public.free_management_grants WHERE "convertedToAssignmentId" IS NOT NULL) AS conversions,
          (SELECT count(*)::int FROM public.billing_provider_subscriptions
            WHERE "storeEnvironment" <> 'SANDBOX' OR "providerStatus" NOT IN ('EXPIRED','REVOKED')) AS unresolved` : [null];
      const [sandbox] = await tx.$queryRaw<object[]>`
        SELECT count(*) FILTER (WHERE "payloadRedacted" IS NULL AND "payloadPurgedAt" IS NOT NULL)::int AS purged,
          count(*) FILTER (WHERE upper("payloadRedacted"#>>'{event,environment}') = 'SANDBOX')::int AS sandbox,
          count(*) FILTER (WHERE upper("payloadRedacted"#>>'{event,environment}') = 'PRODUCTION')::int AS production,
          count(*) FILTER (WHERE "payloadRedacted"#>>'{event,environment}' IS NULL AND "eventType" = 'TEST')::int AS tests,
          (SELECT count(*)::int FROM public.free_management_grants WHERE "endReason" = 'PAID_CONVERSION' AND "endedAt" IS NOT NULL) AS converted,
          (SELECT count(*)::int FROM public.free_management_grants WHERE "endedAt" IS NULL) AS active
        FROM public.billing_webhook_events`;
      // Solo categorías conocidas: el contenido del webhook proviene de un tercero.
      const deadLetters = await tx.$queryRaw`
        SELECT CASE WHEN "lastError" IN (
          'quarantine_expired','attempts_exhausted','identity_unresolved','identity_conflict',
          'unsupported_store','environment_mismatch','invalid_test_event','internal_error',
          'account_reconciliation_in_progress','invalid_redacted_payload','billing_ownership_conflict',
          'billing_chain_conflict','billing_transaction_conflict','billing_reconciliation_failed',
          'billing_catalog_unavailable','billing_evidence_conflict'
        ) THEN "lastError" ELSE 'other' END AS reason,
        COALESCE(category, 'TOTAL') AS event,
        CASE WHEN e->>'environment' IN ('SANDBOX','PRODUCTION') THEN e->>'environment' ELSE 'UNKNOWN' END AS environment,
        CASE WHEN e->>'store' IN ('PLAY_STORE','GOOGLE_PLAY','APP_STORE','TEST_STORE') THEN e->>'store' ELSE 'UNKNOWN' END AS store,
        CASE WHEN matches.candidates = 0 THEN 'MISSING'
          WHEN matches.accounts > 1 THEN 'CONFLICT'
          WHEN matches.accounts = 1 THEN 'MATCHED'
          WHEN matches.direct THEN 'ACCOUNT_WITHOUT_IDENTITY'
          ELSE 'UNRESOLVED' END AS "identityNow",
        count(DISTINCT e->>'appUserId')::int AS "distinctAppUsers",
        count(*)::int AS rows, min(attempts) AS "minAttempts", max(attempts) AS "maxAttempts",
        sum("replayCount")::int AS replays, min("receivedAt") AS first, max("receivedAt") AS last
        FROM public.billing_webhook_events
        CROSS JOIN LATERAL (
          SELECT "payloadRedacted"->'event' AS e,
            CASE WHEN "eventType" IN ('TEST','INITIAL_PURCHASE','RENEWAL','EXPIRATION','CANCELLATION',
              'UNCANCELLATION','TRANSFER','BILLING_ISSUE','PRODUCT_CHANGE','SUBSCRIPTION_PAUSED')
              THEN "eventType" ELSE 'OTHER' END AS category
        ) payload
        CROSS JOIN LATERAL (
          SELECT count(c.value) AS candidates, count(DISTINCT p."billingAccountId") AS accounts,
            bool_or(a.id IS NOT NULL) AS direct
          FROM (
            SELECT e->>'appUserId' AS value UNION SELECT e->>'originalAppUserId'
            UNION SELECT jsonb_array_elements_text(
              CASE WHEN jsonb_typeof(e->'aliases') = 'array' THEN e->'aliases' ELSE '[]'::jsonb END)
          ) c
          LEFT JOIN public.billing_provider_identities p ON p."revenueCatAppUserId" = c.value
          LEFT JOIN public.billing_accounts a ON a.id = c.value
        ) matches
        WHERE status = 'DEAD_LETTER'
        GROUP BY 1,3,4,5, ROLLUP(category) ORDER BY 7 DESC,1,2,3,4,5`;
      return { meta, tables, activity, capacity, archive, deadLetters, sandbox };
    }, { isolationLevel: 'RepeatableRead', timeout: 20000 });
  } finally {
    await prisma.$disconnect();
  }
}

audit().then(result => console.log(JSON.stringify(result))).catch(() => {
  console.error('Auditoría de cobros interrumpida. Revisa el destino y el esquema.');
  process.exitCode = 1;
});
