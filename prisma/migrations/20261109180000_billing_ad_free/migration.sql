CREATE TABLE "billing_ad_free_coverage" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "billingAccountId" TEXT NOT NULL REFERENCES "billing_accounts"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "environment" "BillingEnvironment" NOT NULL,
  "store" "BillingStore",
  "providerSubscriptionId" TEXT,
  "activeUntil" TIMESTAMPTZ(3),
  "willRenew" BOOLEAN,
  "blockedReason" TEXT,
  "verifiedAt" TIMESTAMPTZ(3) NOT NULL,
  UNIQUE ("billingAccountId", "environment"),
  UNIQUE ("environment", "store", "providerSubscriptionId")
);
CREATE TABLE "billing_ad_free_attempts" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "billingAccountId" TEXT NOT NULL REFERENCES "billing_accounts"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "environment" "BillingEnvironment" NOT NULL,
  "store" "BillingStore" NOT NULL,
  "kind" TEXT NOT NULL CHECK ("kind" IN ('PURCHASE', 'RESTORE')),
  "idempotencyKey" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'PREPARED' CHECK ("status" IN ('PREPARED', 'VERIFYING', 'VERIFIED', 'CANCELED', 'NOT_FOUND')),
  "sdkOutcome" TEXT CHECK ("sdkOutcome" IN ('SUCCESS', 'CANCELED', 'PENDING', 'AMBIGUOUS', 'NOT_OPENED')),
  "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "terminalAt" TIMESTAMPTZ(3),
  UNIQUE ("billingAccountId", "idempotencyKey")
);
CREATE INDEX "billing_ad_free_attempts_billingAccountId_terminalAt_idx" ON "billing_ad_free_attempts" ("billingAccountId", "terminalAt");
CREATE UNIQUE INDEX "billing_ad_free_attempts_one_active" ON "billing_ad_free_attempts" ("billingAccountId") WHERE "terminalAt" IS NULL;
