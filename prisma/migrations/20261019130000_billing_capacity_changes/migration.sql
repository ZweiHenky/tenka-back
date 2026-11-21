BEGIN;
ALTER TYPE "BillingChangeOperationType" ADD VALUE IF NOT EXISTS 'GOOGLE_CAPACITY_CHANGE';
ALTER TABLE "billing_change_operations"
  ADD COLUMN "sourceBillingPeriodId" TEXT REFERENCES "billing_periods"("id") ON DELETE RESTRICT,
  ADD COLUMN "renewalDivisionIds" TEXT[] NOT NULL DEFAULT '{}';

ALTER TABLE "billing_change_operations" DROP CONSTRAINT "billing_change_operations_values_check";
ALTER TABLE "billing_change_operations" ADD CONSTRAINT "billing_change_operations_values_check" CHECK (
  "version" >= 1 AND char_length("idempotencyKey") BETWEEN 8 AND 128
  AND "idempotencyKey" = btrim("idempotencyKey") AND "requestFingerprint" ~ '^[0-9a-f]{64}$'
  AND ("abandonIdempotencyKey" IS NULL OR (char_length("abandonIdempotencyKey") BETWEEN 8 AND 128 AND "abandonIdempotencyKey" = btrim("abandonIdempotencyKey")))
  AND ("abandonRequestFingerprint" IS NULL OR "abandonRequestFingerprint" ~ '^[0-9a-f]{64}$')
  AND (("abandonIdempotencyKey" IS NULL) = ("abandonRequestFingerprint" IS NULL))
  AND "store" = 'GOOGLE' AND "type"::text IN ('GOOGLE_TWO_STEP', 'GOOGLE_CAPACITY_CHANGE')
);

DO $$ DECLARE definition TEXT; BEGIN
  SELECT pg_get_constraintdef(oid) INTO definition FROM pg_constraint
  WHERE conrelid = 'billing_change_operations'::regclass AND conname = 'billing_change_operations_state_check';
  ALTER TABLE "billing_change_operations" DROP CONSTRAINT "billing_change_operations_state_check";
  EXECUTE 'ALTER TABLE billing_change_operations ADD CONSTRAINT billing_change_operations_state_check CHECK ('
    || '("type"::text = ''GOOGLE_TWO_STEP'' AND ' || substring(definition FROM 7) || ') OR '
    || $state$("type"::text = 'GOOGLE_CAPACITY_CHANGE'
      AND "secondVerificationId" IS NULL AND "abandonIdempotencyKey" IS NULL
      AND (
        ("status" IN ('DRAFT','FIRST_PURCHASE_PENDING','FIRST_VERIFICATION_PENDING','CANCELED')
          AND "firstVerificationId" IS NULL AND "scheduledAt" IS NULL AND "completedAt" IS NULL)
        OR ("status" = 'FIRST_VERIFIED' AND "firstVerificationId" IS NOT NULL AND "scheduledAt" IS NULL AND "completedAt" IS NULL)
        OR ("status" = 'SCHEDULED' AND "firstVerificationId" IS NOT NULL AND "scheduledAt" IS NOT NULL AND "completedAt" IS NULL)
        OR ("status" = 'COMPLETED' AND "firstVerificationId" IS NOT NULL AND "completedAt" IS NOT NULL)
      ))$state$ || ')';

  SELECT pg_get_functiondef('enforce_billing_change_operation_mutation()'::regprocedure) INTO definition;
  IF position('AND NEW."status" NOT IN (''FIRST_VERIFIED'', ''SECOND_STEP_PENDING'')' IN definition) = 0 THEN
    RAISE EXCEPTION 'unexpected change operation mutation definition';
  END IF;
  definition := replace(definition, 'OR NEW."createdAt" <> OLD."createdAt"',
    'OR NEW."sourceBillingPeriodId" IS DISTINCT FROM OLD."sourceBillingPeriodId" OR NEW."renewalDivisionIds" IS DISTINCT FROM OLD."renewalDivisionIds" OR NEW."createdAt" <> OLD."createdAt"');
  definition := replace(definition,
    'AND OLD."status" = ''SECOND_STEP_PENDING''
      AND NEW."status" = ''SCHEDULED''',
    'AND (OLD."status" = ''SECOND_STEP_PENDING'' OR (NEW."type"::text = ''GOOGLE_CAPACITY_CHANGE'' AND OLD."status" = ''FIRST_VERIFIED''))
      AND NEW."status" = ''SCHEDULED''');
  definition := replace(definition, 'AND OLD."status" = ''SCHEDULED''
      AND NEW."status" = ''COMPLETED''',
    'AND (OLD."status" = ''SCHEDULED'' OR (NEW."type"::text = ''GOOGLE_CAPACITY_CHANGE'' AND OLD."status" = ''FIRST_VERIFIED''))
      AND NEW."status" = ''COMPLETED''');
  definition := replace(definition, 'AND NEW."status" NOT IN (''FIRST_VERIFIED'', ''SECOND_STEP_PENDING'')',
    'AND NOT (NEW."status" = ''FIRST_VERIFIED'' OR (NEW."type"::text = ''GOOGLE_TWO_STEP'' AND NEW."status" = ''SECOND_STEP_PENDING'') OR (NEW."type"::text = ''GOOGLE_CAPACITY_CHANGE'' AND NEW."status" IN (''SCHEDULED'', ''COMPLETED'')))');
  definition := replace(definition, 'AND NEW."status" NOT IN (''FIRST_VERIFICATION_PENDING'', ''FIRST_VERIFIED'')',
    'AND NEW."status" NOT IN (''FIRST_VERIFICATION_PENDING'', ''FIRST_VERIFIED'', ''CANCELED'')');
  EXECUTE definition;

  SELECT pg_get_functiondef('enforce_billing_change_operation_membership()'::regprocedure) INTO definition;
  IF position('OR target_interval = source_interval' IN definition) = 0 THEN
    RAISE EXCEPTION 'unexpected change operation membership definition';
  END IF;
  definition := replace(definition, 'OR target_interval = source_interval',
    'OR (NEW."type"::text = ''GOOGLE_TWO_STEP'' AND target_interval = source_interval)
    OR (NEW."type"::text = ''GOOGLE_CAPACITY_CHANGE'' AND (target_interval <> source_interval OR target_capacity = source_capacity OR NEW."intermediateVariantId" <> NEW."targetVariantId" OR NEW."sourceBillingPeriodId" IS NULL))');
  definition := replace(definition, 'OR target_capacity <= source_capacity',
    'OR (NEW."type"::text = ''GOOGLE_TWO_STEP'' AND target_capacity <= source_capacity)');
  definition := replace(definition, 'RETURN NEW;', $guard$
    IF NEW."type"::text = 'GOOGLE_CAPACITY_CHANGE' THEN
      IF NOT EXISTS (SELECT 1 FROM billing_periods WHERE id = NEW."sourceBillingPeriodId" AND "billingAccountId" = NEW."billingAccountId" AND source = 'STORE') THEN
        RAISE EXCEPTION 'capacity change must reference its account source period';
      END IF;
      IF TG_OP = 'INSERT' AND (
        cardinality(NEW."renewalDivisionIds") > target_capacity
        OR cardinality(NEW."renewalDivisionIds") <> (SELECT count(DISTINCT id) FROM unnest(NEW."renewalDivisionIds") id)
        OR EXISTS (SELECT 1 FROM unnest(NEW."renewalDivisionIds") selected("divisionId") WHERE NOT EXISTS (
          SELECT 1 FROM division_capacity_assignments a WHERE a."billingPeriodId" = NEW."sourceBillingPeriodId" AND a."divisionId" = selected."divisionId"))
        OR (target_capacity > source_capacity AND cardinality(NEW."renewalDivisionIds") <> 0)
      ) THEN RAISE EXCEPTION 'invalid capacity change renewal selection'; END IF;
    ELSIF NEW."sourceBillingPeriodId" IS NOT NULL OR cardinality(NEW."renewalDivisionIds") <> 0 THEN
      RAISE EXCEPTION 'two-step changes cannot carry capacity renewal selections';
    END IF;
    RETURN NEW;
  $guard$);
  EXECUTE definition;
END $$;
COMMIT;
