BEGIN;
ALTER TYPE "BillingAuditAction" ADD VALUE 'BILLING_CHANGE_OPERATION_COMPLETED';
ALTER TABLE "billing_change_operations"
  ADD COLUMN "nextReconciliationAt" TIMESTAMPTZ(3),
  ADD COLUMN "reconciliationLeaseUntil" TIMESTAMPTZ(3),
  ADD COLUMN "reconciliationLockedBy" TEXT,
  ADD COLUMN "reconciliationAttempts" INTEGER NOT NULL DEFAULT 0;

CREATE FUNCTION manage_billing_change_followup_fields()
RETURNS trigger AS $$
BEGIN
  IF NEW."status" = 'SCHEDULED' AND NEW."nextReconciliationAt" IS NULL THEN
    NEW."nextReconciliationAt" := GREATEST(NOW(), NEW."scheduledAt" + INTERVAL '30 seconds');
  ELSIF NEW."status" <> 'SCHEDULED' THEN
    NEW."nextReconciliationAt" := NULL;
    NEW."reconciliationLeaseUntil" := NULL;
    NEW."reconciliationLockedBy" := NULL;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER "billing_change_operations_followup_fields"
BEFORE INSERT OR UPDATE ON "billing_change_operations"
FOR EACH ROW EXECUTE FUNCTION manage_billing_change_followup_fields();

UPDATE "billing_change_operations"
SET "nextReconciliationAt" = GREATEST(NOW(), "scheduledAt" + INTERVAL '30 seconds'), "version" = "version" + 1
WHERE "status" = 'SCHEDULED';

ALTER TABLE "billing_change_operations" ADD CONSTRAINT "billing_change_operations_followup_check" CHECK (
  "reconciliationAttempts" >= 0
  AND (("reconciliationLeaseUntil" IS NULL) = ("reconciliationLockedBy" IS NULL))
  AND (("status" = 'SCHEDULED' AND "nextReconciliationAt" IS NOT NULL)
    OR ("status" <> 'SCHEDULED' AND "nextReconciliationAt" IS NULL AND "reconciliationLeaseUntil" IS NULL AND "reconciliationLockedBy" IS NULL))
);
CREATE INDEX "billing_change_operations_followup_idx"
  ON "billing_change_operations"("status", "nextReconciliationAt", "reconciliationLeaseUntil");
COMMIT;
