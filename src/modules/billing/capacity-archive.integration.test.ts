import { expect, test } from 'vitest';
import { prisma } from '../../config/database';
import { configureRawQuerySchema } from '../../utils/rawDatabaseSchema';

test('the retired capacity archive has no Prisma delegate and refuses even empty writes', async () => {
  expect(prisma).not.toHaveProperty('billingCapacityArchive');
  await expect(prisma.$transaction(async tx => {
    await configureRawQuerySchema(tx);
    const [schema] = await tx.$queryRaw<{ name: string }[]>`SELECT current_schema() AS name`;
    expect(schema.name).toBe('tenka_integration');
    await tx.$executeRaw`INSERT INTO billing_capacity_archive SELECT * FROM billing_capacity_archive WHERE false`;
  })).rejects.toThrow('El archivo de capacidad es de solo lectura');
});

test('historical conversions reference the archive and no capacity tables remain', async () => {
  const [result] = await prisma.$transaction(async tx => {
    await configureRawQuerySchema(tx);
    return tx.$queryRaw<{ linked: boolean; retired: number }[]>`
      SELECT EXISTS (
        SELECT FROM pg_constraint WHERE conrelid = 'free_management_grants'::regclass
          AND confrelid = 'billing_capacity_archive'::regclass
          AND conname = 'free_grants_converted_assignment_fkey' AND convalidated
      ) AS linked, count(*)::int AS retired
      FROM pg_class WHERE relnamespace = current_schema()::regnamespace AND relname IN (
        'billing_checkout_attempts', 'billing_verifications', 'billing_change_operations',
        'billing_purchase_selections', 'billing_purchase_selection_items',
        'billing_capacity_grants', 'division_capacity_assignments'
      )`;
  });
  expect(result).toEqual({ linked: true, retired: 0 });
});
