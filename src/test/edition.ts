import {
  DEFAULT_LIMITS,
  EDITION_LIMITS,
  type EditionQuotas,
  type EditionSummary,
  type EditionUpgrade,
  type EditionUsageItem,
  PRO_FEATURES,
} from '@shared/editions'

export function editionUpgrade(key: string, name: string, caps: EditionQuotas = {}): EditionUpgrade {
  return {
    key,
    name,
    quotas: Object.fromEntries(EDITION_LIMITS.map((limit) => [limit, caps[limit] ?? null])),
    features: [...PRO_FEATURES],
    purchaseUrl: `https://cloud.test/buy-${key}`,
  }
}

export function editionSummary(
  input: {
    edition?: string
    used?: Partial<Record<EditionUsageItem['limit'], number>>
    limits?: Partial<Record<EditionUsageItem['limit'], number | null>>
  } & Partial<Omit<EditionSummary, 'edition' | 'usage'>> = {},
): EditionSummary {
  const { edition = 'community', used = {}, limits = {}, ...rest } = input
  const pro = edition === 'pro'
  return {
    edition,
    editionName: pro ? 'Pro' : null,
    features: pro ? [...PRO_FEATURES] : [],
    upgrades: pro ? [] : [editionUpgrade('pro', 'Pro')],
    usage: EDITION_LIMITS.map((limit) => ({
      limit,
      used: used[limit] ?? 0,
      max: pro ? null : (limits[limit] ?? DEFAULT_LIMITS[limit]),
      names: Array.from({ length: used[limit] ?? 0 }, (_, index) => `${limit} ${index + 1}`),
    })),
    account: null,
    manageUrl: 'https://cloud.test/instances',
    proPurchaseUrl: 'https://cloud.test/billing',
    hostedPurchaseUrl: 'https://cloud.test/billing',
    license: null,
    hostedDownload: {
      period: '2026-12',
      resetsAt: '2027-01-01T00:00:00.000Z',
      downloadedBytes: 0,
      uploadedBytes: 0,
      usedBytes: 0,
      available: false,
      allowanceBytes: null,
      refusal: null,
      failure: null,
    },
    ...rest,
  }
}
