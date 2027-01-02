BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';
SET LOCAL TIME ZONE 'UTC';

LOCK TABLE billing_checkout_attempts, billing_verifications, billing_change_operations,
  billing_purchase_selections, billing_purchase_selection_items, billing_capacity_grants,
  division_capacity_assignments, free_management_grants IN ACCESS EXCLUSIVE MODE;
LOCK TABLE billing_periods, billing_local_graces, billing_provider_subscriptions,
  billing_provider_periods, billing_transactions IN SHARE MODE;

DO $$
BEGIN
  IF EXISTS (SELECT FROM billing_checkout_attempts
             WHERE status NOT IN ('VERIFIED','CANCELED','REJECTED','ABANDONED') OR "terminalAt" IS NULL)
    OR EXISTS (SELECT FROM billing_verifications WHERE status NOT IN ('VERIFIED','REJECTED'))
    OR EXISTS (SELECT FROM billing_change_operations
               WHERE status NOT IN ('COMPLETED','CANCELED','ABANDONED') OR "nextReconciliationAt" IS NOT NULL)
    OR EXISTS (SELECT FROM billing_purchase_selections WHERE status NOT IN ('APPLIED','SUPERSEDED'))
    OR EXISTS (SELECT FROM billing_periods WHERE LEAST("effectiveEnd","endedEarlyAt") > now())
    OR EXISTS (SELECT FROM billing_local_graces WHERE status = 'ACTIVE')
    OR EXISTS (SELECT FROM billing_provider_subscriptions
               WHERE "storeEnvironment" <> 'SANDBOX' OR "providerStatus" NOT IN ('EXPIRED','REVOKED'))
    OR EXISTS (SELECT FROM billing_provider_periods WHERE "storeEnvironment" <> 'SANDBOX')
    OR EXISTS (SELECT FROM billing_transactions WHERE "storeEnvironment" <> 'SANDBOX') THEN
    RAISE EXCEPTION 'Hay operaciones sin resolver, acceso vigente o evidencia ajena a Sandbox';
  END IF;
END $$;

-- Datos privados. No exponer al cliente Prisma ni a las rutas administrativas.
CREATE TABLE billing_capacity_archive (
  "sourceTable" text NOT NULL,
  "sourceId" text NOT NULL,
  "assignmentId" text UNIQUE,
  payload jsonb NOT NULL,
  "archivedAt" timestamptz(3) NOT NULL DEFAULT now(),
  PRIMARY KEY ("sourceTable", "sourceId"),
  CHECK (payload->>'id' IS NOT DISTINCT FROM "sourceId"),
  CHECK ("assignmentId" IS NOT DISTINCT FROM
    CASE WHEN "sourceTable" = 'division_capacity_assignments' THEN "sourceId" END)
);
REVOKE ALL ON billing_capacity_archive FROM PUBLIC;

DO $$
DECLARE
  source_name text;
  mismatch boolean;
BEGIN
  FOREACH source_name IN ARRAY ARRAY[
    'billing_checkout_attempts', 'billing_verifications', 'billing_change_operations',
    'billing_purchase_selections', 'billing_purchase_selection_items',
    'billing_capacity_grants', 'division_capacity_assignments'
  ] LOOP
    EXECUTE format('INSERT INTO billing_capacity_archive ("sourceTable","sourceId","assignmentId",payload)
      SELECT $1, s.id, CASE WHEN $1 = ''division_capacity_assignments'' THEN s.id END, to_jsonb(s)
      FROM %I s', source_name) USING source_name;
    EXECUTE format('SELECT EXISTS (
      SELECT FROM %I s FULL JOIN (SELECT * FROM billing_capacity_archive WHERE "sourceTable" = $1) a
        ON a."sourceId" = s.id
      WHERE s.id IS NULL OR a."sourceId" IS NULL OR a.payload IS DISTINCT FROM to_jsonb(s)
    )', source_name) INTO mismatch USING source_name;
    IF mismatch THEN RAISE EXCEPTION 'Archivo de capacidad incompleto: %', source_name; END IF;
  END LOOP;
END $$;

CREATE FUNCTION reject_capacity_archive_write() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'El archivo de capacidad es de solo lectura';
END $$;
CREATE TRIGGER billing_capacity_archive_immutable
  BEFORE INSERT OR UPDATE OR DELETE OR TRUNCATE ON billing_capacity_archive
  FOR EACH STATEMENT EXECUTE FUNCTION reject_capacity_archive_write();

ALTER TABLE free_management_grants DROP CONSTRAINT free_grants_converted_assignment_fkey;
ALTER TABLE free_management_grants ADD CONSTRAINT free_grants_converted_assignment_fkey
  FOREIGN KEY ("convertedToAssignmentId") REFERENCES billing_capacity_archive("assignmentId")
  ON UPDATE RESTRICT ON DELETE RESTRICT;

-- Conservar las conversiones previas sin admitir conversiones nuevas ni reasignaciones.
CREATE OR REPLACE FUNCTION enforce_free_paid_conversion() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND OLD."convertedToAssignmentId" IS NOT NULL THEN
    IF ROW(OLD."convertedToAssignmentId",OLD."convertedToBillingPeriodId",OLD."billingAccountId",
           OLD."divisionIdSnapshot",OLD."divisionNameSnapshot",OLD."leagueIdSnapshot",OLD."leagueNameSnapshot",OLD."endReason")
       IS DISTINCT FROM
       ROW(NEW."convertedToAssignmentId",NEW."convertedToBillingPeriodId",NEW."billingAccountId",
           NEW."divisionIdSnapshot",NEW."divisionNameSnapshot",NEW."leagueIdSnapshot",NEW."leagueNameSnapshot",NEW."endReason") THEN
      RAISE EXCEPTION 'La conversión histórica es inmutable';
    END IF;
  ELSIF NEW."convertedToAssignmentId" IS NOT NULL OR NEW."endReason" = 'PAID_CONVERSION' THEN
    RAISE EXCEPTION 'Las conversiones por capacidad están retiradas';
  END IF;
  RETURN NEW;
END $$;

DROP TABLE billing_checkout_attempts, billing_verifications, billing_change_operations,
  billing_purchase_selections, billing_purchase_selection_items, billing_capacity_grants,
  division_capacity_assignments;
DROP FUNCTION enforce_billing_capacity_grant_integrity(), enforce_division_capacity_assignment(),
  enforce_billing_purchase_selection_mutation(), enforce_billing_purchase_selection_item_mutation(),
  prevent_billing_purchase_selection_truncate(), enforce_billing_checkout_attempt_mutation(),
  enforce_billing_verification_mutation(), enforce_billing_checkout_membership(),
  enforce_billing_verification_membership(), prevent_billing_checkout_truncate(),
  enforce_billing_change_operation_mutation(), enforce_billing_change_operation_membership(),
  prevent_billing_change_operation_truncate(), billing_change_verification_chain_matches(text,text,text,text),
  manage_billing_change_followup_fields();
DROP TYPE "BillingChangeOperationType", "BillingChangeOperationStatus", "BillingCheckoutAttemptPurpose",
  "BillingPurchaseSelectionStatus", "BillingCheckoutAttemptStatus", "BillingVerificationStatus",
  "DivisionCapacityAssignmentSource";
COMMIT;
