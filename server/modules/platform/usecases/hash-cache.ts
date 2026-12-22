import { HASH_CACHE_SERVICE, type HashCacheSettings } from '@shared/types/platform'
import {
  CloudUnavailableError,
  type HashAnswer,
  HashCacheRefusedError,
  type HashKey,
  type HashOutcome,
  type InstanceKey,
} from '../ports'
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
  lookupsPausedUntil: number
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
    lookupsPausedUntil: stored.hash_cache?.lookupsPausedUntil ?? 0,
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

const looksUp = (member: Membership, now: number) => member.isReporting && member.lookupsPausedUntil <= now

// [spec: downloads/hash-cache/no-look-ups-while-off]
export async function canLookUpHashes(deps: Pick<HashCacheDeps, 'siteSettings'>, now = Date.now()): Promise<boolean> {
  const member = await membership(deps)
  return member !== null && looksUp(member, now)
}

const NO_HITS_PAUSE_MS = 60 * 60_000
const FAILURE_PAUSE_MS = 10 * 60_000
const ABOUT_ONE_KEY = ['lookup-id-reused', 'validation-error']

function pauseAfter(error: HashCacheRefusedError | CloudUnavailableError): number {
  if (error instanceof CloudUnavailableError) return FAILURE_PAUSE_MS
  if (ABOUT_ONE_KEY.includes(error.reason)) return 0
  return error.reason === 'quota-exhausted' ? NO_HITS_PAUSE_MS : FAILURE_PAUSE_MS
}

// [spec: downloads/hash-cache/look-up-never-stops-ingest]
export async function lookUpHashes(
  deps: HashCacheDeps,
  lookupId: string,
  key: HashKey,
  now = Date.now(),
): Promise<HashAnswer | null> {
  const member = await membership(deps)
  if (!member || !looksUp(member, now)) return null
  try {
    return await deps.licensing.cloud.hashCache.lookUp(member.key, member.endpoint, lookupId, key)
  } catch (error) {
    if (!(error instanceof HashCacheRefusedError || error instanceof CloudUnavailableError)) throw error
    console.warn(JSON.stringify({ event: 'hash_cache.look_up.failed', errorClass: error.name, message: error.message }))
    const pause = pauseAfter(error)
    if (pause > 0) {
      const { isReporting = true } = (await deps.siteSettings.get('hash_cache')) ?? {}
      await deps.siteSettings.set('hash_cache', { isReporting, lookupsPausedUntil: now + pause }, now)
    }
    return null
  }
}

// [spec: downloads/hash-cache/outcome-reported]
export async function reportHashOutcome(deps: HashCacheDeps, outcome: HashOutcome): Promise<void> {
  const member = await membership(deps)
  if (!member?.isReporting) return
  try {
    await deps.licensing.cloud.hashCache.putOutcome(member.key, member.endpoint, outcome)
  } catch (error) {
    if (!(error instanceof HashCacheRefusedError)) throw error
    console.warn(
      JSON.stringify({ event: 'hash_cache.outcome.refused', errorClass: error.name, message: error.message }),
    )
  }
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
  const kept = await deps.siteSettings.get('hash_cache')
  if (kept?.isReporting !== isReporting) await deps.siteSettings.set('hash_cache', { ...kept, isReporting }, now)
  return settings
}
