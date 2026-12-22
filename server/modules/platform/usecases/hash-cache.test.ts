import { registrationWith } from '@server/test-support/site-settings'
import type { SiteSettingValues } from '@shared/settings'
import { describe, expect, it, vi } from 'vitest'
import { CloudUnavailableError } from '../ports'
import { createMemorySiteSettings } from '../testing'
import {
  HashCacheAccountRequiredError,
  hashReportsUrl,
  permitHashReports,
  readHashCacheSettings,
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

function fixture(initial: Partial<SiteSettingValues> = BOUND) {
  const hashCache = {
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
