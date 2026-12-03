import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../config/database', () => ({ prisma: {} }));
vi.mock('../../config/env', () => ({ env: { APP_ENV: 'local', BILLING_AD_FREE_ENABLED: true } }));
import { env } from '../../config/env';
import { coverageFor } from './repository';

const now = new Date('2026-11-26T12:00:00Z');
type Owner = Parameters<typeof coverageFor>[0];
const owner = (): Owner => ({ id: 'user', name: 'Owner', email: 'owner@example.test', rol: 'LIGA', managementSelection: null,
  _count: { ligas: 1 }, billingAccount: { detachedAt: null, adFreeCoverage: [{ environment: 'PREVIEW', planCode: 'PLAN_1', blockedReason: null,
    activeUntil: new Date('2026-12-01T00:00:00Z'), verifiedAt: now, willRenew: false }] } });

describe('dashboard coverage uses effective plan rules', () => {
  beforeEach(() => { env.BILLING_AD_FREE_ENABLED = true; env.APP_ENV = 'local'; });

  it('keeps verified access until expiration even when renewal is disabled', () => {
    expect(coverageFor(owner(), now).paid).toBe(true);
  });

  it.each(['expired', 'blocked', 'unknown product', 'captain', 'detached', 'disabled', 'other environment', 'no account'])('does not show a paid plan for %s', condition => {
    const value = owner();
    const coverage = value.billingAccount!.adFreeCoverage[0];
    if (condition === 'expired') coverage.activeUntil = now;
    if (condition === 'blocked') coverage.blockedReason = 'PAYMENT_PENDING';
    if (condition === 'unknown product') coverage.planCode = 'PLAN_2';
    if (condition === 'captain') value.rol = 'CAPITAN';
    if (condition === 'detached') value.billingAccount!.detachedAt = now;
    if (condition === 'disabled') env.BILLING_AD_FREE_ENABLED = false;
    if (condition === 'other environment') env.APP_ENV = 'production';
    if (condition === 'no account') value.billingAccount = null;
    expect(coverageFor(value, now).paid).toBe(false);
  });
});
