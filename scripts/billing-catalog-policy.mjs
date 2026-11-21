export const GOOGLE_THREE_QUARTERLY_PREVIEW_VERSION = '2026-10-mx-google-3-quarterly-preview-v2'
export const GOOGLE_THREE_QUARTERLY_PREVIEW_SHA256 = '462590281b6a05fa3786f219fe12753de9d6ff4f1ff721214e2739e3686cf968'

export const BILLING_CATALOG_POLICIES = Object.freeze({
  '2026-09-mx-v1': Object.freeze({
    sha256: '9bb80fc393409a4536c3ec171f47a663127fc50ce7c5b383d663b29f46fb751c',
    targets: ['preview', 'production'],
    pricingEvidence: 'docs/billing/pricing/2026-09-mx-v1.json',
  }),
  [GOOGLE_THREE_QUARTERLY_PREVIEW_VERSION]: Object.freeze({
    sha256: GOOGLE_THREE_QUARTERLY_PREVIEW_SHA256,
    targets: ['preview'],
    pricingEvidence: 'docs/billing/pricing/2026-09-mx-v1.json',
  }),
})
