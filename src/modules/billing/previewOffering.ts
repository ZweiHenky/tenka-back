import { z } from 'zod';
import { env } from '../../config/env';
import { GOOGLE_THREE_PREVIEW_OFFERING } from './catalogVersions';

const ORIGIN = 'https://api.revenuecat.com';
const productSchema = z.object({
  id: z.string().min(1), store_identifier: z.string().min(1), app_id: z.string().min(1),
  state: z.enum(['active', 'inactive']), type: z.string(),
  subscription: z.object({ duration: z.string().nullable(), trial_duration: z.string().nullable().optional() }).nullable().optional(),
});
const offeringSchema = z.object({ id: z.string().min(1), lookup_key: z.string(), state: z.string(), is_current: z.boolean() });
const packageSchema = z.object({ id: z.string().min(1), lookup_key: z.string() });
const associationSchema = z.object({ product: productSchema, eligibility_criteria: z.string() });
const SLOTS = [
  { offering: 'capacity_3', lookupKey: '$rc_monthly', identifier: 'tenka_capacity_3:monthly', duration: 'P1M' },
  { offering: GOOGLE_THREE_PREVIEW_OFFERING, lookupKey: '$rc_three_month', identifier: 'tenka_capacity_3_quarterly:quarterly', duration: 'P3M' },
] as const;

type ClientOptions = { projectId: string; apiKey: string; fetcher?: typeof fetch };
export class PreviewOfferingClient {
  readonly root: string;
  constructor(private readonly options: ClientOptions) {
    if (!options.projectId || !options.apiKey) throw new Error('RC_CATALOG_CONFIGURATION_MISSING');
    this.root = `/v2/projects/${encodeURIComponent(options.projectId)}`;
  }
  async request(path: string, method: 'GET' | 'POST' = 'GET', body?: unknown): Promise<unknown> {
    const url = new URL(path, ORIGIN);
    if (url.origin !== ORIGIN || !url.pathname.startsWith(`${this.root}/`)) throw new Error('RC_CATALOG_INVALID_URL');
    let response: Response;
    try {
      response = await (this.options.fetcher ?? fetch)(url.href, {
        method, headers: { Authorization: `Bearer ${this.options.apiKey}`, 'Content-Type': 'application/json' },
        ...(body ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(15_000),
      });
    } catch { throw new Error('RC_CATALOG_NETWORK_ERROR'); }
    if (!response.ok) throw new Error(`RC_CATALOG_HTTP_${response.status}`);
    try { return await response.json(); } catch { throw new Error('RC_CATALOG_INVALID_RESPONSE'); }
  }
  async list(path: string): Promise<unknown[]> {
    const items: unknown[] = [];
    const visited = new Set<string>();
    let next: string | null = `${this.root}/${path}${path.includes('?') ? '&' : '?'}limit=100`;
    while (next) {
      if (visited.has(next) || visited.size >= 30) throw new Error('RC_CATALOG_INVALID_PAGINATION');
      visited.add(next);
      const page = z.object({ items: z.array(z.unknown()), next_page: z.string().nullable().optional() }).safeParse(await this.request(next));
      if (!page.success) throw new Error('RC_CATALOG_INVALID_RESPONSE');
      items.push(...page.data.items);
      next = page.data.next_page ?? null;
    }
    return items;
  }
}

function defaultClient(): PreviewOfferingClient {
  const local = env.APP_ENV === 'local' && env.DB_TARGET === 'development'
    && !process.env.RAILWAY_ENVIRONMENT_NAME && !process.env.RAILWAY_PROJECT_ID && !process.env.RAILWAY_SERVICE_ID;
  const staging = env.APP_ENV === 'preview' && env.DB_TARGET === 'preview'
    && process.env.RAILWAY_ENVIRONMENT_NAME === 'staging';
  if (!local && !staging) throw new Error('RC_CATALOG_REQUIRES_LOCAL_OR_STAGING');
  return new PreviewOfferingClient({ projectId: env.REVENUECAT_PROJECT_ID ?? '', apiKey: env.REVENUECAT_V2_SECRET_API_KEY ?? '' });
}

async function readPreflight(client: PreviewOfferingClient) {
  const apps = z.array(z.object({ id: z.string(), type: z.string() })).parse(await client.list('apps'));
  const googleApps = new Set(apps.filter(({ type }) => type === 'play_store').map(({ id }) => id));
  const products = z.array(productSchema).parse(await client.list('products'));
  const selected = SLOTS.map((slot) => {
    const matches = products.filter((product) => googleApps.has(product.app_id) && product.store_identifier === slot.identifier);
    if (matches.length !== 1) throw new Error('RC_CATALOG_PRODUCT_MISSING_OR_AMBIGUOUS');
    const product = matches[0];
    if (product.state !== 'active' || product.type !== 'subscription'
      || (product.subscription?.duration && product.subscription.duration !== slot.duration)
      || product.subscription?.trial_duration) throw new Error('RC_CATALOG_PRODUCT_INCOMPATIBLE');
    return { ...slot, product };
  });
  if (new Set(selected.map(({ product }) => product.app_id)).size !== 1) throw new Error('RC_CATALOG_APP_MISMATCH');
  const entitlements = z.array(z.object({ id: z.string(), lookup_key: z.string(), state: z.string() })).parse(await client.list('entitlements'));
  const matchingEntitlements = entitlements.filter(({ lookup_key, state }) => lookup_key === 'league_management' && state === 'active');
  if (matchingEntitlements.length !== 1) throw new Error('RC_CATALOG_ENTITLEMENT_MISSING');
  const attached = z.array(productSchema).parse(await client.list(`entitlements/${encodeURIComponent(matchingEntitlements[0].id)}/products`));
  if (selected.some(({ product }) => !attached.some(({ id }) => id === product.id))) throw new Error('RC_CATALOG_ENTITLEMENT_PRODUCT_MISSING');
  const offerings = z.array(offeringSchema).parse(await client.list('offerings'));
  const candidates = offerings.filter(({ lookup_key }) => lookup_key === GOOGLE_THREE_PREVIEW_OFFERING);
  if (candidates.length > 1) throw new Error('RC_CATALOG_OFFERING_AMBIGUOUS');
  const offering = candidates[0] ?? null;
  if (offering && (offering.is_current || offering.state !== 'active')) throw new Error('RC_CATALOG_OFFERING_NOT_ISOLATED');
  const sourceOfferings = offerings.filter(({ lookup_key, state }) => lookup_key === 'capacity_3' && state === 'active');
  if (sourceOfferings.length !== 1) throw new Error('RC_CATALOG_SOURCE_OFFERING_MISSING');
  return { selected, offering, sourceOffering: sourceOfferings[0], currentIds: offerings.filter(({ is_current }) => is_current).map(({ id }) => id).sort() };
}

async function readPackages(client: PreviewOfferingClient, offeringId: string) {
  return z.array(packageSchema).parse(await client.list(`offerings/${encodeURIComponent(offeringId)}/packages`));
}

async function verifyPackage(client: PreviewOfferingClient, packageId: string, expectedProduct: z.infer<typeof productSchema>, permitEmpty = false) {
  const associations = z.array(associationSchema).parse(await client.list(`packages/${encodeURIComponent(packageId)}/products`));
  if (permitEmpty && associations.length === 0) return false;
  // The installed SDK uses Google base plans (SDK >= 6). Ignore associations for
  // other stores and legacy SDKs, but never choose between competing modern mappings.
  const modern = associations.filter((association) => association.product.app_id === expectedProduct.app_id
    && ['all', 'google_sdk_ge_6'].includes(association.eligibility_criteria));
  if (modern.length !== 1 || modern[0].product.id !== expectedProduct.id || modern[0].product.state !== 'active') {
    throw new Error('RC_CATALOG_PACKAGE_CONFLICT');
  }
  return true;
}

export async function inspectPreviewOffering(client = defaultClient()) {
  const { selected, offering, sourceOffering } = await readPreflight(client);
  if (!offering) throw new Error('RC_CATALOG_PREVIEW_OFFERING_MISSING');
  for (const slot of selected) {
    const packages = await readPackages(client, slot.offering === GOOGLE_THREE_PREVIEW_OFFERING ? offering.id : sourceOffering.id);
    const matches = packages.filter(({ lookup_key }) => lookup_key === slot.lookupKey);
    if (matches.length !== 1) throw new Error('RC_CATALOG_PACKAGE_MISSING');
    await verifyPackage(client, matches[0].id, slot.product);
  }
  return { offering: GOOGLE_THREE_PREVIEW_OFFERING, ready: true,
    products: selected.map((slot) => ({ offering: slot.offering, package: slot.lookupKey, identifier: slot.identifier })) };
}

export async function configurePreviewOffering(client = defaultClient()) {
  const before = await readPreflight(client);
  const source = before.selected.find((slot) => slot.offering === 'capacity_3')!;
  const sourcePackages = await readPackages(client, before.sourceOffering.id);
  const sourceMatches = sourcePackages.filter(({ lookup_key }) => lookup_key === source.lookupKey);
  if (sourceMatches.length !== 1) throw new Error('RC_CATALOG_PACKAGE_MISSING');
  await verifyPackage(client, sourceMatches[0].id, source.product);
  const pilotSlots = before.selected.filter((slot) => slot.offering === GOOGLE_THREE_PREVIEW_OFFERING);
  let offering = before.offering;
  if (!offering) {
    offering = offeringSchema.parse(await client.request(`${client.root}/offerings`, 'POST', {
      lookup_key: GOOGLE_THREE_PREVIEW_OFFERING, display_name: 'Tenka Google 3 divisions preview v2',
    }));
    if (offering.lookup_key !== GOOGLE_THREE_PREVIEW_OFFERING || offering.is_current || offering.state !== 'active') {
      throw new Error('RC_CATALOG_OFFERING_NOT_ISOLATED');
    }
  }
  const packages = await readPackages(client, offering.id);
  // Inspect every existing mapping before any package writes. Conflicting user
  // work is never detached or overwritten; partial exact setup is resumable.
  for (const slot of pilotSlots) {
    const matches = packages.filter(({ lookup_key }) => lookup_key === slot.lookupKey);
    if (matches.length > 1) throw new Error('RC_CATALOG_PACKAGE_CONFLICT');
    if (matches[0]) await verifyPackage(client, matches[0].id, slot.product, true);
  }
  for (const [index, slot] of pilotSlots.entries()) {
    let pkg = packages.find(({ lookup_key }) => lookup_key === slot.lookupKey);
    if (!pkg) pkg = packageSchema.parse(await client.request(`${client.root}/offerings/${encodeURIComponent(offering.id)}/packages`, 'POST', {
      lookup_key: slot.lookupKey, display_name: `Tenka 3 divisions ${slot.duration}`, position: index + 1,
    }));
    if (pkg.lookup_key !== slot.lookupKey) throw new Error('RC_CATALOG_INVALID_RESPONSE');
    if (!await verifyPackage(client, pkg.id, slot.product, true)) {
      await client.request(`${client.root}/packages/${encodeURIComponent(pkg.id)}/actions/attach_products`, 'POST', {
        products: [{ product_id: slot.product.id, eligibility_criteria: 'all' }],
      });
    }
  }
  const after = await readPreflight(client);
  if (JSON.stringify(before.currentIds) !== JSON.stringify(after.currentIds)) throw new Error('RC_CATALOG_CURRENT_OFFERING_CHANGED');
  return inspectPreviewOffering(client);
}
