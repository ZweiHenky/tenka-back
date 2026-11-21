BEGIN;

ALTER TABLE "billing_product_catalog"
  DROP CONSTRAINT "billing_product_catalog_offering_id_check",
  ADD CONSTRAINT "billing_product_catalog_offering_id_check" CHECK (
    "revenueCatOfferingId" = 'capacity_' || "capacity"::TEXT
    OR (
      "revenueCatOfferingId" = 'capacity_3_preview_v2'
      AND "store" = 'GOOGLE' AND "capacity" = 3
      AND "billingInterval" = 'QUARTERLY' AND "intervalMonths" = 3
      AND "logicalProductId" = 'tenka_capacity_3'
      AND "storeProductId" = 'tenka_capacity_3_quarterly'
      AND "basePlanId" IS NOT DISTINCT FROM 'quarterly'
      AND "revenueCatPackageId" = '$rc_three_month'
      AND "revenueCatProductIdentifier" = 'tenka_capacity_3_quarterly:quarterly'
    )
  );

CREATE FUNCTION enforce_single_quarterly_preview_offering()
RETURNS trigger AS $$
DECLARE release_environment "BillingEnvironment"; release_version TEXT;
BEGIN
  IF NEW."revenueCatOfferingId" = 'capacity_3_preview_v2' THEN
    SELECT "environment", "version" INTO release_environment, release_version
      FROM "billing_catalog_releases" WHERE "id" = NEW."catalogReleaseId";
    IF release_environment IS DISTINCT FROM 'PREVIEW'
      OR release_version IS DISTINCT FROM '2026-10-mx-google-3-quarterly-preview-v2' THEN
      RAISE EXCEPTION 'quarterly pilot offering requires its pinned PREVIEW catalog release';
    END IF;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql SET search_path FROM CURRENT;

CREATE TRIGGER "billing_product_catalog_quarterly_pilot_scope"
BEFORE INSERT OR UPDATE ON "billing_product_catalog"
FOR EACH ROW EXECUTE FUNCTION enforce_single_quarterly_preview_offering();

CREATE FUNCTION enforce_single_quarterly_preview_release()
RETURNS trigger AS $$
BEGIN
  IF NEW."version" = '2026-10-mx-google-3-quarterly-preview-v2' AND NEW."environment" <> 'PREVIEW' THEN
    RAISE EXCEPTION 'quarterly pilot catalog is PREVIEW-only';
  END IF;
  IF TG_OP = 'UPDATE' AND OLD."version" = '2026-10-mx-google-3-quarterly-preview-v2'
    AND (NEW."version" <> OLD."version" OR NEW."environment" <> OLD."environment") THEN
    RAISE EXCEPTION 'quarterly pilot catalog scope is immutable';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql SET search_path FROM CURRENT;

CREATE TRIGGER "billing_catalog_releases_quarterly_pilot_scope"
BEFORE INSERT OR UPDATE ON "billing_catalog_releases"
FOR EACH ROW EXECUTE FUNCTION enforce_single_quarterly_preview_release();

COMMIT;
