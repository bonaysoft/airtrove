import type { HostedFailure, HostedRefusal } from './types/platform'

export const PRO_ENTITLEMENT = 'pro'

export const PRO_EDITION = 'pro'

export const COMMUNITY_EDITION = 'community'

export const EDITION_LIMITS = ['storages', 'downloadNodes', 'members', 'indexers', 'notificationChannels'] as const
export type EditionLimit = (typeof EDITION_LIMITS)[number]

export const DEFAULT_LIMITS: Record<EditionLimit, number> = {
  storages: 2,
  downloadNodes: 2,
  members: 5,
  indexers: 2,
  notificationChannels: 2,
}

export const PRO_FEATURES = [
  'weeklyQuotas',
  'autoUpgrade',
  'multipleVersions',
  'machineTranslatedSubtitles',
  'emailInvites',
] as const
export type ProFeature = (typeof PRO_FEATURES)[number]

export function isProFeature(value: string): value is ProFeature {
  return (PRO_FEATURES as readonly string[]).includes(value)
}

export type ProRequirement =
  | { kind: 'limit'; limit: EditionLimit; edition: string; max: number | null }
  | { kind: 'feature'; feature: ProFeature; edition: string }

export const PRO_REQUIRED_PROBLEM = 'pro-required'

export interface EditionUsageItem {
  limit: EditionLimit
  used: number
  max: number | null
  names: string[]
}

export type EditionQuotas = Record<string, number | null>

export interface EditionRulesEdition {
  key: string
  name: string
  rank: number
  quotas: EditionQuotas
  features: string[]
}

export interface InstanceRules {
  productLine: string
  baseline: EditionQuotas
  editions: EditionRulesEdition[]
  current: (EditionRulesEdition & { licenseId: string }) | null
}

export interface EditionUpgrade {
  key: string
  name: string
  quotas: EditionQuotas
  features: ProFeature[]
  purchaseUrl: string | null
}

export interface HostedDownloadUsage {
  period: string
  resetsAt: string
  downloadedBytes: number
  uploadedBytes: number
  usedBytes: number
  available: boolean
  allowanceBytes: number | null
  concurrentTasks: number | null
  refusal: HostedRefusal | null
  failure: HostedFailure | null
}

export interface EditionSummary {
  edition: string
  editionName: string | null
  features: ProFeature[]
  usage: EditionUsageItem[]
  upgrades: EditionUpgrade[]
  account: { id: string; name: string } | null
  manageUrl: string | null
  proPurchaseUrl: string | null
  hostedPurchaseUrl: string | null
  license: {
    id: string
    edition: string
    syncedAt: string | null
    certificateImageSha256?: string | null
  } | null
  hostedDownload: HostedDownloadUsage
}

export function isProLicense(license: { status: string; entitlements: string[] } | null | undefined): boolean {
  return Boolean(license && license.status === 'active' && license.entitlements.includes(PRO_ENTITLEMENT))
}

export function usagePeriod(now: number): string {
  return new Date(now).toISOString().slice(0, 7)
}

export function nextPeriodStart(now: number): string {
  const date = new Date(now)
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1)).toISOString()
}
