import { catalogManifestSha256 } from './catalogDraft';
import { GOOGLE_THREE_QUARTERLY_PREVIEW_VERSION } from './catalogVersions';
import { MX_2026_09_V1_CATALOG_MANIFEST } from './manifests/mx-2026-09-v1';
import { MX_2026_10_GOOGLE_3_QUARTERLY_PREVIEW_V2 } from './manifests/mx-2026-10-google-3-quarterly-preview-v2';

const CONFIRMATION = '--confirm=billing-catalog-development';
const DIGESTS: Record<string, string> = {
  '2026-09-mx-v1': '9bb80fc393409a4536c3ec171f47a663127fc50ce7c5b383d663b29f46fb751c',
  [GOOGLE_THREE_QUARTERLY_PREVIEW_VERSION]: '462590281b6a05fa3786f219fe12753de9d6ff4f1ff721214e2739e3686cf968',
};

export function parseDevelopmentCatalogInvocation(action: 'load' | 'activate', options: string[]) {
  const versionOptions = options.filter((value) => value.startsWith('--manifest='));
  const hashOptions = options.filter((value) => value.startsWith('--manifest-sha256='));
  const version = versionOptions[0]?.slice('--manifest='.length) ?? '2026-09-mx-v1';
  if (versionOptions.length > 1 || hashOptions.length > 1 || !Object.prototype.hasOwnProperty.call(DIGESTS, version)) {
    throw new Error('Invalid development catalog manifest');
  }
  const explicit = versionOptions.length === 1;
  const requiresConfirmation = action === 'activate' || version === GOOGLE_THREE_QUARTERLY_PREVIEW_VERSION;
  const required = [
    ...(explicit ? [`--manifest=${version}`, `--manifest-sha256=${DIGESTS[version]}`] : []),
    ...(requiresConfirmation ? [CONFIRMATION] : []),
  ];
  if (options.length !== required.length || required.some((value) => options.filter((option) => option === value).length !== 1)
    || (!explicit && hashOptions.length > 0)) throw new Error('Invalid development catalog confirmation or digest');
  const manifest = version === GOOGLE_THREE_QUARTERLY_PREVIEW_VERSION
    ? MX_2026_10_GOOGLE_3_QUARTERLY_PREVIEW_V2 : MX_2026_09_V1_CATALOG_MANIFEST;
  if (catalogManifestSha256(manifest) !== DIGESTS[version]) throw new Error('Development catalog manifest digest mismatch');
  return { manifest, pilot: version === GOOGLE_THREE_QUARTERLY_PREVIEW_VERSION };
}
