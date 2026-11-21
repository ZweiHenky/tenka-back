BEGIN;

-- The operation retains its immutable original chain. Each verification binds
-- the observed chain, with a fresh exact transaction proving replacement continuity.
CREATE FUNCTION billing_change_verification_chain_matches(
  operation_id TEXT, verification_id TEXT, source_chain_id TEXT, variant_id TEXT
) RETURNS BOOLEAN AS $$
  SELECT EXISTS (
    SELECT 1
    FROM "billing_verifications" v
    JOIN "billing_checkout_attempts" a ON a."id" = v."checkoutAttemptId"
    JOIN "billing_change_operations" o ON o."id" = operation_id
    JOIN "billing_provider_subscription_chains" c ON c."id" = v."providerSubscriptionChainId"
    JOIN "billing_product_catalog" p ON p."id" = variant_id
    WHERE v."id" = verification_id AND a."changeOperationId" = o."id"
      AND c."billingAccountId" = o."billingAccountId" AND c."store" = 'GOOGLE'
      AND (
        c."id" = source_chain_id
        OR EXISTS (
          SELECT 1
          FROM "billing_provider_subscriptions" old_sub
          JOIN "billing_provider_subscriptions" new_sub
            ON new_sub."providerSubscriptionChainId" = c."id"
          JOIN "billing_transactions" t ON t."providerSubscriptionId" = new_sub."id"
          WHERE old_sub."providerSubscriptionChainId" = source_chain_id
            AND old_sub."store" = 'GOOGLE' AND new_sub."store" = 'GOOGLE'
            AND old_sub."storeEnvironment" = new_sub."storeEnvironment"
            AND old_sub."ownershipType" = 'PURCHASED' AND new_sub."ownershipType" = 'PURCHASED'
            AND old_sub."providerStatus" = 'EXPIRED' AND NOT old_sub."entitlementActive"
            AND old_sub."canonicalEvidenceReference" IS NOT NULL
            AND new_sub."canonicalEvidenceReference" IS NOT NULL
            AND t."billingAccountId" = o."billingAccountId"
            AND t."store" = 'GOOGLE' AND t."storeEnvironment" = new_sub."storeEnvironment"
            AND t."purchasedAt" >= a."startedAt"
            AND t."purchasedAt" = old_sub."providerAccessEndsAt"
            AND t."logicalProductId" = p."logicalProductId"
            AND t."storeProductId" = p."storeProductId"
            AND t."basePlanId" IS NOT DISTINCT FROM p."basePlanId"
            AND t."billingInterval" = p."billingInterval" AND t."capacity" = p."capacity"
        )
      )
  );
$$ LANGUAGE SQL STABLE SET search_path FROM CURRENT;

-- Preserve all existing membership checks and replace only chain equality with
-- the above stricter same-chain-or-proven-replacement predicate.
DO $$
DECLARE definition TEXT;
BEGIN
  SELECT pg_get_functiondef('enforce_billing_change_operation_membership()'::regprocedure) INTO definition;
  IF position('OR verification_chain IS DISTINCT FROM NEW."providerSubscriptionChainId"' IN definition) = 0
    OR position('OR second_verification_chain IS DISTINCT FROM NEW."providerSubscriptionChainId"' IN definition) = 0 THEN
    RAISE EXCEPTION 'unexpected billing change membership definition';
  END IF;
  definition := replace(definition,
    'OR verification_chain IS DISTINCT FROM NEW."providerSubscriptionChainId"',
    'OR NOT billing_change_verification_chain_matches(NEW."id", NEW."firstVerificationId", NEW."providerSubscriptionChainId", NEW."intermediateVariantId")');
  definition := replace(definition,
    'OR second_verification_chain IS DISTINCT FROM NEW."providerSubscriptionChainId"',
    'OR NOT billing_change_verification_chain_matches(NEW."id", NEW."secondVerificationId", COALESCE((SELECT "providerSubscriptionChainId" FROM "billing_verifications" WHERE "id" = NEW."firstVerificationId"), NEW."providerSubscriptionChainId"), NEW."targetVariantId")');
  EXECUTE definition;
END $$;

COMMIT;
