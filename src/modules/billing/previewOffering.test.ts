import { describe, expect, it, vi } from 'vitest';
import { PreviewOfferingClient, inspectPreviewOffering } from './previewOffering';

function fixture() {
  const monthly = { id: 'monthly', app_id: 'google', store_identifier: 'tenka_capacity_3:monthly',
    type: 'subscription', state: 'active', subscription: { duration: 'P1M', trial_duration: null } };
  const quarterly = { id: 'quarterly', app_id: 'google', store_identifier: 'tenka_capacity_3_quarterly:quarterly',
    type: 'subscription', state: 'active', subscription: { duration: 'P3M', trial_duration: null } };
  const data: Record<string, unknown[]> = {
    apps: [{ id: 'google', type: 'play_store' }, { id: 'apple', type: 'app_store' }],
    products: [monthly, quarterly],
    entitlements: [{ id: 'management', lookup_key: 'league_management', state: 'active' }],
    'entitlements/management/products': [monthly, quarterly],
    offerings: [
      { id: 'source', lookup_key: 'capacity_3', is_current: true, state: 'active' },
      { id: 'pilot', lookup_key: 'capacity_3_preview_v2', is_current: false, state: 'active' },
    ],
    'offerings/source/packages': [{ id: 'source-monthly', lookup_key: '$rc_monthly' }],
    // The pilot offering deliberately contains no monthly or annual package.
    'offerings/pilot/packages': [{ id: 'pilot-quarterly', lookup_key: '$rc_three_month' }],
    'packages/source-monthly/products': [
      { product: monthly, eligibility_criteria: 'google_sdk_ge_6' },
      { product: { ...monthly, id: 'apple-monthly', app_id: 'apple' }, eligibility_criteria: 'all' },
    ],
    'packages/pilot-quarterly/products': [{ product: quarterly, eligibility_criteria: 'google_sdk_ge_6' }],
  };
  const fetcher = vi.fn(async (input: string | URL | Request, options?: RequestInit) => {
    expect(options?.method).toBe('GET');
    const url = new URL(String(input));
    const path = url.pathname.replace('/v2/projects/pilot-project/', '');
    return new Response(JSON.stringify({ items: data[path], next_page: null }), { status: 200 });
  });
  const client = new PreviewOfferingClient({ projectId: 'pilot-project', apiKey: 'test-key', fetcher: fetcher as typeof fetch });
  return { client, data, monthly, quarterly, fetcher };
}

describe('quarterly-only Google preview offering inspection', () => {
  it('verifies the quarterly-only pilot and the monthly first step in the existing offering', async () => {
    const { client, fetcher } = fixture();
    await expect(inspectPreviewOffering(client)).resolves.toMatchObject({ ready: true, products: [
      { offering: 'capacity_3', package: '$rc_monthly', identifier: 'tenka_capacity_3:monthly' },
      { offering: 'capacity_3_preview_v2', package: '$rc_three_month', identifier: 'tenka_capacity_3_quarterly:quarterly' },
    ] });
    expect(fetcher.mock.calls.every(([, options]) => options?.method === 'GET')).toBe(true);
  });

  it.each(['legacy-sdk-only', 'competing-modern-product', 'wrong-product', 'missing-monthly', 'current-pilot', 'wrong-duration'])(
    'rejects %s before activation', async (kind) => {
      const { client, data, monthly, quarterly } = fixture();
      if (kind === 'legacy-sdk-only') data['packages/pilot-quarterly/products'] = [{ product: quarterly, eligibility_criteria: 'google_sdk_lt_6' }];
      if (kind === 'competing-modern-product') data['packages/pilot-quarterly/products'].push({ product: monthly, eligibility_criteria: 'all' });
      if (kind === 'wrong-product') data['packages/pilot-quarterly/products'] = [{ product: monthly, eligibility_criteria: 'google_sdk_ge_6' }];
      if (kind === 'missing-monthly') data['offerings/source/packages'] = [];
      if (kind === 'current-pilot') (data.offerings[1] as { is_current: boolean }).is_current = true;
      if (kind === 'wrong-duration') quarterly.subscription.duration = 'P1M';
      await expect(inspectPreviewOffering(client)).rejects.toThrow(/RC_CATALOG_/);
    },
  );
});
