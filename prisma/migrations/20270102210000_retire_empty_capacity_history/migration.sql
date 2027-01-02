BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '20s';
LOCK TABLE free_management_grants, billing_capacity_archive, billing_local_graces,
  billing_period_sources, billing_periods IN ACCESS EXCLUSIVE MODE;

DO $$
BEGIN
  IF EXISTS (SELECT FROM billing_capacity_archive)
    OR EXISTS (SELECT FROM billing_period_sources)
    OR EXISTS (SELECT FROM billing_local_graces)
    OR EXISTS (SELECT FROM billing_periods)
    OR EXISTS (SELECT FROM free_management_grants WHERE "endReason" = 'PAID_CONVERSION'
      OR "sourceLocalGraceId" IS NOT NULL OR "convertedToAssignmentId" IS NOT NULL
      OR "convertedToBillingPeriodId" IS NOT NULL) THEN
    RAISE EXCEPTION 'Hay historial de capacidad o concesiones vinculadas; se cancela el retiro';
  END IF;
END $$;

DROP TRIGGER free_management_grants_paid_conversion_integrity ON free_management_grants;
DROP TRIGGER free_management_grants_local_grace_integrity ON free_management_grants;
ALTER TABLE free_management_grants
  DROP COLUMN "convertedToAssignmentId",
  DROP COLUMN "convertedToBillingPeriodId",
  DROP COLUMN "sourceLocalGraceId",
  ADD CONSTRAINT free_management_grants_no_paid_conversion CHECK ("endReason" <> 'PAID_CONVERSION');

DROP TABLE billing_capacity_archive, billing_period_sources, billing_local_graces, billing_periods;
DROP FUNCTION reject_capacity_archive_write(), enforce_free_paid_conversion(),
  enforce_free_management_grant_local_grace(), prevent_billing_local_grace_truncate(),
  enforce_billing_local_grace_membership(), enforce_billing_local_grace_mutation(),
  enforce_billing_period_integrity(), reject_invalid_billing_period_update(),
  enforce_billing_period_source_integrity(), enforce_billing_period_primary_source(),
  reject_billing_effective_row_update();
DROP TYPE "BillingPeriodOrigin", "BillingPeriodEndReason", "BillingLocalGraceStatus", "BillingLocalGraceReason";
COMMIT;
