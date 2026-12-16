import type { Env } from '@server/env'
import { MetadataBusyError, ResourceConflictError, StaleWriteError } from '@server/kernel/errors'
import { createMemoryUserSettings } from '@server/modules/identity/testing'
import { metadataCooldownGate, whileMetadataIdle } from '@server/modules/metadata'
import { inboxDeps } from '@server/modules/notifications/testing'
import { createMemorySiteSettings, enqueueJob, type JobHandlers, recoverJobs, runJob } from '@server/modules/platform'
import { encryptConnectorCredentials } from '@server/modules/platform/domain/connector-credentials'
import { createMemoryJobQueue, createMemoryJobsRepo, createMemoryLeases } from '@server/modules/platform/testing'
import {
  memoryCoverCollage,
  memoryPlaylists,
  memorySongAvailability,
  memorySongs,
} from '@server/test-support/memory-music'
import type { ConnectorPlaylist } from '@shared/types/subscriptions'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ConnectorRecord } from '../ports'
import {
  connectorRecord,
  createMemoryConnectorsRepo,
  createMemorySubscriptionsRepo,
  subscriptionRecord,
} from '../testing'
import {
  ConnectorPolicyUnsupportedError,
  ConnectorSyncIdempotencyConflictError,
  ConnectorSyncQueueError,
  connectorPolicy,
  deleteConnector,
  enqueueConnectorSync,
  getConnectorPlaylistSelection,
  getConnectorSyncJob,
  listConnectorPlaylists,
  listConnectors,
  runConnectorSyncJob,
  saveConnectorPlaylistSelection,
  saveDoubanConnector,
  syncConnector,
  syncEnabledConnectors,
  updateConnector,
} from './connectors'
import type { Deps } from './deps'
import { type CheckOutcome, checkSubscription } from './subscription-check'

vi.mock('./subscription-check', () => ({ checkSubscription: vi.fn() }))

const OUTCOME: CheckOutcome = {
  scanned: 3,
  added: 2,
  saved: 1,
  watched: 1,
  requested: 0,
  unmatched: 1,
  pending: 0,
  held: 0,
  remaining: 0,
  more: false,
}

const DOUBAN: ConnectorRecord = connectorRecord({
  id: 'connector-1',
  userId: 'user-1',
  kind: 'douban',
  externalAccountId: 'profile-1',
  displayName: 'profile-1',
  createdAt: '2026-06-01T00:00:00.000Z',
  updatedAt: '2026-06-01T00:00:00.000Z',
})

beforeEach(() => {
  vi.mocked(checkSubscription).mockReset()
  vi.mocked(checkSubscription).mockResolvedValue(OUTCOME)
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.useRealTimers()
})

const env = {} as Env

function neteasePlatform(
  input: { auth?: Record<string, unknown>; session?: Record<string, unknown>; opened?: unknown[] } = {},
) {
  return {
    id: 'netease',
    capabilities: ['profiles', 'download'],

    open: (credentials: unknown) => {
      input.opened?.push(credentials)
      return input.session ?? {}
    },
  }
}

function offered(externalId: string, title = `Playlist ${externalId}`): ConnectorPlaylist {
  return {
    id: `id-${externalId}`,
    externalId,
    title,
    description: null,
    coverUrl: null,
    ownerName: 'Music Fan',
    trackCount: 35,
    remoteUpdatedAt: null,
  }
}

function fixture(connectors: ConnectorRecord[] = [DOUBAN], extra: Record<string, unknown> = {}) {
  const connectorsRepo = createMemoryConnectorsRepo(connectors)
  const subscriptionsRepo = createMemorySubscriptionsRepo()
  const songs = memorySongs()
  const lists = memoryPlaylists(songs)
  const deps = {
    siteSettings: createMemorySiteSettings(),
    userSettings: createMemoryUserSettings(),
    connectorsRepo,
    subscriptionsRepo,
    songsRepo: songs.repo,
    listedSongsRepo: songs.listedRepo,
    playlistsRepo: lists.repo,
    coverCollage: memoryCoverCollage(),
    musicPlatforms: new Map([['netease', neteasePlatform()]]),
    ...extra,
  } as never as Deps
  return { deps, connectors: connectorsRepo, subscriptions: subscriptionsRepo, lists }
}

async function choose(f: ReturnType<typeof fixture>, connector: ConnectorRecord, externalId: string) {
  const list = await f.lists.repo.create({ ownerUserId: connector.userId, name: `Playlist ${externalId}`, itemIds: [] })
  return f.subscriptions.subscribe(
    subscriptionRecord({
      userId: connector.userId,
      source: 'playlist',
      sourceKey: `${connector.kind}:${externalId}`,
      connectorId: connector.id,
      listId: list.id,
      action: 'mark',
      title: `Playlist ${externalId}`,
      createdAt: 1_000,
      updatedAt: 1_000,
    }),
  )
}

describe('connector settings', () => {
  it('reads the request policy from the account subscription once it has one', () => {
    expect(connectorPolicy({ kind: 'netease', settings: {} })).toBeNull()
    expect(connectorPolicy({ kind: 'douban', settings: {} })).toBe('save')
    expect(connectorPolicy({ kind: 'douban', settings: { requestPolicy: 'request' } })).toBe('request')
    expect(connectorPolicy({ kind: 'douban', settings: { requestPolicy: 'bogus' } })).toBe('save')
    expect(connectorPolicy({ kind: 'trakt', settings: { requestPolicy: 'save' } }, { action: 'request' })).toBe(
      'request',
    )
    expect(connectorPolicy({ kind: 'trakt', settings: { requestPolicy: 'request' } }, { action: 'mark' })).toBe('save')
  })

  it('saves a Douban profile with an account subscription that does what its policy says', async () => {
    const f = fixture([])
    const saved = await saveDoubanConnector(f.deps, 'user-1', {
      profileId: 'https://www.douban.com/people/some%20one/?from=x',
      enabled: true,
      requestPolicy: 'request',
    })
    expect(saved).toMatchObject({ kind: 'douban', externalAccountId: 'some one', requestPolicy: 'request' })
    expect(await f.subscriptions.find('user-1', 'account', 'douban')).toMatchObject({
      connectorId: saved.id,
      action: 'request',
    })

    await expect(
      saveDoubanConnector(f.deps, 'user-1', { profileId: 'some one', enabled: false }),
    ).resolves.toMatchObject({
      id: saved.id,
      enabled: false,
      requestPolicy: 'request',
    })
    expect(f.subscriptions.rows).toHaveLength(1)
  })

  it('changes the account subscription with the policy, and refuses a policy for a music connector', async () => {
    const netease = connectorRecord({ id: 'connector-2', userId: 'user-1', kind: 'netease' })
    const f = fixture([DOUBAN, netease])
    await expect(updateConnector(f.deps, 'user-1', DOUBAN.id, { requestPolicy: 'request' })).resolves.toMatchObject({
      requestPolicy: 'request',
    })
    expect(await f.subscriptions.find('user-1', 'account', 'douban')).toMatchObject({ action: 'request' })
    await expect(updateConnector(f.deps, 'user-1', DOUBAN.id, { requestPolicy: 'save' })).resolves.toMatchObject({
      requestPolicy: 'save',
    })
    expect(await f.subscriptions.find('user-1', 'account', 'douban')).toMatchObject({ action: 'mark' })
    await expect(updateConnector(f.deps, 'user-1', DOUBAN.id, { enabled: false })).resolves.toMatchObject({
      enabled: false,
      requestPolicy: 'save',
    })

    await expect(updateConnector(f.deps, 'user-1', netease.id, { requestPolicy: 'request' })).rejects.toBeInstanceOf(
      ConnectorPolicyUnsupportedError,
    )
    await expect(updateConnector(f.deps, 'user-1', netease.id, { enabled: false })).resolves.toMatchObject({
      enabled: false,
      requestPolicy: null,
    })
    await expect(updateConnector(f.deps, 'user-1', 'missing', { enabled: false })).resolves.toBeNull()
  })

  it('applies connector mutations against the latest record', async () => {
    const f = fixture()
    const latest = { ...DOUBAN, updatedAt: 'revision-current' }
    const updateState = vi.fn(async () => null)
    const remove = vi.fn(async () => false)
    Object.assign(f.deps.connectorsRepo, { get: async () => latest, updateState, delete: remove })

    await expect(updateConnector(f.deps, 'user-1', DOUBAN.id, { enabled: false })).rejects.toBeInstanceOf(
      StaleWriteError,
    )
    await expect(deleteConnector(f.deps, 'user-1', DOUBAN.id)).rejects.toBeInstanceOf(StaleWriteError)
    expect(updateState).toHaveBeenCalledWith('user-1', DOUBAN.id, { enabled: false }, 'revision-current')
    expect(remove).toHaveBeenCalledWith('user-1', DOUBAN.id, 'revision-current')
  })

  it('removes a connector with its subscriptions and the lists its playlists synced into', async () => {
    const netease = connectorRecord({
      id: 'connector-2',
      userId: 'user-1',
      kind: 'netease',
      playlists: [offered('remote-1')],
    })
    const f = fixture([netease])
    const chosen = await choose(f, netease, 'remote-1')
    const other = await f.subscriptions.subscribe(
      subscriptionRecord({ userId: 'user-1', source: 'artist', sourceKey: 'airmeta:artist:mb-1' }),
    )

    await expect(deleteConnector(f.deps, 'user-1', netease.id)).resolves.toBe(true)
    expect(f.subscriptions.rows.map((row) => row.id)).toEqual([other.id])
    expect(await f.lists.repo.get(chosen.listId as string)).toBeNull()
    await expect(deleteConnector(f.deps, 'user-1', netease.id)).resolves.toBe(false)
  })

  it('lists connectors with what each film account imported', async () => {
    const netease = connectorRecord({ id: 'connector-2', userId: 'user-1', kind: 'netease' })
    const trakt = connectorRecord({ id: 'connector-3', userId: 'user-1', kind: 'trakt' })
    const f = fixture([DOUBAN, netease, trakt])
    await updateConnector(f.deps, 'user-1', DOUBAN.id, { requestPolicy: 'request' })
    const account = (await f.subscriptions.find('user-1', 'account', 'douban')) as { id: string }
    await f.subscriptions.recordItems(
      account.id,
      [
        { itemId: 'a', state: 'seen' },
        { itemId: 'b', state: 'requested' },
        { itemId: 'c', state: 'watched' },
      ],
      1,
    )

    const summaries = await listConnectors(f.deps, 'user-1')
    expect(summaries.map((summary) => [summary.kind, summary.imported, summary.requestPolicy])).toEqual([
      ['douban', { saved: 2, watched: 1 }, 'request'],
      ['netease', null, null],
      ['trakt', { saved: 0, watched: 0 }, 'save'],
    ])
  })
})

describe('syncConnector', () => {
  it('reads a Douban profile through its account subscription', async () => {
    const f = fixture()

    const result = await syncConnector(f.deps, env, 'user-1', DOUBAN.id)

    expect(result).toEqual({
      capability: 'library.import',
      scanned: 3,
      imported: 2,
      saved: 1,
      watched: 1,
      unmatched: 1,
      pending: 0,
      remaining: 0,
      requested: 0,
    })
    const account = await f.subscriptions.find('user-1', 'account', 'douban')
    expect(account).toMatchObject({ connectorId: DOUBAN.id, action: 'mark', listId: null, itemId: null })
    expect(checkSubscription).toHaveBeenCalledWith(f.deps, env, account)
    expect(await f.connectors.get('user-1', DOUBAN.id)).toMatchObject({ lastResult: result, lastError: null })

    await syncConnector(f.deps, env, 'user-1', DOUBAN.id)
    expect(f.subscriptions.rows).toHaveLength(1)
    expect(vi.mocked(checkSubscription).mock.calls[1]?.[2]).toEqual(account)
  })

  it('starts over the account a removed connector of the same kind left behind', async () => {
    const f = fixture([{ ...DOUBAN, settings: { requestPolicy: 'request' } }])
    const stale = await f.subscriptions.subscribe(
      subscriptionRecord({ userId: 'user-1', source: 'account', sourceKey: 'douban', connectorId: 'gone' }),
    )

    await syncConnector(f.deps, env, 'user-1', DOUBAN.id)

    const account = await f.subscriptions.find('user-1', 'account', 'douban')
    expect(account?.id).not.toBe(stale.id)
    expect(account).toMatchObject({ connectorId: DOUBAN.id, action: 'request' })
  })

  it('records importer errors and rethrows them', async () => {
    const f = fixture()
    vi.mocked(checkSubscription).mockResolvedValue(null)

    await expect(syncConnector(f.deps, env, 'user-1', DOUBAN.id)).rejects.toBeInstanceOf(ConnectorSyncQueueError)
    expect(await f.connectors.get('user-1', DOUBAN.id)).toMatchObject({
      status: 'error',
      lastError: 'Connector synchronization failed.',
    })
  })

  it('asks Trakt to sign in again when its session expired', async () => {
    const trakt = connectorRecord({ id: 'connector-3', userId: 'user-1', kind: 'trakt' })
    const f = fixture([trakt])
    vi.mocked(checkSubscription).mockRejectedValue(new Error('Trakt session expired.'))

    await expect(syncConnector(f.deps, env, 'user-1', trakt.id)).rejects.toBeInstanceOf(ConnectorSyncQueueError)
    expect(await f.connectors.get('user-1', trakt.id)).toMatchObject({ status: 'reauth_required' })
  })

  it('tells the member once that Trakt needs signing in again [spec: notifications/connector-expired]', async () => {
    const trakt = connectorRecord({ id: 'connector-3', userId: 'user-1', kind: 'trakt', displayName: 'fan' })
    const inbox = inboxDeps()
    const f = fixture([trakt], inbox)
    vi.mocked(checkSubscription).mockRejectedValue(new Error('Trakt session expired.'))

    await expect(syncConnector(f.deps, env, 'user-1', trakt.id)).rejects.toBeInstanceOf(ConnectorSyncQueueError)
    await expect(syncConnector(f.deps, env, 'user-1', trakt.id)).rejects.toBeInstanceOf(ConnectorSyncQueueError)

    expect(inbox.inboxRepo.rows).toEqual([
      expect.objectContaining({ userId: 'user-1', event: 'connector-expired', payload: { title: 'Trakt · fan' } }),
    ])
  })

  it('lets AirMeta saying it is busy through, without marking the connector failed', async () => {
    const f = fixture()
    vi.mocked(checkSubscription).mockRejectedValue(new MetadataBusyError(60))

    await expect(syncConnector(f.deps, env, 'user-1', DOUBAN.id)).rejects.toBeInstanceOf(MetadataBusyError)
    expect(await f.connectors.get('user-1', DOUBAN.id)).toMatchObject({ status: 'connected', lastError: null })
    expect(await f.deps.siteSettings.get('metadata_busy_until')).toEqual(expect.any(Number))
  })

  it('never asks a linked profile to sign in, and says when the profile no longer exists', async () => {
    const opened: unknown[] = []
    const listPlaylists = vi.fn()
    let findProfile = async (): Promise<unknown[]> => {
      throw new Error('Netease session expired, login required')
    }
    const netease = connectorRecord({ id: 'connector-2', userId: 'user-1', kind: 'netease', externalAccountId: '404' })
    const f = fixture([netease], {
      musicSourcesRepo: { findByPlatform: async () => null },
      musicPlatforms: new Map([
        ['netease', neteasePlatform({ opened, session: { findProfile: () => findProfile(), listPlaylists } })],
      ]),
    })

    await expect(syncConnector(f.deps, env, 'user-1', netease.id)).rejects.toThrow()
    expect(await f.connectors.get('user-1', netease.id)).toMatchObject({ status: 'error' })

    findProfile = async () => []
    await expect(syncConnector(f.deps, env, 'user-1', netease.id)).rejects.toThrow()
    expect(await f.connectors.get('user-1', netease.id)).toMatchObject({
      status: 'error',
      lastError: 'This profile no longer exists. Link your profile again.',
    })
    expect(listPlaylists).not.toHaveBeenCalled()
    expect(opened).toEqual([null, null])
  })

  it('fails when the connector is not configured', async () => {
    const f = fixture([])
    await expect(syncConnector(f.deps, env, 'user-1', 'connector-1')).rejects.toThrow('Connector was not found.')
  })

  it('synchronizes tracks only for selected Netease playlists, without member credentials [spec: music/playlists/platform-cover]', async () => {
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const secret = 'test-connector-secret-with-32-chars!'
    const remotePlaylists = ['remote-1', 'remote-2', 'remote-3'].map((externalId, index) => ({
      externalId,
      title: `Playlist ${index + 1}`,
      description: null,
      coverUrl: externalId === 'remote-1' ? 'https://img.test/list-1.jpg' : null,
      ownerName: 'Music Fan',
      trackCount: 1,
      remoteUpdatedAt: null,
    }))
    const netease = connectorRecord({
      id: 'connector-1',
      userId: 'user-1',
      kind: 'netease',
      externalAccountId: '32953014',
      playlists: [offered('remote-1'), offered('gone')],
    })
    const availability = memorySongAvailability()
    const fetchedTrackPlaylists: string[] = []
    const availabilityChecks: string[][] = []
    const availabilityAccounts: unknown[] = []
    const getReleases = vi.fn(async () => [
      {
        externalId: 'album-1',
        title: 'Canonical Album',
        artists: ['Album Artist'],
        releaseDate: '2024-03-02',
        releaseType: 'album',
        providerReleaseType: 'Album',
        coverUrl: 'https://img.test/album.jpg',
      },
    ])
    const openedWith: unknown[] = []
    const f = fixture([netease], {
      musicIndex: { url: 'https://index.test' },
      musicSourcesRepo: {
        findByPlatform: async () => ({
          indexOrigin: 'https://index.test',
          externalAccountId: '7',
          id: 'source-1',
          platform: 'netease',
          enabled: true,
          status: 'connected',
          credentialsEncrypted: await encryptConnectorCredentials(secret, ['MUSIC_U=instance-account']),
        }),
        update: async () => null,
      },
      musicPlatforms: new Map([
        [
          'netease',
          neteasePlatform({
            opened: openedWith,
            session: {
              findProfile: async (input: string) => [
                { externalAccountId: input, displayName: 'Music Fan', avatarUrl: null },
              ],
              listPlaylists: async (profileId: string) => {
                expect(profileId).toBe('32953014')
                return remotePlaylists
              },
              listTracks: async (playlistId: string) => {
                fetchedTrackPlaylists.push(playlistId)
                return [
                  {
                    provider: 'netease' as const,
                    externalId: `track-${playlistId}`,
                    mediaKey: `netease:track:${playlistId}`,
                    title: `Track ${playlistId}`,
                    artists: ['Artist'],
                    release: {
                      provider: 'netease',
                      externalId: 'album-1',
                      title: 'Compact Album Name',
                      artists: [],
                      releaseDate: null,
                      releaseType: 'unknown',
                      providerReleaseType: null,
                      coverUrl: null,
                      metadataUpdatedAt: null,
                      discNumber: 1,
                      trackNumber: 2,
                    },
                    coverUrl: null,
                    durationMs: null,
                    isrcs: [],
                  },
                ]
              },
              getReleases,
              checkTrackAvailability: async (trackIds: string[]) => {
                availabilityChecks.push(trackIds)
                availabilityAccounts.push(openedWith.at(-1))
                return {
                  results: new Map([
                    [
                      trackIds[0] ?? '',
                      { status: 'available' as const, reason: null, providerCode: '200', providerDetails: {} },
                    ],
                  ]),
                  interrupted: {
                    reason: 'rate_limited' as const,
                    providerCode: '429',
                    message: 'Netease request failed: 429',
                  },
                }
              },
            },
          }),
        ],
      ]),
      songAvailabilityRepo: availability.repo,
    })
    const chosen = [await choose(f, netease, 'remote-1'), await choose(f, netease, 'remote-2')]
    const dropped = await choose(f, netease, 'gone')
    const chosenLists = chosen.map((subscription) => subscription.listId as string)
    const lists = f.lists
    await lists.repo.setCover(chosenLists[1] as string, 'https://img.test/old.jpg')
    const deps = f.deps

    const result = await syncConnector(
      deps,
      { connectorCredentialsSecret: secret } as Env,
      'user-1',
      'connector-1',
      'manual',
    )

    expect(fetchedTrackPlaylists).toEqual(['remote-1', 'remote-2'])
    const synced = await Promise.all(chosenLists.map((listId) => lists.repo.songs(listId)))
    expect(synced.map((entries) => entries.map((entry) => entry.song.source?.externalId))).toEqual([
      ['track-remote-1'],
      ['track-remote-2'],
    ])
    expect(getReleases).toHaveBeenCalledOnce()
    expect(getReleases).toHaveBeenCalledWith(['album-1'])
    expect(synced[0]?.[0]?.song).toMatchObject({
      album: {
        title: 'Canonical Album',
        artists: ['Album Artist'],
        releaseDate: '2024-03-02',
        discNumber: 1,
        trackNumber: 2,
        refreshedAt: expect.any(Number),
      },
      held: false,
    })
    const offeredNow = (await f.connectors.get('user-1', 'connector-1'))?.playlists ?? []
    expect(offeredNow.map((playlist) => [playlist.externalId, playlist.trackCount])).toEqual([
      ['remote-1', 1],
      ['remote-2', 1],
      ['remote-3', 1],
    ])
    expect(offeredNow[0]?.id).toBe('id-remote-1')
    expect(offeredNow[1]?.id).toEqual(expect.any(String))
    expect(await f.subscriptions.get(dropped.id)).toBeNull()
    expect(await lists.repo.get(dropped.listId as string)).toBeNull()
    expect(vi.mocked(checkSubscription).mock.calls.map((call) => call[2].id)).toEqual(chosen.map((item) => item.id))
    expect(await lists.repo.get(chosenLists[0] as string)).toMatchObject({
      name: 'Playlist 1',
      coverUrl: 'https://img.test/list-1.jpg',
    })
    expect(await lists.repo.get(chosenLists[1] as string)).toMatchObject({
      coverUrl: `https://airtrove.test/api/playlist-covers/${chosenLists[1]}/${encodeURIComponent('https://img.test/album.jpg')}.jpg`,
    })
    expect(await f.subscriptions.get(chosen[0]?.id as string)).toMatchObject({ title: 'Playlist 1' })
    expect(openedWith[0]).toEqual({ externalAccountId: '7' })
    expect(availabilityChecks).toEqual([['track-remote-1', 'track-remote-2']])
    expect(availabilityAccounts).toEqual([{ externalAccountId: '7' }])
    const [first, second] = synced.map((entries) => entries[0]?.song.id as string)
    expect([...(await availability.repo.forItems('source-1', [first as string, second as string])).values()]).toEqual([
      {
        itemId: first,
        status: 'available',
        reason: null,
        providerCode: '200',
        providerDetails: {},
        checkedAt: expect.any(Number),
      },
      {
        itemId: second,
        status: 'unknown',
        reason: 'rate_limited',
        providerCode: '429',
        providerDetails: {},
        checkedAt: expect.any(Number),
      },
    ])
    expect(warning).toHaveBeenCalledWith(expect.stringContaining('music_source.availability.interrupted'))
    expect(result).toEqual({
      capability: 'music.playlists.read',
      playlists: 3,
      selectedPlaylists: 2,
      tracks: 2,
    })
  })

  it('syncs every enabled connector, going on past one that fails, and stops while AirMeta is busy', async () => {
    const trakt = connectorRecord({ id: 'connector-3', userId: 'user-2', kind: 'trakt' })
    const off = connectorRecord({ id: 'connector-4', userId: 'user-3', kind: 'douban', enabled: false })
    const f = fixture([DOUBAN, trakt, off])
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    vi.mocked(checkSubscription).mockResolvedValueOnce(null)

    await syncEnabledConnectors(f.deps, env)
    expect(vi.mocked(checkSubscription).mock.calls.map((call) => call[2].connectorId)).toEqual([DOUBAN.id, trakt.id])
    expect(error).toHaveBeenCalledOnce()
    expect(error).toHaveBeenCalledWith(expect.stringContaining('connector.sync.failed'))

    vi.mocked(checkSubscription).mockRejectedValueOnce(new MetadataBusyError(60))
    await expect(syncEnabledConnectors(f.deps, env)).rejects.toBeInstanceOf(MetadataBusyError)
  })
})

function memoryJobs() {
  return { jobsRepo: createMemoryJobsRepo(), jobQueue: createMemoryJobQueue(), leases: createMemoryLeases() }
}

function runSync(deps: Deps, jobId: string) {
  const handlers = {
    subscription_check: whileMetadataIdle(metadataCooldownGate(deps), (job) => runConnectorSyncJob(deps, env, job)),
  } as JobHandlers
  return runJob(deps, jobId, handlers)
}

function musicSelection(externalIds: string[] = ['remote-1']) {
  const netease = connectorRecord({
    id: 'connector-1',
    userId: 'user-1',
    kind: 'netease',
    playlists: externalIds.map((externalId) => ({
      ...offered(externalId),
      coverUrl: `https://img.test/${externalId}.jpg`,
    })),
  })
  const jobs = memoryJobs()
  const f = fixture([netease], jobs)
  return { ...f, ...jobs, netease }
}

describe('connector playlists', () => {
  it('lists the playlists the service offers, by their ids, saying which the member chose', async () => {
    const music = musicSelection(['remote-1', 'remote-2'])
    await music.connectors.markSynced(music.netease.id, { capability: 'music.playlists.read' } as never, null)
    const chosen = await choose(music, music.netease, 'remote-2')
    await music.subscriptions.update(chosen.id, { checkedAt: 2_000 } as never, 3_000)
    const listedAt = (await music.connectors.get('user-1', music.netease.id))?.lastSyncedAt

    const { items: playlists } = await listConnectorPlaylists(music.deps, 'user-1', music.netease.id, {
      limit: 100,
      offset: 0,
    })
    expect(playlists).toEqual([
      expect.objectContaining({
        id: 'id-remote-1',
        provider: 'netease',
        externalId: 'remote-1',
        libraryAddedAt: null,
        lastSyncedAt: null,
        createdAt: listedAt,
        updatedAt: listedAt,
      }),
      expect.objectContaining({
        id: 'id-remote-2',
        externalId: 'remote-2',
        libraryAddedAt: new Date(1_000).toISOString(),
        lastSyncedAt: new Date(2_000).toISOString(),
        createdAt: new Date(1_000).toISOString(),
        updatedAt: new Date(3_000).toISOString(),
      }),
    ])
    await expect(
      listConnectorPlaylists(music.deps, 'user-2', music.netease.id, { limit: 100, offset: 0 }),
    ).resolves.toEqual({ items: [], total: 0 })
  })
})

describe('saveConnectorPlaylistSelection', () => {
  it('reads only selected owned playlists and rejects a missing music connector', async () => {
    const music = musicSelection(['remote-z', 'remote-a', 'remote-b'])
    await choose(music, music.netease, 'remote-z')
    await choose(music, music.netease, 'remote-a')
    await choose(music, music.netease, 'remote-gone')
    await expect(getConnectorPlaylistSelection(music.deps, 'user-1', 'connector-1')).resolves.toEqual({
      selectedPlaylistIds: ['id-remote-a', 'id-remote-z'],
    })
    await expect(getConnectorPlaylistSelection(music.deps, 'user-2', 'connector-1')).rejects.toThrow(
      'Music connector was not found',
    )
    await expect(saveConnectorPlaylistSelection(music.deps, 'user-1', 'missing', [])).rejects.toThrow(
      'Music connector was not found',
    )
  })

  it('reuses an unchanged policy revision and creates a new sync when selection changes back', async () => {
    const music = musicSelection()
    const first = await saveConnectorPlaylistSelection(music.deps, 'user-1', 'connector-1', ['id-remote-1'])
    const repeated = await saveConnectorPlaylistSelection(music.deps, 'user-1', 'connector-1', ['id-remote-1'])
    expect(repeated.syncJob.id).toBe(first.syncJob.id)
    expect(music.jobsRepo.rows.size).toBe(1)
    await saveConnectorPlaylistSelection(music.deps, 'user-1', 'connector-1', [])
    const restored = await saveConnectorPlaylistSelection(music.deps, 'user-1', 'connector-1', ['id-remote-1'])
    expect(restored.syncJob.id).not.toBe(first.syncJob.id)
    expect(music.jobsRepo.rows.size).toBe(3)
  })

  it('saves the complete selection once and queues one background sync', async () => {
    const music = musicSelection(['remote-playlist-1', 'remote-playlist-2'])

    const saved = await saveConnectorPlaylistSelection(music.deps, 'user-1', 'connector-1', [
      'id-remote-playlist-1',
      'id-remote-playlist-1',
    ])
    expect(saved).toMatchObject({ selectedPlaylistIds: ['id-remote-playlist-1'], syncJob: { status: 'queued' } })
    const subscription = await music.subscriptions.find('user-1', 'playlist', 'netease:remote-playlist-1')
    expect(subscription).toMatchObject({
      connectorId: 'connector-1',
      listId: expect.any(String),
      action: 'mark',
      title: 'Playlist remote-playlist-1',
    })
    const listId = subscription?.listId as string
    expect(await music.lists.repo.get(listId)).toMatchObject({
      name: 'Playlist remote-playlist-1',
      coverUrl: 'https://img.test/remote-playlist-1.jpg',
    })
    expect(await music.lists.repo.songs(listId)).toEqual([])
    expect(await music.subscriptions.find('user-1', 'playlist', 'netease:remote-playlist-2')).toBeNull()
    expect(music.jobQueue.sent).toEqual([{ jobId: saved.syncJob.id }])
    expect(music.jobsRepo.rows.get(saved.syncJob.id)).toMatchObject({
      kind: 'subscription_check',
      payload: { userId: 'user-1', connectorId: 'connector-1' },
    })

    await music.subscriptions.update(subscription?.id as string, { action: 'request' }, 2)
    await saveConnectorPlaylistSelection(music.deps, 'user-1', 'connector-1', [])
    expect(await music.subscriptions.find('user-1', 'playlist', 'netease:remote-playlist-1')).toBeNull()
    expect(await music.lists.repo.get(listId)).toBeNull()
  })

  it('rejects playlists outside the connector without saving or queuing', async () => {
    const music = musicSelection([])
    const create = vi.spyOn(music.lists.repo, 'create')

    await expect(
      saveConnectorPlaylistSelection(music.deps, 'user-1', 'connector-1', ['unknown-playlist']),
    ).rejects.toThrow('Connector playlist was not found.')
    expect(create).not.toHaveBeenCalled()
    expect(music.jobQueue.sent).toEqual([])
  })

  it('refuses a second update while one holds the selection, and one that lost to a newer write', async () => {
    const music = musicSelection()
    const now = Date.now()
    await music.leases.acquire('playlist-selection:user-1:connector-1', 'other', now, now + 60_000)
    await expect(saveConnectorPlaylistSelection(music.deps, 'user-1', 'connector-1', [])).rejects.toBeInstanceOf(
      ResourceConflictError,
    )
    await music.leases.release('playlist-selection:user-1:connector-1', 'other', now)

    vi.spyOn(music.connectors, 'updateState').mockResolvedValueOnce(null)
    await expect(saveConnectorPlaylistSelection(music.deps, 'user-1', 'connector-1', [])).rejects.toThrow(
      'The connector changed while its playlist selection was being saved.',
    )
  })
})

describe('enqueueConnectorSync', () => {
  function fixture() {
    const jobs = memoryJobs()
    const sync = vi.fn()
    const deps = {
      siteSettings: createMemorySiteSettings(),
      userSettings: createMemoryUserSettings(),
      connectorsRepo: { get: async (_userId: string, id: string) => ({ ...DOUBAN, id }), markSynced: sync },
      ...jobs,
    } as never as Deps
    return { deps, sync, ...jobs }
  }

  it('queues an existing connector without running the sync inline', async () => {
    const { deps, sync, jobQueue } = fixture()

    const job = await enqueueConnectorSync(deps, 'user-1', 'connector-1', 'request-1')

    expect(job).toMatchObject({ connectorId: 'connector-1', status: 'queued', result: null, error: null })
    expect(jobQueue.sent).toEqual([{ jobId: job.id }])
    expect(sync).not.toHaveBeenCalled()
  })

  it('leaves a durable job queued when publication outcome is uncertain, and wakes it when asked again', async () => {
    const { deps, jobsRepo, jobQueue } = fixture()
    const send = vi.spyOn(jobQueue, 'send').mockRejectedValueOnce(new Error('Queue unavailable.'))

    await expect(enqueueConnectorSync(deps, 'user-1', 'connector-1', 'request-1')).rejects.toBeInstanceOf(
      ConnectorSyncQueueError,
    )
    const [queued] = [...jobsRepo.rows.values()]
    expect(queued).toMatchObject({ status: 'queued', attempts: 0 })

    await expect(enqueueConnectorSync(deps, 'user-1', 'connector-1', 'request-1')).resolves.toMatchObject({
      id: queued.id,
    })
    expect(send).toHaveBeenLastCalledWith(queued.id, undefined)
    expect(jobsRepo.rows.size).toBe(1)
  })

  it('reuses an idempotent request, finished or not, and rejects the key for different content', async () => {
    const { deps, jobsRepo, jobQueue } = fixture()
    const first = await enqueueConnectorSync(deps, 'user-1', 'connector-1', 'request-1')

    await expect(enqueueConnectorSync(deps, 'user-1', 'connector-1', 'request-1')).resolves.toMatchObject({
      id: first.id,
    })
    await expect(enqueueConnectorSync(deps, 'user-1', 'connector-2', 'request-1')).rejects.toBeInstanceOf(
      ConnectorSyncIdempotencyConflictError,
    )
    await expect(enqueueConnectorSync(deps, 'user-2', 'connector-1', 'request-1')).resolves.not.toMatchObject({
      id: first.id,
    })
    expect(jobQueue.sent.filter((message) => message.jobId === first.id)).toHaveLength(2)

    await runSync(deps, first.id)
    jobQueue.sent.length = 0
    await expect(enqueueConnectorSync(deps, 'user-1', 'connector-1', 'request-1')).resolves.toMatchObject({
      id: first.id,
      status: 'failed',
    })
    expect(jobQueue.sent).toEqual([])
    expect(jobsRepo.rows.size).toBe(2)
  })

  it('returns the winner when concurrent creation loses the idempotency race', async () => {
    const { deps, jobsRepo } = fixture()
    const winner = await enqueueConnectorSync(deps, 'user-1', 'connector-1', 'request-1')
    const latest = vi.spyOn(jobsRepo, 'listRecentByKeys').mockResolvedValueOnce([])

    await expect(enqueueConnectorSync(deps, 'user-1', 'connector-1', 'request-1')).resolves.toMatchObject({
      id: winner.id,
    })
    expect(latest).toHaveBeenCalledTimes(2)
    expect(jobsRepo.rows.size).toBe(1)
  })

  it('recovers the crash window after D1 commit and before queue publication', async () => {
    const { deps, jobsRepo, jobQueue } = fixture()
    vi.spyOn(jobQueue, 'send').mockRejectedValueOnce(new Error('Queue unavailable.'))
    await expect(enqueueConnectorSync(deps, 'user-1', 'connector-1', 'request-1')).rejects.toThrow()
    const [orphan] = [...jobsRepo.rows.values()]

    await expect(recoverJobs(deps, 'subscription_check', orphan.createdAt + 60 * 60_000)).resolves.toBe(1)
    expect(jobQueue.send).toHaveBeenLastCalledWith(orphan.id, undefined)
  })
})

describe('connector sync job lifecycle', () => {
  it('tells the member how the sync they asked for went [spec: notifications/sync-finished]', async () => {
    const inbox = inboxDeps()
    const f = fixture([DOUBAN], { ...memoryJobs(), ...inbox })
    const job = await enqueueConnectorSync(f.deps, 'user-1', 'connector-1', 'request-1')
    await runSync(f.deps, job.id)

    vi.mocked(checkSubscription).mockResolvedValue(null)
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const failed = await enqueueConnectorSync(f.deps, 'user-1', 'connector-1', 'request-2')
    await runSync(f.deps, failed.id)

    expect(inbox.inboxRepo.rows.map((row) => [row.userId, row.event, row.payload])).toEqual([
      ['user-1', 'list-sync-finished', { title: 'Douban · profile-1', sync: { added: 2, requested: 0 } }],
      ['user-1', 'list-sync-finished', { title: 'Douban · profile-1', reason: 'Connector synchronization failed.' }],
    ])
  })

  it('runs again right away while the account has titles left, and tells the member once they are all in', async () => {
    const inbox = inboxDeps()
    const f = fixture([DOUBAN], { ...memoryJobs(), ...inbox })
    vi.mocked(checkSubscription).mockResolvedValueOnce({ ...OUTCOME, remaining: 5 })
    const job = await enqueueConnectorSync(f.deps, 'user-1', 'connector-1', 'request-1')

    await runSync(f.deps, job.id)
    await expect(getConnectorSyncJob(f.deps, 'user-1', job.id)).resolves.toMatchObject({ status: 'queued' })
    expect(inbox.inboxRepo.rows).toEqual([])

    await runSync(f.deps, job.id)
    await expect(getConnectorSyncJob(f.deps, 'user-1', job.id)).resolves.toMatchObject({ status: 'completed' })
    expect(inbox.inboxRepo.rows).toHaveLength(1)
  })

  it('persists completion and makes the owned job readable', async () => {
    const f = fixture([DOUBAN], memoryJobs())
    const job = await enqueueConnectorSync(f.deps, 'user-1', 'connector-1', 'request-1')

    await runSync(f.deps, job.id)

    await expect(getConnectorSyncJob(f.deps, 'user-1', job.id)).resolves.toMatchObject({
      id: job.id,
      status: 'completed',
      result: { capability: 'library.import', scanned: 3, imported: 2 },
      error: null,
      completedAt: expect.any(String),
    })
    await expect(getConnectorSyncJob(f.deps, 'user-2', job.id)).resolves.toBeNull()
    await expect(getConnectorSyncJob(f.deps, 'user-1', 'missing')).resolves.toBeNull()
  })

  it('keeps its lease while it reads, and waits out the cooldown when AirMeta says it is busy', async () => {
    vi.useFakeTimers()
    const busy = new MetadataBusyError(60)
    let rejectCheck!: (reason: Error) => void
    let startReading!: () => void
    const reading = new Promise<void>((resolve) => {
      startReading = resolve
    })
    vi.mocked(checkSubscription).mockImplementation(() => {
      startReading()
      return new Promise((_resolve, reject) => {
        rejectCheck = reject
      })
    })
    const jobs = memoryJobs()
    const f = fixture([DOUBAN], jobs)
    const renew = vi.spyOn(jobs.jobsRepo, 'renew')
    const job = await enqueueConnectorSync(f.deps, 'user-1', 'connector-1', 'request-1')
    jobs.jobQueue.sent.length = 0

    const run = runSync(f.deps, job.id)
    await reading
    await vi.advanceTimersByTimeAsync(60_000)
    expect(renew).toHaveBeenCalledOnce()
    rejectCheck(busy)
    await run

    const until = await f.deps.siteSettings.get('metadata_busy_until')
    expect(jobs.jobsRepo.rows.get(job.id)).toMatchObject({ status: 'queued', attempts: 0, runAfter: until })
    expect(jobs.jobQueue.sent).toEqual([{ jobId: job.id, delaySeconds: 60 }])
    expect(await f.connectors.get('user-1', 'connector-1')).toMatchObject({ status: 'connected', lastError: null })

    await vi.advanceTimersByTimeAsync(30_000)
    await runSync(f.deps, job.id)
    expect(checkSubscription).toHaveBeenCalledOnce()
    expect(jobs.jobsRepo.rows.get(job.id)).toMatchObject({ status: 'queued', runAfter: until })
  })

  it('ignores a duplicate queue delivery while another holds the job', async () => {
    const jobs = memoryJobs()
    const f = fixture([DOUBAN], jobs)
    const job = await enqueueConnectorSync(f.deps, 'user-1', 'connector-1', 'request-1')
    const get = vi.spyOn(f.connectors, 'get')
    const now = Date.now()
    await jobs.jobsRepo.claim(job.id, 'first-delivery', now, now + 60_000)

    await runSync(f.deps, job.id)

    expect(get).not.toHaveBeenCalled()
    expect(jobs.jobsRepo.rows.get(job.id)).toMatchObject({ status: 'running', leaseOwner: 'first-delivery' })
  })

  it('records a terminal failure after a claimed job cannot synchronize', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const f = fixture([], memoryJobs())
    const { job } = await enqueueJob(f.deps, {
      kind: 'subscription_check',
      payload: { userId: 'user-1', connectorId: 'missing', requestHash: 'hash' },
    })

    await runSync(f.deps, job.id)

    await expect(getConnectorSyncJob(f.deps, 'user-1', job.id)).resolves.toMatchObject({
      status: 'failed',
      error: 'Connector synchronization failed.',
    })
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('connector.sync.failed'))
  })
})
