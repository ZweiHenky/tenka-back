export const GOOGLE_THREE_QUARTERLY_PREVIEW_VERSION = '2026-10-mx-google-3-quarterly-preview-v2';
export const GOOGLE_THREE_PREVIEW_OFFERING = 'capacity_3_preview_v2';

export function assertCatalogEnvironment(version: string, environment: 'PREVIEW' | 'PRODUCTION'): void {
  if (version === GOOGLE_THREE_QUARTERLY_PREVIEW_VERSION && environment !== 'PREVIEW') {
    throw new Error('The Google three-quarterly pilot catalog is preview-only');
  }
}
