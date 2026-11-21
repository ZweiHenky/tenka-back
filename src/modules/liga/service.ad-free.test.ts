import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { env } from '../../config/env';
import { existingLiga, foreignUser, getServiceMocks, loadLigaService, owner, resetServiceMocks } from './service.test-harness';
const original = env.BILLING_AD_FREE_ENABLED;
afterEach(() => { env.BILLING_AD_FREE_ENABLED = original; });
beforeEach(() => { resetServiceMocks(); env.BILLING_AD_FREE_ENABLED = true; });

describe('public league ad coverage', () => {
  it.each([undefined, owner, foreignUser])('uses the league owner for every visitor, including anonymous', async (visitor) => {
    const mocks = getServiceMocks();
    mocks.findVisibleById.mockResolvedValue(existingLiga);
    mocks.adFreeCoverage.mockResolvedValue({ adsSuppressed: true, validUntil: new Date('2026-12-01T00:00:00Z') });
    const service = await loadLigaService();
    const result = await service.getById(existingLiga.id, visitor);
    expect(mocks.adFreeCoverage).toHaveBeenCalledWith(existingLiga.userId, existingLiga.id);
    expect(result.adCoverage).toEqual({ adsSuppressed: true, validUntil: new Date('2026-12-01T00:00:00Z') });
    expect(result.adCoverage).not.toHaveProperty('billingAccountId');
  });

  it('checks public league visibility before resolving coverage', async () => {
    const mocks = getServiceMocks();
    mocks.findVisibleById.mockResolvedValue(null);
    const service = await loadLigaService();
    await expect(service.getById('private-league')).rejects.toMatchObject({ statusCode: 404 });
    expect(mocks.adFreeCoverage).not.toHaveBeenCalled();
  });
});
