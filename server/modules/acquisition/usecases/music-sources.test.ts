import type { Env } from '@server/env'
import { encryptConnectorCredentials } from '@server/modules/platform/domain/connector-credentials'
import { createMemorySiteSettings } from '@server/modules/platform/testing'
import { memorySongAvailability, memorySongs } from '@server/test-support/memory-music'
import type { SiteSettingValues } from '@shared/settings'
import { describe, expect, it, vi } from 'vitest'
import type { ConnectedMusicAccount, MusicSourceRecord, MusicTrackAvailabilityCheckResult } from '../ports'
import type { Deps } from './deps'
import {
  checkMusicSourceHealth,
  deleteMusicSource,
  getMusicSourceProxy,
  listMusicSourcePlatforms,
  listMusicSources,
  moveSongAvailability,
  recordMusicSourceAnswer,
  refreshMusicSourceAvailability,
  setMusicSourceProxy,
  updateMusicSource,
} from './music-sources'

const secret = 'music-sources-test-secret-at-least-32-characters'
const env = { connectorCredentialsSecret: secret } as Env

async function sourceRecord(overrides: Partial<MusicSourceRecord> = {}): Promise<MusicSourceRecord> {
  return {
    id: 'source-1',
    platform: 'netease',
    externalAccountId: '7',
    displayName: 'Household VIP',
    avatarUrl: null,
    credentialsEncrypted: await encryptConnectorCredentials(secret, ['MUSIC_U=paid-account']),
    status: 'connected',
    enabled: true,
    priority: 1,
    healthMessage: null,
    healthCheckedAt: null,
    createdAt: Date.parse('2026-12-04T00:00:00.000Z'),
    updatedAt: Date.parse('2026-12-04T00:00:00.000Z'),
    ...overrides,
  }
}

function fixture(
  source: MusicSourceRecord | null,
  session: {
    account?: () => Promise<ConnectedMusicAccount | null>
    membershipExpired?: () => Promise<boolean>
    checkTrackAvailability?: (ids: string[]) => Promise<MusicTrackAvailabilityCheckResult>
  } = {},
  settings: Partial<SiteSettingValues> = {},
) {
  const opened: unknown[] = []
  const connections: unknown[] = []
  const siteSettings = createMemorySiteSettings(settings)
  const update = vi.fn(
    async (_id: string, patch: Partial<MusicSourceRecord>, _now: number, _expectedCredentials?: string) =>
      source ? { ...source, ...patch } : null,
  )
  const songs = memorySongs(
    ['t1', 't2', 'unlisted'].map((id) => ({ id, provider: 'netease', externalId: `remote-${id}`, title: id })),
  )
  songs.listed.add('t1')
  songs.listed.add('t2')
  const availability = memorySongAvailability()
  const save = vi.spyOn(availability.repo, 'save')
  const clear = vi.spyOn(availability.repo, 'clear')
  const deps = {
    musicSourcesRepo: {
      list: async () => (source ? [source] : []),
      get: async () => source,
      findByPlatform: async () => source,
      update,
      delete: vi.fn(async () => Boolean(source)),
    },
    songsRepo: songs.repo,
    listedSongsRepo: songs.listedRepo,
    songAvailabilityRepo: availability.repo,
    siteSettings,
    musicPlatforms: new Map([
      [
        'netease',
        {
          id: 'netease',
          capabilities: ['profiles', 'download'],
          accountAuth: { modes: ['qr', 'sms'] },
          acceptsProxy: true,
          open: (credentials: unknown, connection: unknown) => {
            opened.push(credentials)
            connections.push(connection)
            return {
              account:
                session.account ??
                (async () => ({ externalAccountId: '7', displayName: 'Household VIP', avatarUrl: null })),
              membershipExpired: session.membershipExpired,
              checkTrackAvailability: session.checkTrackAvailability ?? vi.fn(),
            }
          },
        },
      ],
      ['profiles-only', { id: 'profiles-only', capabilities: ['profiles'], accountAuth: { modes: ['qr'] } }],
    ]),
  } as unknown as Deps
  return { deps, update, opened, connections, save, clear, availability, siteSettings }
}

describe('music sources', () => {
  it('offers the services that download songs with an account, and lists sources with their health', async () => {
    const f = fixture(await sourceRecord({ healthCheckedAt: Date.parse('2026-12-04T01:00:00.000Z') }))
    expect(listMusicSourcePlatforms(f.deps)).toEqual([{ platform: 'netease', authModes: ['qr', 'sms'] }])
    const [listed] = await listMusicSources(f.deps)
    expect(listed).toEqual({
      id: 'source-1',
      platform: 'netease',
      externalAccountId: '7',
      displayName: 'Household VIP',
      avatarUrl: null,
      status: 'connected',
      enabled: true,
      priority: 1,
      healthMessage: null,
      healthCheckedAt: '2026-12-04T01:00:00.000Z',
      createdAt: '2026-12-04T00:00:00.000Z',
      updatedAt: '2026-12-04T00:00:00.000Z',
    })
    expect(JSON.stringify(listed)).not.toContain('v1.')
  })

  it('turns a source off, reorders it and removes it, and answers not found for an unknown one', async () => {
    const f = fixture(await sourceRecord())
    expect(await updateMusicSource(f.deps, 'source-1', { enabled: false, priority: 3 })).toMatchObject({
      enabled: false,
      priority: 3,
    })
    expect(f.update).toHaveBeenCalledWith('source-1', { enabled: false, priority: 3 }, expect.any(Number))
    await deleteMusicSource(f.deps, 'source-1')
    expect(f.clear).toHaveBeenCalledWith('source-1')

    const none = fixture(null)
    await expect(updateMusicSource(none.deps, 'missing', { enabled: true })).rejects.toThrow('not found')
    await expect(deleteMusicSource(none.deps, 'missing')).rejects.toThrow('not found')
  })

  it('checks that the sign-in still works, and says when it must be signed in again', async () => {
    const healthy = fixture(await sourceRecord())
    expect(await checkMusicSourceHealth(healthy.deps, env, 'source-1')).toMatchObject({
      status: 'connected',
      message: null,
    })
    expect(healthy.opened).toEqual([['MUSIC_U=paid-account']])

    const signedOut = fixture(await sourceRecord(), { account: async () => null })
    expect(await checkMusicSourceHealth(signedOut.deps, env, 'source-1')).toMatchObject({
      status: 'reauth_required',
    })
    expect(signedOut.update).toHaveBeenCalledWith(
      'source-1',
      expect.objectContaining({ status: 'reauth_required', healthCheckedAt: expect.any(Number) }),
      expect.any(Number),
      expect.any(String),
    )

    const unreachable = fixture(await sourceRecord(), {
      account: async () => {
        throw new Error('Netease request failed: 503')
      },
    })
    expect(await checkMusicSourceHealth(unreachable.deps, env, 'source-1')).toMatchObject({
      status: 'error',
      message: 'Netease request failed: 503',
    })

    await expect(checkMusicSourceHealth(fixture(null).deps, env, 'missing')).rejects.toThrow('not found')
  })

  it('refreshes the displayed account profile [spec: music/get/source-account-profile]', async () => {
    const source = await sourceRecord()
    const profile = {
      externalAccountId: source.externalAccountId,
      displayName: 'Listener',
      avatarUrl: 'https://img.test/avatar',
    }
    const f = fixture(source, { account: async () => profile })
    await checkMusicSourceHealth(f.deps, env, source.id)
    expect(f.update.mock.calls[0]?.[1]).toMatchObject({
      displayName: profile.displayName,
      avatarUrl: profile.avatarUrl,
      status: 'connected',
    })
    expect(f.update.mock.calls[0]?.[3]).toBe(source.credentialsEncrypted)

    const withoutAvatar = fixture(
      { ...source, avatarUrl: profile.avatarUrl },
      {
        account: async () => ({ ...profile, avatarUrl: null }),
      },
    )
    await checkMusicSourceHealth(withoutAvatar.deps, env, source.id)
    expect(withoutAvatar.update.mock.calls[0]?.[1].avatarUrl).toBe(profile.avatarUrl)

    const differentAccount = fixture(source, { account: async () => ({ ...profile, externalAccountId: '99' }) })
    await checkMusicSourceHealth(differentAccount.deps, env, source.id)
    expect(differentAccount.update.mock.calls[0]?.[1]).not.toHaveProperty('displayName')
  })
})

describe('instance-wide availability [spec: music/get/source-availability]', () => {
  it('shows an expired membership on the source when signed-in playback is refused [spec: music/get/source-membership-health]', async () => {
    const f = fixture(await sourceRecord(), {
      membershipExpired: async () => true,
      checkTrackAvailability: async () => ({
        results: new Map([
          [
            'remote-t1',
            {
              status: 'unavailable',
              reason: 'membership_required',
              providerCode: '404',
              providerDetails: { membershipExpired: true },
            },
          ],
        ]),
        interrupted: null,
      }),
    })
    expect(await checkMusicSourceHealth(f.deps, env, 'source-1')).toMatchObject({
      status: 'error',
      message: expect.stringContaining('membership has expired'),
    })
    f.update.mockClear()
    await refreshMusicSourceAvailability(f.deps, env, 'netease')
    expect(f.update).toHaveBeenCalledExactlyOnceWith(
      'source-1',
      expect.objectContaining({
        status: 'error',
        healthMessage: expect.stringContaining('membership has expired'),
      }),
      expect.any(Number),
    )
  })

  it('shows a refusal of songs on a signed-in source until a song is served again [spec: music/get/source-refusal-health]', async () => {
    const refusal = 'Kugou asks for a human verification check before it serves songs to this account.'
    const source = await sourceRecord()
    let answer: MusicTrackAvailabilityCheckResult = {
      results: new Map(),
      interrupted: { reason: 'risk_control', providerCode: '30020', message: refusal },
    }
    const f = fixture(source, { checkTrackAvailability: async () => answer })
    await refreshMusicSourceAvailability(f.deps, env, 'netease')
    expect(f.update).toHaveBeenCalledExactlyOnceWith(
      'source-1',
      expect.objectContaining({ status: 'error', healthMessage: expect.stringContaining(refusal) }),
      expect.any(Number),
    )
    expect((await f.availability.repo.forItems('source-1', ['t1'])).get('t1')).toMatchObject({
      status: 'unknown',
      reason: 'risk_control',
      providerCode: '30020',
    })

    f.update.mockClear()
    expect(await checkMusicSourceHealth(f.deps, env, 'source-1')).toMatchObject({
      status: 'error',
      message: expect.stringContaining(refusal),
    })

    f.update.mockClear()
    await f.availability.repo.clear('source-1')
    answer = {
      results: new Map([
        ['remote-t1', { status: 'available', reason: null, providerCode: '200', providerDetails: {} }],
      ]),
      interrupted: null,
    }
    await refreshMusicSourceAvailability(f.deps, env, 'netease')
    expect(f.update).toHaveBeenCalledExactlyOnceWith(
      'source-1',
      expect.objectContaining({ status: 'connected', healthMessage: null }),
      expect.any(Number),
    )
    f.update.mockClear()
    expect(await checkMusicSourceHealth(f.deps, env, 'source-1')).toMatchObject({ status: 'connected', message: null })
  })

  it("checks every member's synced songs once, with the source's account", async () => {
    const check = vi.fn(async (ids: string[]) => ({
      results: new Map(
        ids.map((id) => [id, { status: 'available' as const, reason: null, providerCode: '200', providerDetails: {} }]),
      ),
      interrupted: null,
    }))
    const f = fixture(await sourceRecord(), { checkTrackAvailability: check })
    await refreshMusicSourceAvailability(f.deps, env, 'netease')

    expect(f.opened).toEqual([['MUSIC_U=paid-account']])
    expect(check).toHaveBeenCalledWith(['remote-t1', 'remote-t2'])
    expect(f.save).toHaveBeenCalledWith('source-1', [
      expect.objectContaining({ itemId: 't1', status: 'available' }),
      expect.objectContaining({ itemId: 't2', status: 'available' }),
    ])

    check.mockClear()
    await refreshMusicSourceAvailability(f.deps, env, 'netease')
    expect(check).not.toHaveBeenCalled()
  })

  it('skips a source that must be signed in again or is off, and marks one the service signs out', async () => {
    for (const overrides of [{ status: 'reauth_required' as const }, { enabled: false }]) {
      const check = vi.fn()
      const f = fixture(await sourceRecord(overrides), { checkTrackAvailability: check })
      await refreshMusicSourceAvailability(f.deps, env, 'netease')
      expect(check).not.toHaveBeenCalled()
      expect(f.save).not.toHaveBeenCalled()
    }
    await refreshMusicSourceAvailability(fixture(null).deps, env, 'netease')

    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const f = fixture(await sourceRecord(), {
      checkTrackAvailability: async () => ({
        results: new Map(),
        interrupted: { reason: 'authentication_required', providerCode: '401', message: 'Sign in again.' },
      }),
    })
    await refreshMusicSourceAvailability(f.deps, env, 'netease')
    expect(f.save).toHaveBeenCalledWith('source-1', [
      expect.objectContaining({ itemId: 't1', status: 'unknown', reason: 'authentication_required' }),
      expect.objectContaining({ itemId: 't2', status: 'unknown', reason: 'authentication_required' }),
    ])
    expect(f.update).toHaveBeenCalledWith(
      'source-1',
      expect.objectContaining({ status: 'reauth_required', healthMessage: expect.stringContaining('Sign in') }),
      expect.any(Number),
    )
  })
})

describe('account refusals [spec: music/get/qq-music-source]', () => {
  const refused = (accountRefusal: string, reason: 'membership_required' | 'region_restricted') => ({
    status: 'unavailable' as const,
    reason,
    providerCode: '104003',
    providerDetails: { paid: true, accountRefusal },
  })

  it('shows on the source that the service refuses the account, and keeps it through a connection check', async () => {
    const f = fixture(await sourceRecord(), {
      checkTrackAvailability: async () => ({
        results: new Map([
          ['remote-t1', refused('membership', 'membership_required')],
          ['remote-t2', refused('region', 'region_restricted')],
        ]),
        interrupted: null,
      }),
    })
    await refreshMusicSourceAvailability(f.deps, env, 'netease')
    expect(f.update).toHaveBeenCalledExactlyOnceWith(
      'source-1',
      { healthMessage: expect.stringContaining('even free ones'), healthCheckedAt: expect.any(Number) },
      expect.any(Number),
    )

    const noted = fixture(await sourceRecord({ healthMessage: f.update.mock.calls[0]?.[1].healthMessage }))
    expect(await checkMusicSourceHealth(noted.deps, env, 'source-1')).toMatchObject({
      status: 'connected',
      message: expect.stringContaining('even free ones'),
    })
  })

  it('says the account lacks a membership unless a wider refusal or an expiry already explains it', async () => {
    const f = fixture(await sourceRecord())
    await recordMusicSourceAnswer(f.deps, await sourceRecord(), refused('membership', 'membership_required'))
    expect(f.update).toHaveBeenCalledExactlyOnceWith(
      'source-1',
      { healthMessage: expect.stringContaining('no membership'), healthCheckedAt: expect.any(Number) },
      expect.any(Number),
    )
    const shown = f.update.mock.calls[0]?.[1].healthMessage ?? null
    f.update.mockClear()
    for (const healthMessage of [shown, 'The music source membership has expired. Renew it to fetch member tracks.']) {
      await recordMusicSourceAnswer(
        f.deps,
        await sourceRecord({ healthMessage }),
        refused('membership', 'membership_required'),
      )
    }
    await recordMusicSourceAnswer(f.deps, await sourceRecord(), { ...refused('other', 'membership_required') })
    expect(f.update).not.toHaveBeenCalled()
  })
})

describe('moveSongAvailability [spec: music/playlists/one-song]', () => {
  it('moves a merged song’s source answers to the song it became, safely twice', async () => {
    const moveItem = vi.fn(async (_from: string, _to: string, _now: number) => undefined)
    const deps = { songAvailabilityRepo: { moveItem } } as unknown as Pick<Deps, 'songAvailabilityRepo'>
    await moveSongAvailability(deps, { fromItemId: 'platform', toItemId: 'song' })
    await moveSongAvailability(deps, { fromItemId: 'platform', toItemId: 'song' })
    expect(moveItem.mock.calls.map(([from, to]) => [from, to])).toEqual([
      ['platform', 'song'],
      ['platform', 'song'],
    ])
  })
})

describe('music source proxy [spec: music/get/qq-music-source]', () => {
  const region =
    'The service refuses to play songs to the account from this server, even free ones, so this source fetches none. A proxy in mainland China lets it through.'

  it("sends a source's requests through the proxy set on it, shows it without its password, and retries refused songs", async () => {
    const f = fixture(
      await sourceRecord({ healthMessage: region }),
      {},
      { music_source_proxies: { kugou: 'http://other:8080' } },
    )
    expect(await getMusicSourceProxy(f.deps, 'source-1')).toEqual({ supported: true, url: null, authenticated: false })

    expect(await setMusicSourceProxy(f.deps, 'source-1', ' socks5://listener:s%40cret@203.0.113.9:1080 ')).toEqual({
      supported: true,
      url: 'socks5://203.0.113.9:1080',
      authenticated: true,
    })
    expect(await f.siteSettings.get('music_source_proxies')).toEqual({
      kugou: 'http://other:8080',
      netease: 'socks5://listener:s%40cret@203.0.113.9:1080',
    })
    expect(f.clear).toHaveBeenCalledWith('source-1')
    expect(f.update).toHaveBeenCalledWith(
      'source-1',
      { healthMessage: null, healthCheckedAt: expect.any(Number) },
      expect.any(Number),
    )

    await checkMusicSourceHealth(f.deps, env, 'source-1')
    expect(f.connections.at(-1)).toEqual({
      proxy: { protocol: 'socks5', hostname: '203.0.113.9', port: 1080, username: 'listener', password: 's@cret' },
    })

    expect(await setMusicSourceProxy(f.deps, 'source-1', null)).toEqual({
      supported: true,
      url: null,
      authenticated: false,
    })
    await checkMusicSourceHealth(f.deps, env, 'source-1')
    expect(f.connections.at(-1)).toEqual({ proxy: null })
    expect(await f.siteSettings.get('music_source_proxies')).toEqual({ kugou: 'http://other:8080' })
  })

  it('refuses a proxy the service cannot use or an address that is not a proxy, and forgets it with the source', async () => {
    const f = fixture(await sourceRecord())
    await expect(setMusicSourceProxy(f.deps, 'source-1', 'https://203.0.113.9')).rejects.toThrow('http:// or socks5://')
    const other = fixture(await sourceRecord({ platform: 'profiles-only' }))
    await expect(setMusicSourceProxy(other.deps, 'source-1', 'http://203.0.113.9:8080')).rejects.toThrow(
      'does not support a proxy',
    )
    expect(await getMusicSourceProxy(other.deps, 'source-1')).toMatchObject({ supported: false })

    await setMusicSourceProxy(f.deps, 'source-1', 'http://203.0.113.9')
    expect(await getMusicSourceProxy(f.deps, 'source-1')).toEqual({
      supported: true,
      url: 'http://203.0.113.9:80',
      authenticated: false,
    })
    await deleteMusicSource(f.deps, 'source-1')
    expect(await f.siteSettings.get('music_source_proxies')).toBeNull()
  })
})
