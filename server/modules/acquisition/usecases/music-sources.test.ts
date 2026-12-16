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
  connectMusicSource,
  deleteMusicSource,
  getMusicIndex,
  listMusicSources,
  migrateMusicSources,
  moveSongAvailability,
  recordMusicSourceAnswer,
  refreshMusicSourceAvailability,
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
    indexOrigin: 'https://index.test',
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
    musicIndex: { url: 'https://index.test' },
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

          open: (credentials: unknown) => {
            opened.push(credentials)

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
      ['profiles-only', { id: 'profiles-only', capabilities: ['profiles'] }],
    ]),
  } as unknown as Deps
  return { deps, update, opened, save, clear, availability, siteSettings }
}

describe('music sources', () => {
  it('offers the services that download songs with an account, and lists sources with their health', async () => {
    const f = fixture(await sourceRecord({ healthCheckedAt: Date.parse('2026-12-04T01:00:00.000Z') }))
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

  it('does not list a source of a service Airtrove no longer offers [spec: music/get/retired-source-hidden]', async () => {
    const f = fixture(await sourceRecord({ platform: 'retired' }))
    expect(await listMusicSources(f.deps)).toEqual([])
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
    expect(healthy.opened).toEqual([{ externalAccountId: '7' }])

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

    expect(f.opened).toEqual([{ externalAccountId: '7' }])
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

describe('music index cutover [spec: music/index/transfer]', () => {
  const profile = { externalAccountId: '7', displayName: 'Listener', avatarUrl: null }
  const remote = { id: 'netease', name: 'NetEase', connected: true, profile }
  const url = 'https://index.test'
  function setup(source: MusicSourceRecord | null, live: ConnectedMusicAccount | null = profile) {
    const f = fixture(
      source,
      { account: async () => live },
      { music_source_proxies: { netease: 'http://proxy.test:1234' } },
    )
    const sources = vi.fn<Deps['musicIndex']['sources']>(async () => [remote])
    const importAccount = vi.fn(async () => profile)
    f.deps.musicIndex = { url, configured: true, sources, importAccount, search: vi.fn() }
    const save = vi.fn(async (input: Parameters<Deps['musicSourcesRepo']['save']>[0]) => sourceRecord(input))
    f.deps.musicSourcesRepo.save = save
    return { ...f, sources, importAccount, save }
  }
  it('imports once with the existing proxy, verifies the live identity, and retains the encrypted original', async () => {
    const source = await sourceRecord({ indexOrigin: null, enabled: false, priority: 9 })
    const f = setup(source)
    expect(await checkMusicSourceHealth(f.deps, env, source.id)).toMatchObject({
      status: 'error',
      message: 'Account transfer to the music index is pending.',
      checkedAt: expect.any(String),
    })
    expect(f.update).not.toHaveBeenCalled()
    f.sources.mockResolvedValue([{ ...remote, connected: false, profile: null }])
    await migrateMusicSources(f.deps, env)
    expect(f.importAccount).toHaveBeenCalledWith('netease', ['MUSIC_U=paid-account'], 'http://proxy.test:1234')
    expect(f.opened).toEqual([{ externalAccountId: '7' }])
    expect(f.update).toHaveBeenCalledWith(
      source.id,
      expect.objectContaining({ indexOrigin: url, status: 'connected' }),
      expect.any(Number),
      source.credentialsEncrypted,
    )
    const patch = f.update.mock.calls[0]?.[1]
    Object.assign(source, patch)
    expect(source).toMatchObject({ enabled: false, priority: 9 })
    expect(patch).not.toHaveProperty('credentialsEncrypted')
    await migrateMusicSources(f.deps, env)
    expect(f.importAccount).toHaveBeenCalledOnce()
    expect(f.update).toHaveBeenCalledOnce()
  })
  it('resumes after remote success without opening the backup, but rejects a conflicting identity', async () => {
    const source = await sourceRecord({ indexOrigin: null, credentialsEncrypted: 'unreadable' })
    const f = setup(source)
    await expect(connectMusicSource(f.deps, env, 'netease')).resolves.toMatchObject({ externalAccountId: '7' })
    expect(f.importAccount).not.toHaveBeenCalled()
    f.sources.mockResolvedValue([{ ...remote, profile: { ...profile, externalAccountId: '8' } }])
    await expect(connectMusicSource(f.deps, env, 'netease')).rejects.toThrow('verify')
    expect(f.update).toHaveBeenCalledOnce()
    expect(f.importAccount).not.toHaveBeenCalled()
  })
  it('never cuts over on a failed live check, corrupt ciphertext or concurrent change', async () => {
    const source = await sourceRecord({ indexOrigin: null })
    const f = setup(source, null)
    await migrateMusicSources(f.deps, env)
    expect(f.update.mock.calls[0]?.[1]).toMatchObject({ status: 'error' })
    expect(f.update.mock.calls[0]?.[1]).toMatchObject({ indexOrigin: null })
    f.sources.mockResolvedValue([{ ...remote, connected: false, profile: null }])
    source.credentialsEncrypted = 'bad'
    await migrateMusicSources(f.deps, env)
    expect(f.importAccount).not.toHaveBeenCalled()
    expect(f.update.mock.calls[1]?.[1].healthMessage).toBe('Music index transfer failed. Airtrove will retry.')
    await expect(connectMusicSource(f.deps, env, 'netease')).rejects.toThrow(
      'Music index transfer failed. Airtrove will retry.',
    )
    const race = setup(source)
    race.update.mockResolvedValue(null)
    await expect(connectMusicSource(race.deps, env, 'netease')).rejects.toThrow('verify')
  })
  it('shows only non-sensitive index status and connects a newly managed account', async () => {
    const f = setup(null)
    expect(await getMusicIndex(f.deps)).toEqual({
      url,
      status: 'connected',
      sources: [{ id: 'netease', name: 'NetEase', connected: true }],
    })
    const connected = await connectMusicSource(f.deps, env, 'netease')
    expect(connected.externalAccountId).toBe('7')
    expect(connected).not.toHaveProperty('credentialsEncrypted')
    expect(f.clear).toHaveBeenCalledWith(connected.id)
    expect(f.save.mock.calls[0]?.[0].indexOrigin).toBe(url)
    f.sources.mockRejectedValue(new Error('sensitive'))
    expect(await getMusicIndex(f.deps)).toEqual({ url, status: 'error', sources: [] })
    f.deps.musicIndex.configured = false
    expect(await getMusicIndex(f.deps)).toEqual({ url, status: 'unconfigured', sources: [] })
    await migrateMusicSources(f.deps, env)
    await expect(connectMusicSource(f.deps, env, 'netease')).rejects.toThrow('configuration')
  })
  it('refuses to replace a source with another account and cannot attach an unverified one', async () => {
    const f = setup(await sourceRecord({ externalAccountId: '8' }))
    await expect(connectMusicSource(f.deps, env, 'netease')).rejects.toThrow('connected account')
    expect(f.save).not.toHaveBeenCalled()
    await expect(connectMusicSource(setup(null, null).deps, env, 'netease')).rejects.toThrow('account')
    const current = await sourceRecord()
    const same = setup(current)
    await connectMusicSource(same.deps, env, 'netease')
    expect(same.save.mock.calls[0]?.[0].credentialsEncrypted).toBe(current.credentialsEncrypted)
  })
  it('does not touch an unconfigured index, transferred, retired or signed-out accounts', async () => {
    const source = await sourceRecord({ indexOrigin: null })
    const f = setup(source)
    for (const overrides of [
      { configured: false, url },
      { configured: true, url: null },
    ]) {
      Object.assign(f.deps.musicIndex, overrides)
      await migrateMusicSources(f.deps, env)
      await expect(connectMusicSource(f.deps, env, 'netease')).rejects.toThrow('configuration')
    }
    Object.assign(f.deps.musicIndex, { configured: true, url })
    f.deps.musicSourcesRepo.list = async () => [
      await sourceRecord(),
      { ...source, platform: 'retired' },
      { ...source, status: 'reauth_required' },
    ]
    await migrateMusicSources(f.deps, env)
    expect(f.update).not.toHaveBeenCalled()
    expect(f.sources).not.toHaveBeenCalled()
    expect(f.opened).toEqual([])
  })
  it('requires a matching source, profile and current account before switching', async () => {
    const source = await sourceRecord({ indexOrigin: null })
    const f = setup(source, { ...profile, externalAccountId: 'other' })
    f.sources.mockResolvedValue([{ ...remote, id: 'other' }])
    await expect(connectMusicSource(f.deps, env, 'netease')).rejects.toThrow(
      'This platform is missing from the music index.',
    )
    for (const answer of [[{ ...remote, profile: null }], [remote]]) {
      f.sources.mockResolvedValue(answer)
      await expect(connectMusicSource(f.deps, env, 'netease')).rejects.toThrow('verify')
    }
    expect(f.opened).toEqual([{ externalAccountId: '7' }])
    source.externalAccountId = ''
    await migrateMusicSources(f.deps, env)
    expect(f.sources).toHaveBeenCalledTimes(3)
    expect(f.update).toHaveBeenCalledExactlyOnceWith(
      source.id,
      {
        indexOrigin: null,
        status: 'error',
        healthCheckedAt: expect.any(Number),
        healthMessage: 'Could not verify the original account at the music index. Check the account there.',
      },
      expect.any(Number),
      source.credentialsEncrypted,
    )
  })
  it('preserves the old picture if absent and imports without a proxy', async () => {
    const source = await sourceRecord({ indexOrigin: null, avatarUrl: 'https://img.test/old.jpg' })
    const f = setup(source)
    f.deps.siteSettings = createMemorySiteSettings()
    f.sources.mockResolvedValue([
      { ...remote, id: 'other' },
      { ...remote, profile: null, connected: false },
    ])
    const result = await connectMusicSource(f.deps, env, 'netease')
    expect(result.avatarUrl).toBe(source.avatarUrl)
    expect(f.importAccount).toHaveBeenCalledWith('netease', ['MUSIC_U=paid-account'], undefined)
    expect(f.update).toHaveBeenCalledExactlyOnceWith(
      source.id,
      {
        indexOrigin: url,
        status: 'connected',
        displayName: 'Listener',
        avatarUrl: source.avatarUrl,
        healthMessage: null,
        healthCheckedAt: expect.any(Number),
      },
      expect.any(Number),
      source.credentialsEncrypted,
    )
  })
  it('requires the selected service to be connected and passes its identity to the session', async () => {
    const f = setup(null)
    f.sources.mockResolvedValue([
      { ...remote, id: 'other' },
      { ...remote, connected: false },
    ])
    await expect(connectMusicSource(f.deps, env, 'netease')).rejects.toThrow('connected account')
    expect(f.opened).toEqual([])
    f.sources.mockResolvedValue([remote])
    const result = await connectMusicSource(f.deps, env, 'netease')
    expect(result.id).toMatch(/^[a-f0-9-]{36}$/)
    expect(f.opened).toEqual([{ externalAccountId: '7' }])
  })
  it('never opens a legacy, retired or differently bound account for audio', async () => {
    for (const indexOrigin of [null, 'https://another.test']) {
      const f = setup(await sourceRecord({ indexOrigin }))
      if (!indexOrigin) f.deps.musicIndex.url = null
      await refreshMusicSourceAvailability(f.deps, env, 'netease')
      expect(f.opened).toEqual([])
    }
    const f = setup(await sourceRecord({ platform: 'retired' }))
    expect(await checkMusicSourceHealth(f.deps, env, 'source-1')).toMatchObject({ status: 'reauth_required' })
    expect(f.opened).toEqual([])
  })
})
