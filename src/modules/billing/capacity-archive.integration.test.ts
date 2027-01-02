import { expect, test } from 'vitest';
import { prisma } from '../../config/database';
import { configureRawQuerySchema } from '../../utils/rawDatabaseSchema';

test('capacity tables are retired and free grants reject historical conversions', async () => {
  const [result] = await prisma.$transaction(async tx => {
    await configureRawQuerySchema(tx);
    return tx.$queryRaw<{ guarded: boolean; retired: number; isolated: boolean }[]>`
      SELECT EXISTS (
        SELECT FROM pg_constraint WHERE conrelid = 'free_management_grants'::regclass
          AND conname = 'free_management_grants_no_paid_conversion' AND convalidated
      ) AS guarded, count(*)::int AS retired, current_schema() = 'tenka_integration' AS isolated
      FROM pg_class WHERE relnamespace = current_schema()::regnamespace AND relname IN (
        'billing_checkout_attempts', 'billing_verifications', 'billing_change_operations',
        'billing_purchase_selections', 'billing_purchase_selection_items',
        'billing_capacity_grants', 'division_capacity_assignments', 'billing_capacity_archive',
        'billing_period_sources', 'billing_local_graces', 'billing_periods'
      )`;
  });
  expect(result).toEqual({ guarded: true, retired: 0, isolated: true });
});
