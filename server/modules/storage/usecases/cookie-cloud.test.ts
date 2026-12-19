import { createMemorySiteSettings } from '@server/modules/platform'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { CookieCloudError } from '../ports'
import {
  deleteCookieCloud,
  getCookieCloudSummary,
  resetCookieCloudRefreshCooldownForTest,
  resolveCookieCloudCredential,
  syncCookieCloud,
} from './cookie-cloud'

describe('cookie-cloud usecases', () => {
  beforeEach(() => {
    resetCookieCloudRefreshCooldownForTest()
  })

  it('syncs, summarizes without leaking secrets, refreshes on demand, and deletes CookieCloud config', async () => {
    const siteSettings = createMemorySiteSettings()
    const fetchSessions = vi
      .fn()
      .mockResolvedValueOnce({
        syncedAt: 1000,
        drives: { quark: { cookie: '__pus=one', updatedAt: 1000 }, '123pan': { token: 'tok-1', updatedAt: 1000 } },
      })
      .mockResolvedValueOnce({
        syncedAt: 20_000,
        drives: { quark: { cookie: '__pus=two', updatedAt: 20_000 }, uc: { cookie: '__pus=uc', updatedAt: 20_000 } },
      })
    const deps = { siteSettings, cookieCloud: { fetchSessions } }

    expect(await getCookieCloudSummary(deps)).toEqual({
      configured: false,
      endpoint: null,
      uuid: null,
      syncedAt: null,
      drives: [],
    })

    const saved = await syncCookieCloud(
      deps,
      { endpoint: 'https://cc.example.com/', uuid: 'u-1', password: 'secret-password' },
      1000,
    )
    expect(saved).toEqual({
      configured: true,
      endpoint: 'https://cc.example.com',
      uuid: 'u-1',
      syncedAt: 1000,
      drives: ['quark', '123pan'],
    })
    expect(JSON.stringify(saved)).not.toContain('secret-password')
    expect(JSON.stringify(saved)).not.toContain('__pus=one')

    expect(await resolveCookieCloudCredential(deps, 'quark', { now: 1500 })).toBe('__pus=one')
    expect(await resolveCookieCloudCredential(deps, '123pan', { now: 1500 })).toBe('tok-1')
    expect(fetchSessions).toHaveBeenCalledTimes(1)

    expect(await resolveCookieCloudCredential(deps, 'uc', { now: 20_000 })).toBe('__pus=uc')
    expect(fetchSessions).toHaveBeenCalledTimes(2)

    await deleteCookieCloud(deps, 30_000)
    expect(await getCookieCloudSummary(deps)).toEqual({
      configured: false,
      endpoint: null,
      uuid: null,
      syncedAt: null,
      drives: [],
    })
  })

  it('re-syncs with saved credentials when sync input is empty and rejects incomplete initial config', async () => {
    const siteSettings = createMemorySiteSettings()
    const fetchSessions = vi.fn().mockResolvedValue({
      syncedAt: 5000,
      drives: { tianyi: { cookie: 'COOKIE_LOGIN_USER=a', updatedAt: 5000 } },
    })
    const deps = { siteSettings, cookieCloud: { fetchSessions } }

    await expect(syncCookieCloud(deps, {})).rejects.toThrow(CookieCloudError)
    await syncCookieCloud(deps, { endpoint: 'https://cc.example.com', uuid: 'u-1', password: 'pw' }, 5000)
    const resynced = await syncCookieCloud(deps, {}, 6000)
    expect(resynced.drives).toEqual(['tianyi'])
    expect(fetchSessions).toHaveBeenCalledTimes(2)
  })
})
