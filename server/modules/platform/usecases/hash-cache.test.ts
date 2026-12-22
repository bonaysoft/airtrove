import { registrationWith } from '@server/test-support/site-settings'
import type { SiteSettingValues } from '@shared/settings'
import { describe, expect, it, vi } from 'vitest'
import { CloudUnavailableError, type HashAnswer, HashCacheRefusedError } from '../ports'
import { createMemorySiteSettings } from '../testing'
import {
  canLookUpHashes,
  HashCacheAccountRequiredError,
  hashReportsUrl,
  lookUpHashes,
  permitHashReports,
  readHashCacheSettings,
  reportHashOutcome,
  updateHashCacheSettings,
} from './hash-cache'
import type { LicenseDeps } from './license'

const KEY = { privateJwk: { kty: 'OKP' as const, crv: 'Ed25519' as const, x: 'x', d: 'd' }, thumbprint: 'instance-key' }
const NOW = Date.UTC(2026, 11, 22)
const ENDPOINT = 'https://cloud.test/v1/hash-cache'
const REGISTRATION = {
  ...registrationWith(null),
  account: { id: 'acct_1', name: 'Home' },
  services: [{ key: 'hash_cache', endpoint: `${ENDPOINT}/`, limits: {} }],
}
const BOUND: Partial<SiteSettingValues> = { cloud_registration: REGISTRATION, cloud_registration_key: KEY }
const OFF: Partial<SiteSettingValues> = { ...BOUND, hash_cache: { isReporting: false } }

const ANSWER: HashAnswer = { size: 100, hashes: { md5: 'a'.repeat(32) } }
const LOOKUP_ID = '00000000-0000-8000-8000-000000000001'
const HASH_KEY = { size: 100, hash: { type: 'sha1' as const, value: 'b'.repeat(40) } }
const OUTCOME = { lookupId: LOOKUP_ID, drive: '123pan', result: 'hit' as const, hashes: ANSWER.hashes }
const MINUTE = 60_000

function fixture(initial: Partial<SiteSettingValues> = BOUND) {
  const hashCache = {
    lookUp: vi.fn(async (): Promise<HashAnswer | null> => ANSWER),
    putOutcome: vi.fn(async () => undefined),
    readSettings: vi.fn(async () => ({ isReporting: true, hitsLeft: 20 })),
    saveSettings: vi.fn(async (_key: unknown, _endpoint: string, patch: { isReporting: boolean }) => ({
      ...patch,
      hitsLeft: 20,
    })),
    signPermit: vi.fn(async () => ({ permit: 'signed', expiresIn: 3600 })),
  }
  const siteSettings = createMemorySiteSettings(initial)
  const deps = { siteSettings, licensing: { cloud: { hashCache } } } as unknown as Pick<
    LicenseDeps,
    'siteSettings' | 'licensing'
  >
  return { deps, hashCache, siteSettings }
}

describe('the hash cache', () => {
  it('takes reports where the last sync said, from an instance with an account that has it on', async () => {
    expect(await hashReportsUrl(fixture().deps)).toBe(`${ENDPOINT}/reports`)
    expect(await hashReportsUrl(fixture({ ...BOUND, hash_cache: { isReporting: true } }).deps)).toBe(
      `${ENDPOINT}/reports`,
    )
    expect(await hashReportsUrl(fixture(OFF).deps)).toBeNull()
    for (const absent of [
      { ...BOUND, cloud_registration: { ...REGISTRATION, account: null } },
      { ...BOUND, cloud_registration: { ...REGISTRATION, services: [] } },
      { ...BOUND, cloud_registration: { ...REGISTRATION, instanceId: null } },
      { cloud_registration: REGISTRATION },
      {},
    ]) {
      expect(await hashReportsUrl(fixture(absent).deps)).toBeNull()
    }
  })

  it('permits the node that asked, and says why it does not', async () => {
    const t = fixture()
    expect(await permitHashReports(t.deps, 'node-key', NOW)).toEqual({ permit: 'signed', expiresIn: 3600 })
    expect(t.hashCache.signPermit).toHaveBeenCalledWith(KEY, {
      endpoint: ENDPOINT,
      instanceId: 'ins_test',
      nodeThumbprint: 'node-key',
      now: NOW,
    })
    const off = fixture(OFF)
    expect(await permitHashReports(off.deps, 'node-key')).toEqual({ refusal: 'reporting-off' })
    expect(await permitHashReports(fixture({}).deps, 'node-key')).toEqual({ refusal: 'account-required' })
    expect(off.hashCache.signPermit).not.toHaveBeenCalled()
  })

  it('follows what the cloud keeps when the setting is read', async () => {
    const t = fixture()
    t.hashCache.readSettings.mockResolvedValue({ isReporting: false, hitsLeft: 3 })
    expect(await readHashCacheSettings(t.deps, NOW)).toEqual({ isReporting: false, hitsLeft: 3 })
    expect(t.hashCache.readSettings).toHaveBeenCalledWith(KEY, ENDPOINT)
    expect(await hashReportsUrl(t.deps)).toBeNull()
  })

  it('changes the cloud first, and stays as it was when the cloud does not take the change', async () => {
    const t = fixture()
    t.hashCache.saveSettings.mockRejectedValueOnce(new CloudUnavailableError('offline'))
    await expect(updateHashCacheSettings(t.deps, { isReporting: false }, NOW)).rejects.toThrow('offline')
    expect(await hashReportsUrl(t.deps)).not.toBeNull()

    expect(await updateHashCacheSettings(t.deps, { isReporting: false }, NOW)).toEqual({
      isReporting: false,
      hitsLeft: 20,
    })
    expect(t.hashCache.saveSettings).toHaveBeenLastCalledWith(KEY, ENDPOINT, { isReporting: false })
    expect(await t.siteSettings.get('hash_cache')).toEqual({ isReporting: false })
  })

  it('has no setting without an account', async () => {
    const t = fixture({ cloud_registration: registrationWith(null), cloud_registration_key: KEY })
    await expect(readHashCacheSettings(t.deps)).rejects.toBeInstanceOf(HashCacheAccountRequiredError)
    await expect(updateHashCacheSettings(t.deps, { isReporting: true })).rejects.toBeInstanceOf(
      HashCacheAccountRequiredError,
    )
    expect(t.hashCache.readSettings).not.toHaveBeenCalled()
  })
})

describe('looking hashes up', () => {
  it('asks the cache under the id it was given', async () => {
    const t = fixture()
    expect(await canLookUpHashes(t.deps, NOW)).toBe(true)
    expect(await lookUpHashes(t.deps, LOOKUP_ID, HASH_KEY, NOW)).toEqual(ANSWER)
    expect(t.hashCache.lookUp).toHaveBeenCalledWith(KEY, ENDPOINT, LOOKUP_ID, HASH_KEY)
  })

  it.each([
    ['without an account', {}],
    ['with reporting off', OFF],
  ])('asks nothing and tells nothing %s [spec: downloads/hash-cache/look-ups/no-look-ups-while-off]', async (_case, settings) => {
    const t = fixture(settings)
    expect(await canLookUpHashes(t.deps, NOW)).toBe(false)
    expect(await lookUpHashes(t.deps, LOOKUP_ID, HASH_KEY, NOW)).toBeNull()
    await reportHashOutcome(t.deps, OUTCOME)
    expect(t.hashCache.lookUp).not.toHaveBeenCalled()
    expect(t.hashCache.putOutcome).not.toHaveBeenCalled()
  })

  it.each([
    ['is unavailable', new CloudUnavailableError('offline'), 10],
    ['has no hits left', new HashCacheRefusedError('quota-exhausted', 'none left'), 60],
    ['takes no part', new HashCacheRefusedError('reporting-off', 'off'), 10],
    ['does not know the instance', new HashCacheRefusedError('unregistered-instance', 'who'), 10],
  ])('leaves the cache alone for a while when it %s [spec: downloads/hash-cache/look-ups/look-up-never-stops-ingest]', async (_case, error, minutes) => {
    const t = fixture()
    t.hashCache.lookUp.mockRejectedValueOnce(error)
    expect(await lookUpHashes(t.deps, LOOKUP_ID, HASH_KEY, NOW)).toBeNull()
    expect(await lookUpHashes(t.deps, LOOKUP_ID, HASH_KEY, NOW + minutes * MINUTE - 1)).toBeNull()
    expect(t.hashCache.lookUp).toHaveBeenCalledTimes(1)
    expect(await hashReportsUrl(t.deps)).not.toBeNull()

    await updateHashCacheSettings(t.deps, { isReporting: true }, NOW)
    expect(await canLookUpHashes(t.deps, NOW)).toBe(false)
    expect(await lookUpHashes(t.deps, LOOKUP_ID, HASH_KEY, NOW + minutes * MINUTE)).toEqual(ANSWER)
  })

  it('stays off when it is turned off while a look-up is being refused', async () => {
    const t = fixture({ ...BOUND, hash_cache: { isReporting: true } })
    t.hashCache.lookUp.mockImplementationOnce(async () => {
      await updateHashCacheSettings(t.deps, { isReporting: false }, NOW)
      throw new HashCacheRefusedError('reporting-off', 'off')
    })
    expect(await lookUpHashes(t.deps, LOOKUP_ID, HASH_KEY, NOW)).toBeNull()
    expect(await hashReportsUrl(t.deps)).toBeNull()
  })

  it.each([
    'lookup-id-reused',
    'validation-error',
  ])('goes on asking after %s, which is about one file', async (reason) => {
    const t = fixture()
    t.hashCache.lookUp.mockRejectedValueOnce(new HashCacheRefusedError(reason, reason))
    expect(await lookUpHashes(t.deps, LOOKUP_ID, HASH_KEY, NOW)).toBeNull()
    expect(await lookUpHashes(t.deps, LOOKUP_ID, HASH_KEY, NOW)).toEqual(ANSWER)
  })

  it('tells an outcome, lets a refusal rest and leaves an unanswered one to be sent again', async () => {
    const t = fixture()
    await reportHashOutcome(t.deps, OUTCOME)
    expect(t.hashCache.putOutcome).toHaveBeenCalledWith(KEY, ENDPOINT, OUTCOME)
    t.hashCache.putOutcome.mockRejectedValueOnce(new HashCacheRefusedError('lookup-not-found', 'unknown'))
    await expect(reportHashOutcome(t.deps, OUTCOME)).resolves.toBeUndefined()
    t.hashCache.putOutcome.mockRejectedValueOnce(new CloudUnavailableError('offline'))
    await expect(reportHashOutcome(t.deps, OUTCOME)).rejects.toThrow('offline')
  })
})
