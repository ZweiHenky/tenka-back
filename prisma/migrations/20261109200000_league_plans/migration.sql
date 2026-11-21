ALTER TABLE "billing_ad_free_coverage" ADD COLUMN "planCode" TEXT;
ALTER TABLE "billing_ad_free_coverage" ADD CONSTRAINT "billing_ad_free_plan_code" CHECK ("planCode" IS NULL OR "planCode" = 'PLAN_1');
CREATE TABLE "billing_management_selections" (
  "userId" TEXT NOT NULL PRIMARY KEY REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  "leagueId" TEXT,
  "freeDivisionIds" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  "version" INTEGER NOT NULL DEFAULT 1 CHECK ("version" > 0),
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "billing_management_free_divisions_max" CHECK (cardinality("freeDivisionIds") <= 3)
);
-- No backfill chooses resources arbitrarily. Legacy owners with excess select
-- their league/divisions explicitly; provider evidence never selects resources.
