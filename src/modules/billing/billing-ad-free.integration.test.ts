import { afterEach, describe, expect, test } from 'vitest';
import { prisma } from '../../config/database';
import { env } from '../../config/env';
import { ensureBillingAccount } from './service';
import { getAdFreeCoverageForOwner, persistAdFreeSnapshot } from './adFreeService';
import { adFreeSnapshot } from '../../test/fixtures/adFree';
import { truncateIntegrationBillingData } from '../../test/integration/cleanup';

const userId = 'it-ad-free-owner';
const previousFlag = env.BILLING_AD_FREE_ENABLED;
afterEach(async () => {
  env.BILLING_AD_FREE_ENABLED = previousFlag;
  await prisma.$transaction((tx) => truncateIntegrationBillingData(tx));
  await prisma.user.deleteMany({ where: { id: userId } });
});

describe('ad-free persisted coverage', () => {
  test('verifies a durable attempt, preserves cancellation until expiry and removes coverage on canonical expiry', async () => {
    env.BILLING_AD_FREE_ENABLED = true;
    await prisma.user.create({ data: { id: userId, email: `${userId}@example.test`, rol: 'LIGA' } });
    const account = await prisma.$transaction((tx) => ensureBillingAccount(tx, userId));
    const [{ now }] = await prisma.$queryRaw<Array<{ now: Date }>>`SELECT NOW() AS now`;
    const attempt = await prisma.billingAdFreeAttempt.create({ data: {
      id: 'it-ad-free-attempt', billingAccountId: account.id, environment: 'PREVIEW', store: 'GOOGLE', kind: 'PURCHASE',
      idempotencyKey: 'it-ad-free-key', sdkOutcome: 'AMBIGUOUS', status: 'VERIFYING',
    } });
    const snapshot = adFreeSnapshot(account.id, 'GOOGLE', now);
    snapshot.subscriptions[0].autoRenewalStatus = 'will_not_renew';
    await persistAdFreeSnapshot(account.id, snapshot);
    // An active subscription without a selected/created league does not grant
    // anonymous coverage to arbitrary resources.
    await expect(getAdFreeCoverageForOwner(userId)).resolves.toEqual({ adsSuppressed: false, validUntil: null });
    await expect(prisma.billingAdFreeCoverage.findUniqueOrThrow({ where: { billingAccountId_environment: { billingAccountId: account.id, environment: 'PREVIEW' } } }))
      .resolves.toMatchObject({ planCode: 'PLAN_1', activeUntil: new Date(now.getTime() + 60_000), willRenew: false });
    await expect(prisma.billingAdFreeAttempt.findUniqueOrThrow({ where: { id: attempt.id } }))
      .resolves.toMatchObject({ status: 'VERIFIED', terminalAt: expect.any(Date) });
    await expect(getAdFreeCoverageForOwner('another-owner')).resolves.toEqual({ adsSuppressed: false, validUntil: null });

    const expired = structuredClone(snapshot);
    expired.observedAt = new Date(now.getTime() + 1).toISOString();
    Object.assign(expired.subscriptions[0], { status: 'expired', givesAccess: false });
    await persistAdFreeSnapshot(account.id, expired);
    await expect(getAdFreeCoverageForOwner(userId)).resolves.toEqual({ adsSuppressed: false, validUntil: null });
    expect(await prisma.billingPeriod.count({ where: { billingAccountId: account.id } })).toBe(0);
    expect(await prisma.freeManagementGrant.count({ where: { userId } })).toBe(0);
  }, 45_000);
});
