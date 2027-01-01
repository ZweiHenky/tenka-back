BEGIN;
SET LOCAL lock_timeout = '5s';
LOCK TABLE billing_migration_accesses, billing_migration_activation_reviews,
  billing_migration_activation_review_items IN ACCESS EXCLUSIVE MODE;

DO $$
BEGIN
  IF EXISTS (SELECT FROM billing_migration_accesses)
    OR EXISTS (SELECT FROM billing_migration_activation_reviews)
    OR EXISTS (SELECT FROM billing_migration_activation_review_items) THEN
    RAISE EXCEPTION 'Se requiere revisión manual: hay transiciones o revisiones de capacidad';
  END IF;
END $$;

DROP TRIGGER billing_migration_accesses_activation_provenance_immutable ON billing_migration_accesses;
ALTER TABLE billing_migration_accesses DROP COLUMN "activationReviewItemId";
DROP TABLE billing_migration_activation_review_items;
DROP TABLE billing_migration_activation_reviews;
DROP FUNCTION prevent_billing_migration_activation_provenance_mutation();
DROP FUNCTION enforce_billing_migration_activation_review_item_count();
DROP FUNCTION prevent_billing_migration_activation_review_item_mutation();
DROP FUNCTION prevent_billing_migration_activation_review_mutation();
DROP TYPE "BillingMigrationActivationItemStatus";
DROP TYPE "BillingMigrationActivationReviewStatus";
COMMIT;
