BEGIN;

ALTER TYPE "FreeManagementGrantEndReason" ADD VALUE IF NOT EXISTS 'MIGRATION_SELECTION_REPLACED';

CREATE OR REPLACE FUNCTION prevent_billing_migration_access_mutation()
RETURNS trigger AS $$
BEGIN
  IF NEW."id" IS DISTINCT FROM OLD."id"
    OR NEW."billingAccountId" IS DISTINCT FROM OLD."billingAccountId"
    OR NEW."preparedAt" IS DISTINCT FROM OLD."preparedAt"
    OR NEW."preparedDivisionCount" IS DISTINCT FROM OLD."preparedDivisionCount"
    OR NEW."createdAt" IS DISTINCT FROM OLD."createdAt" THEN
    RAISE EXCEPTION 'billing migration preparation identity is immutable';
  END IF;
  IF OLD."startedAt" IS NOT NULL AND NEW."startedAt" IS DISTINCT FROM OLD."startedAt" THEN
    RAISE EXCEPTION 'billing migration start is immutable';
  END IF;
  IF OLD."activatedAt" IS NOT NULL AND NEW."activatedAt" IS DISTINCT FROM OLD."activatedAt" THEN
    RAISE EXCEPTION 'billing migration activation is immutable';
  END IF;
  -- Choices may change only within an open lifecycle, never while closing it.
  -- The service validates the effective deadline, including operational pauses,
  -- under the same account lock used by expiry. The composite FK still requires
  -- every chosen division to belong to the immutable captured inventory.
  IF NEW."selectedFreeDivisionIdSnapshot" IS DISTINCT FROM OLD."selectedFreeDivisionIdSnapshot"
    AND (OLD."status" NOT IN ('SELECTION_REQUIRED', 'SELECTED', 'PURCHASED')
      OR NEW."status" NOT IN ('SELECTED', 'PURCHASED')
      OR OLD."appliedAt" IS NOT NULL OR NEW."appliedAt" IS NOT NULL
      OR NEW."selectedFreeDivisionIdSnapshot" IS NULL) THEN
    RAISE EXCEPTION 'billing migration free selection is closed';
  END IF;
  IF OLD."appliedAt" IS NOT NULL AND NEW."appliedAt" IS DISTINCT FROM OLD."appliedAt" THEN
    RAISE EXCEPTION 'billing migration application is immutable';
  END IF;
  IF OLD."deadline" IS NOT NULL AND (NEW."deadline" IS NULL OR NEW."deadline" < OLD."deadline") THEN
    RAISE EXCEPTION 'billing migration deadline cannot decrease';
  END IF;
  IF NOT (
    NEW."status" = OLD."status"
    OR (OLD."status" = 'PREPARED' AND NEW."status" = 'SELECTION_REQUIRED')
    OR (OLD."status" = 'SELECTION_REQUIRED' AND NEW."status" IN ('SELECTED', 'PURCHASED', 'APPLIED', 'REPLACED'))
    OR (OLD."status" = 'SELECTED' AND NEW."status" IN ('PURCHASED', 'APPLIED', 'REPLACED'))
    OR (OLD."status" = 'PURCHASED' AND NEW."status" IN ('APPLIED', 'REPLACED'))
  ) THEN
    RAISE EXCEPTION 'invalid billing migration status transition';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

COMMIT;
