BEGIN;

-- RevenueCat may expose slightly different purchase and effective expiration
-- timestamps for the same Google replacement (22ms observed in staging).
-- Preserve every ownership/product/attempt check and bound continuity to one second.
DO $$
DECLARE definition TEXT;
BEGIN
  SELECT pg_get_functiondef('billing_change_verification_chain_matches(text,text,text,text)'::regprocedure) INTO definition;
  IF position('t."purchasedAt" = old_sub."providerAccessEndsAt"' IN definition) = 0 THEN
    RAISE EXCEPTION 'unexpected billing replacement verification definition';
  END IF;
  definition := replace(definition,
    't."purchasedAt" = old_sub."providerAccessEndsAt"',
    't."purchasedAt" BETWEEN old_sub."providerAccessEndsAt" - INTERVAL ''1 second'' AND old_sub."providerAccessEndsAt" + INTERVAL ''1 second''');
  EXECUTE definition;
END $$;

COMMIT;
