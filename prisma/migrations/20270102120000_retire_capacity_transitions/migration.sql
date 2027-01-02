BEGIN;
SET LOCAL lock_timeout = '5s';
LOCK TABLE billing_migration_accesses, billing_migration_divisions,
  billing_operational_pauses, billing_migration_pause_applications,
  free_management_grants IN ACCESS EXCLUSIVE MODE;

DO $$
BEGIN
  IF EXISTS (SELECT FROM billing_migration_accesses)
    OR EXISTS (SELECT FROM billing_migration_divisions)
    OR EXISTS (SELECT FROM billing_operational_pauses)
    OR EXISTS (SELECT FROM billing_migration_pause_applications)
    OR EXISTS (SELECT FROM free_management_grants
               WHERE "sourceBillingMigrationAccessId" IS NOT NULL
                  OR source IN ('MIGRATION_SELECTION', 'MIGRATION_FALLBACK')) THEN
    RAISE EXCEPTION 'Hay transiciones, pausas o concesiones por capacidad. Revisar antes de continuar.';
  END IF;
END $$;

ALTER TABLE free_management_grants DROP COLUMN "sourceBillingMigrationAccessId";
DROP TABLE billing_migration_pause_applications, billing_operational_pauses,
  billing_migration_accesses, billing_migration_divisions;
DROP FUNCTION enforce_billing_migration_division_snapshot();
DROP FUNCTION prevent_billing_migration_access_mutation();
DROP FUNCTION prevent_billing_migration_division_mutation();
DROP FUNCTION prevent_billing_migration_truncate();
DROP FUNCTION verify_billing_migration_snapshot_count();
DROP FUNCTION prevent_billing_operational_pause_mutation();
DROP FUNCTION prevent_billing_migration_pause_application_mutation();
DROP TYPE "BillingMigrationAccessStatus";
COMMIT;
