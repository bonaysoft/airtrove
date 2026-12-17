import {
  COMMUNITY_EDITION,
  DEFAULT_LIMITS,
  EDITION_LIMITS,
  type EditionLimit,
  type EditionSummary,
  type EditionUpgrade,
  type EditionUsageItem,
  type HostedDownloadUsage,
  isProLicense,
  nextPeriodStart,
  PRO_EDITION,
  PRO_FEATURES,
  type ProFeature,
  type ProRequirement,
  usagePeriod,
} from '@shared/editions'
import type { CloudRegistration } from '@shared/settings'
import { HOSTED_DOWNLOAD_SERVICE } from '@shared/types/platform'
import type { HostedUsageRecord, SiteSettings } from '../ports'
import { PINNED_RULES_KEY, type VerifiedRules, verifyRules } from './license-rules'

export interface EditionDeps {
  siteSettings: SiteSettings
  licenseRulesKey?: string
}

export type EditionCounts = Record<EditionLimit, string[]>

const EDITION_NAMES: Record<string, string> = {
  [COMMUNITY_EDITION]: 'Community',
  [PRO_EDITION]: 'Pro',
}

const LIMIT_NAMES: Record<EditionLimit, { one: string; many: string }> = {
  storages: { one: 'storage', many: 'storages' },
  downloadNodes: { one: 'download node', many: 'download nodes' },
  members: { one: 'member', many: 'members' },
  indexers: { one: 'indexer', many: 'indexers' },
  notificationChannels: { one: 'notification channel', many: 'notification channels' },
  listLinks: { one: 'list link', many: 'list links' },
}

const FEATURE_NAMES: Record<ProFeature, string> = {
  weeklyQuotas: 'Weekly quotas',
  autoUpgrade: 'Automatic upgrades',
  multipleVersions: 'Multiple versions',
  machineTranslatedSubtitles: 'Machine-translated subtitles',
  emailInvites: 'Email invites',
}

function editionName(key: string): string {
  return EDITION_NAMES[key] ?? key.charAt(0).toUpperCase() + key.slice(1)
}

function limitName(limit: EditionLimit, count: number | null): string {
  const names = LIMIT_NAMES[limit]
  return count === 1 ? names.one : names.many
}

export class ProRequiredError extends Error {
  constructor(readonly requirement: ProRequirement) {
    super(
      requirement.kind === 'limit'
        ? `This edition allows ${requirement.max} ${limitName(requirement.limit, requirement.max)}; ${editionName(
            requirement.edition,
          )} allows more.`
        : `${FEATURE_NAMES[requirement.feature]} require ${editionName(requirement.edition)}.`,
    )
    this.name = 'ProRequiredError'
  }
}

export interface EditionState {
  edition: string
  editionName: string | null
  features: ProFeature[]
  cap(limit: EditionLimit): number | null
  upgrades: EditionUpgrade[]
  requiredFor(requirement: { limit?: EditionLimit; feature?: ProFeature }): string
}

export async function editionState(deps: Pick<EditionDeps, 'siteSettings' | 'licenseRulesKey'>): Promise<EditionState> {
  const registration = await deps.siteSettings.get('cloud_registration')
  const verified = await verifyRules(registration?.rules, {
    instanceId: registration?.instanceId ?? null,
    publicKey: deps.licenseRulesKey ?? PINNED_RULES_KEY,
  })
  const purchaseUrl = (key: string) => registration?.links?.editions[key] ?? null
  return verified ? fromRules(verified, purchaseUrl) : fromLicence(registration, purchaseUrl)
}

function fromRules(rules: VerifiedRules, purchaseUrl: (key: string) => string | null): EditionState {
  const current = rules.current
  const rank = current?.rank ?? 0
  const quotas = current ? current.quotas : rules.baseline
  const upgrades = rules.editions
    .filter((edition) => edition.rank > rank)
    .map((edition) => ({
      key: edition.key,
      name: edition.name,
      quotas: edition.quotas,
      features: edition.features,
      purchaseUrl: purchaseUrl(edition.key),
    }))
  const cap = (limit: EditionLimit) => {
    const stated = quotas[limit]
    return stated === undefined ? DEFAULT_LIMITS[limit] : stated
  }
  const requiredFor = ({ limit, feature }: { limit?: EditionLimit; feature?: ProFeature }) => {
    const lift = upgrades.find((edition) =>
      limit
        ? edition.quotas[limit] === null || (edition.quotas[limit] ?? 0) > (cap(limit) ?? 0)
        : feature
          ? edition.features.includes(feature)
          : false,
    )
    return lift?.key ?? PRO_EDITION
  }
  return {
    edition: current?.key ?? COMMUNITY_EDITION,
    editionName: current?.name ?? null,
    features: current?.features ?? [],
    cap,
    upgrades,
    requiredFor,
  }
}

function fromLicence(
  registration: CloudRegistration | null,
  purchaseUrl: (key: string) => string | null,
): EditionState {
  const pro = isProLicense(registration?.license)
  const cap = (limit: EditionLimit) => (pro ? null : DEFAULT_LIMITS[limit])
  const upgrades: EditionUpgrade[] = pro
    ? []
    : [
        {
          key: PRO_EDITION,
          name: 'Pro',
          quotas: Object.fromEntries(EDITION_LIMITS.map((limit) => [limit, null])),
          features: [...PRO_FEATURES],
          purchaseUrl: purchaseUrl(PRO_EDITION),
        },
      ]
  return {
    edition: pro ? PRO_EDITION : COMMUNITY_EDITION,
    editionName: pro ? 'Pro' : null,
    features: pro ? [...PRO_FEATURES] : [],
    cap,
    upgrades,
    requiredFor: () => PRO_EDITION,
  }
}

export async function isPro(deps: Pick<EditionDeps, 'siteSettings' | 'licenseRulesKey'>): Promise<boolean> {
  return (await editionState(deps)).features.length === PRO_FEATURES.length
}

export async function assertWithinLimit(
  deps: Pick<EditionDeps, 'siteSettings' | 'licenseRulesKey'>,
  limit: EditionLimit,
  count: () => Promise<number>,
): Promise<void> {
  const state = await editionState(deps)
  const cap = state.cap(limit)
  if (cap === null) return
  if ((await count()) >= cap) {
    throw new ProRequiredError({ kind: 'limit', limit, max: cap, edition: state.requiredFor({ limit }) })
  }
}

export async function assertProFeature(
  deps: Pick<EditionDeps, 'siteSettings' | 'licenseRulesKey'>,
  feature: ProFeature,
): Promise<void> {
  const state = await editionState(deps)
  if (state.features.includes(feature)) return
  throw new ProRequiredError({ kind: 'feature', feature, edition: state.requiredFor({ feature }) })
}

export async function getEditionSummary(
  deps: EditionDeps,
  counts: EditionCounts,
  metered: HostedUsageRecord | null,
  now = Date.now(),
): Promise<EditionSummary> {
  const registration = await deps.siteSettings.get('cloud_registration')
  const state = await editionState(deps)
  const items: EditionUsageItem[] = []
  for (const limit of EDITION_LIMITS) {
    const names = counts[limit]
    items.push({ limit, used: names.length, names, max: state.cap(limit) })
  }
  const license = registration?.license ?? null
  return {
    edition: state.edition,
    editionName: state.editionName,
    features: state.features,
    usage: items,
    upgrades: state.upgrades,
    account: registration?.account ? { id: registration.account.id, name: registration.account.name } : null,
    manageUrl: registration?.links?.manage ?? null,
    proPurchaseUrl: registration?.links?.editions[PRO_EDITION] ?? null,
    hostedPurchaseUrl: registration?.links?.services[HOSTED_DOWNLOAD_SERVICE] ?? null,
    license:
      license && license.status === 'active'
        ? {
            id: license.id,
            edition: license.edition,
            syncedAt: registration?.syncedAt ? new Date(registration.syncedAt).toISOString() : null,
            certificateImageSha256: license.certificateImage?.sha256 ?? null,
          }
        : null,
    hostedDownload: await getHostedDownloadUsage(deps, metered, now),
  }
}

export async function getHostedDownloadUsage(
  deps: Pick<EditionDeps, 'siteSettings'>,
  record: HostedUsageRecord | null,
  now = Date.now(),
): Promise<HostedDownloadUsage> {
  const period = usagePeriod(now)
  const metered = record ?? { period, downloadedBytes: 0, uploadedBytes: 0 }
  const registration = await deps.siteSettings.get('cloud_registration')
  const service = registration?.services.find((item) => item.key === HOSTED_DOWNLOAD_SERVICE)
  return {
    period,
    resetsAt: nextPeriodStart(now),
    downloadedBytes: metered.downloadedBytes,
    uploadedBytes: metered.uploadedBytes,
    usedBytes: metered.downloadedBytes + metered.uploadedBytes,
    available: Boolean(service),
    allowanceBytes: service?.limits['hosted_download.bytes_per_month'] ?? null,
    concurrentTasks: service?.limits['hosted_download.concurrent_tasks'] ?? null,
    refusal: registration?.hostedRefusal ?? null,
    failure: registration?.hostedFailure?.reason ?? null,
  }
}
