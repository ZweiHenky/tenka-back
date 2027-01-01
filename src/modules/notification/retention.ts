import { prisma } from '../../config/database';
import { configureRawQuerySchema } from '../../utils/rawDatabaseSchema';
import type { BatchResult } from '../../workers/dueProcessor';

const BATCH_SIZE = 250;

// Solo trabajos terminales. Tomar y borrar las filas en la misma sentencia evita
// competir con una reactivación de etiquetas o con otra instancia de mantenimiento.
export async function pruneNotificationHistory(): Promise<BatchResult> {
  return prisma.$transaction(async (tx) => {
    await configureRawQuerySchema(tx);
    const [result] = await tx.$queryRaw<Array<{ notices: number; tags: number; tomorrow: Date }>>`
      WITH expired_notices AS (
        SELECT id FROM notification_outbox
        WHERE "lockedBy" IS NULL AND "leaseUntil" IS NULL AND "aggregationKey" IS NULL AND (
          (status = 'SENT' AND "updatedAt" <= (NOW() AT TIME ZONE 'UTC') - INTERVAL '30 days') OR
          (status = 'CANCELLED' AND "updatedAt" <= (NOW() AT TIME ZONE 'UTC') - INTERVAL '15 days') OR
          (status = 'DEAD' AND "updatedAt" <= (NOW() AT TIME ZONE 'UTC') - INTERVAL '90 days')
        )
        ORDER BY "updatedAt", id LIMIT ${BATCH_SIZE} FOR UPDATE SKIP LOCKED
      ), expired_tags AS (
        SELECT id FROM onesignal_tag_cleanup_jobs
        WHERE "lockedBy" IS NULL AND "leaseUntil" IS NULL AND (
          (status = 'SYNCED' AND "updatedAt" <= (NOW() AT TIME ZONE 'UTC') - INTERVAL '30 days') OR
          (status = 'DEAD' AND "updatedAt" <= (NOW() AT TIME ZONE 'UTC') - INTERVAL '90 days')
        )
        ORDER BY "updatedAt", id LIMIT ${BATCH_SIZE} FOR UPDATE SKIP LOCKED
      ), notices AS (
        DELETE FROM notification_outbox n USING expired_notices e WHERE n.id = e.id RETURNING 1
      ), tags AS (
        DELETE FROM onesignal_tag_cleanup_jobs t USING expired_tags e WHERE t.id = e.id RETURNING 1
      )
      SELECT (SELECT count(*)::int FROM notices) AS notices,
             (SELECT count(*)::int FROM tags) AS tags,
             (date_trunc('day', NOW() AT TIME ZONE 'UTC') + INTERVAL '1 day') AT TIME ZONE 'UTC' AS tomorrow
    `;
    return {
      processedCount: result.notices + result.tags,
      nextDueAt: result.notices === BATCH_SIZE || result.tags === BATCH_SIZE ? new Date() : result.tomorrow,
    };
  });
}
