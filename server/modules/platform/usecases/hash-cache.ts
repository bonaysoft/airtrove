import { HASH_CACHE_SERVICE, type HashCacheSettings } from '@shared/types/platform'
import type { InstanceKey } from '../ports'
import type { LicenseDeps } from './license'

type HashCacheDeps = Pick<LicenseDeps, 'siteSettings' | 'licensing'>

export class HashCacheAccountRequiredError extends Error {
  constructor() {
    super('The hash cache needs a cloud account. Connect this instance to one first.')
    this.name = 'HashCacheAccountRequiredError'
  }
}

interface Membership {
  key: InstanceKey
  instanceId: string
  endpoint: string
  isReporting: boolean
}

// [spec: downloads/hash-cache/needs-account]
async function membership(deps: Pick<HashCacheDeps, 'siteSettings'>): Promise<Membership | null> {
  const stored = await deps.siteSettings.getMany(['cloud_registration', 'cloud_registration_key', 'hash_cache'])
  const { cloud_registration: registration, cloud_registration_key: key } = stored
  const service = registration?.account && registration.services.find((item) => item.key === HASH_CACHE_SERVICE)
  if (!service || !key || !registration.instanceId) return null
  return {
    key,
    instanceId: registration.instanceId,
    endpoint: service.endpoint.replace(/\/+$/u, ''),
    isReporting: stored.hash_cache?.isReporting !== false,
  }
}

export async function hashReportsUrl(deps: Pick<HashCacheDeps, 'siteSettings'>): Promise<string | null> {
  const member = await membership(deps)
  return member?.isReporting ? `${member.endpoint}/reports` : null
}

export type HashReportPermit = { permit: string; expiresIn: number } | { refusal: string }

// [spec: downloads/hash-cache/permit-names-node]
export async function permitHashReports(
  deps: HashCacheDeps,
  nodeThumbprint: string,
  now = Date.now(),
): Promise<HashReportPermit> {
  const member = await membership(deps)
  if (!member) return { refusal: 'account-required' }
  if (!member.isReporting) return { refusal: 'reporting-off' }
  const { key, instanceId, endpoint } = member
  return deps.licensing.cloud.hashCache.signPermit(key, { endpoint, instanceId, nodeThumbprint, now })
}

export async function readHashCacheSettings(deps: HashCacheDeps, now = Date.now()): Promise<HashCacheSettings> {
  const { key, endpoint } = await requireMembership(deps)
  return remember(deps, await deps.licensing.cloud.hashCache.readSettings(key, endpoint), now)
}

// [spec: downloads/hash-cache/turned-off]
export async function updateHashCacheSettings(
  deps: HashCacheDeps,
  patch: Pick<HashCacheSettings, 'isReporting'>,
  now = Date.now(),
): Promise<HashCacheSettings> {
  const { key, endpoint } = await requireMembership(deps)
  return remember(deps, await deps.licensing.cloud.hashCache.saveSettings(key, endpoint, patch), now)
}

async function requireMembership(deps: HashCacheDeps): Promise<Membership> {
  const member = await membership(deps)
  if (!member) throw new HashCacheAccountRequiredError()
  return member
}

async function remember(deps: HashCacheDeps, settings: HashCacheSettings, now: number): Promise<HashCacheSettings> {
  const { isReporting } = settings
  if ((await deps.siteSettings.get('hash_cache'))?.isReporting !== isReporting)
    await deps.siteSettings.set('hash_cache', { isReporting }, now)
  return settings
}
