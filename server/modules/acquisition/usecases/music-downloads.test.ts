import type { Env } from '@server/env'
import type { SongRecord } from '@server/modules/library'
import type { RecordingPlatformTracks } from '@server/modules/metadata'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { DownloadRecord } from '../domain/download'
import { isMusicSourceBusy, MusicResourceUnavailableError, type MusicSourceRecord, type WantedSong } from '../ports'
import { startDownloadTask } from './agent-dispatch'
import type { Deps } from './deps'
import { rerouteQueuedDownloads } from './download-routing'
import { readLocalDownloadTicket } from './local-download-ticket'
import { prepareIndexDownload, prepareLocalDownload } from './local-downloads'
import { signMusicDownloadKey } from './music-download-address'
import {
  downloadableSong,
  resolveLocalMusicDownload,
  resolveMusicTrackDownload,
  startSourceSongDownload,
} from './music-downloads'
import { startSongFromSources } from './song-sources'

vi.mock('./agent-dispatch', () => ({ startDownloadTask: vi.fn(async (_deps, _env, record) => record) }))
vi.mock('./download-routing', () => ({
  pickAutomaticDownloader: vi.fn(async () => ({ id: 'downloader-1', kind: 'agent' })),
  rerouteQueuedDownloads: vi.fn(async () => []),
}))

const secret = 'music-download-test-secret-at-least-32-characters'
const env = {
  connectorCredentialsSecret: secret,
  downloadResourceRefSecret: secret,
  PUBLIC_APP_ORIGIN: 'https://app.test',
} as never as Env

const song: SongRecord = {
  id: 'track-1',
  mediaKey: 'airmeta:song:mb-r-1',
  source: { provider: 'netease', externalId: '123', mediaKey: 'netease:track:123' },
  title: 'Track Name',
  artists: ['Artist'],
  album: {
    id: 'release-1',
    provider: 'netease',
    externalId: 'album-1',
    title: 'Album',
    artists: ['Artist'],
    releaseDate: '2024-03-02',
    coverUrl: null,
    discNumber: 1,
    trackNumber: 3,
    refreshedAt: null,
  },
  coverUrl: null,
  durationMs: 180_000,
  held: false,
  identity: {
    status: 'matched',
    songKey: 'airmeta:song:mb-r-1',
    albumKey: 'airmeta:album:mb-rg-1',
  },
}
const track = downloadableSong(song) as NonNullable<ReturnType<typeof downloadableSong>>

function songDeps(save: (...args: never[]) => Promise<void> = async () => undefined, member = 'user-1') {
  return {
    musicIndex: { url: 'https://music.test' },
    songsRepo: {
      findByMediaKey: async (mediaKey: string) =>
        mediaKey === song.mediaKey || mediaKey === song.source?.mediaKey ? song : null,
      get: async (id: string) => (id === song.id ? song : null),
    },
    memberStateRepo: { marksOf: async () => new Map() },
    playlistsRepo: { holdsSong: async (userId: string, itemId: string) => userId === member && itemId === song.id },
    songAvailabilityRepo: { save },
  }
}

const musicSource: MusicSourceRecord = {
  indexOrigin: 'https://music.test',
  id: 'source-1',
  platform: 'netease',
  externalAccountId: '42',
  displayName: 'Instance account',
  avatarUrl: null,
  credentialsEncrypted: 'encrypted-credentials',
  status: 'connected',
  enabled: true,
  priority: 1,
  healthMessage: null,
  healthCheckedAt: null,
  createdAt: 0,
  updatedAt: 0,
}

function openSource(resolve: (...args: never[]) => unknown) {
  const platform = musicPlatforms(resolve).get('netease') as never as { open(credentials: unknown): never }
  return {
    source: musicSource,
    platform: platform as never,
    session: platform.open({ externalAccountId: '42' }),
  }
}

afterEach(() => {
  vi.useRealTimers()
  vi.clearAllMocks()
  vi.restoreAllMocks()
})

function musicPlatforms(resolve: (...args: never[]) => unknown, ids = ['netease']) {
  return new Map(
    ids.map((id) => [
      id,
      {
        id,
        capabilities: ['profiles', 'download'],
        open: (credentials: unknown) => ({
          resolve: (input: unknown) => resolve(credentials as never, input as never),
        }),
      },
    ]),
  )
}

async function sourceSearch(resolve: (...args: never[]) => unknown, original: SongRecord = song, fallback = false) {
  const source = { ...musicSource }
  const platforms = musicPlatforms(resolve, fallback ? ['netease', 'qq'] : ['netease'])
  const findByMediaKey = async (key: string) => {
    if (key === original.source?.mediaKey || key === original.mediaKey) return original
    if (key === 'netease:track:456')
      return {
        ...song,
        id: 'track-2',
        mediaKey: key,
        source: { provider: 'netease', externalId: '456', mediaKey: key },
      }
    return null
  }
  const forSong = vi.fn<() => Promise<RecordingPlatformTracks>>(async () => ({
    netease: { state: 'checked', trackIds: ['123', '456'] },
  }))
  const deps = {
    ...songDeps(),
    musicSourcesRepo: {
      list: async () => (fallback ? [source, { ...source, platform: 'qq', id: 'source-qq' }] : [source]),
      findByPlatform: async () => source,
      update: async () => null,
    },
    downloadsRepo: { findByIdempotency: async () => null, create: async () => true },
    storagesRepo: { getDefault: async () => ({ id: 'storage' }) },
    musicPlatforms: platforms,
    platformTrackIds: { forSong },
    songsRepo: {
      findByMediaKey,
      get: (id: string) => findByMediaKey(id === 'track-1' ? song.mediaKey : 'netease:track:456'),
      identify: async (itemId: string) => ({ itemId, mergedFrom: null }),
    },
  } as unknown as Deps
  const wanted: WantedSong = {
    songKey: 'airmeta:song:mb-r-1',
    albumKey: 'airmeta:album:mb-rg-1',
    title: song.title,
    artists: song.artists,
    lengthMs: song.durationMs,
    disambiguation: null,
  }
  return {
    forSong,
    start: (fromPlaylist = false) =>
      startSongFromSources(
        deps,
        { ...env, settings: { ...env.settings, downloaderOrder: [] } },
        { id: 'request-1', requestedByUserId: 'member-1' },
        fromPlaylist
          ? { ...wanted, originalTrack: { platform: 'netease', trackId: original.source?.externalId as string } }
          : wanted,
        'request-1',
      ),
  }
}

describe('searching for a song in music sources [spec: music/get/song-from-source]', () => {
  it.each([
    ['risk_control', ['123']],
    ['rate_limited', ['123']],
    ['authentication_required', ['123']],
    ['provider_unavailable', ['123', '456']],
  ] as const)('handles %s before deciding whether to try another track ID', async (reason, ids) => {
    const refusal = new MusicResourceUnavailableError('Source refused track.', {
      status: 'unknown',
      reason,
      providerCode: null,
      providerDetails: {},
    })
    const resolve = vi.fn(async (_credentials: unknown, _input: { trackId: string }) => {
      throw refusal
    })
    const search = await sourceSearch(resolve as never)

    if (reason === 'risk_control' || reason === 'rate_limited') {
      await expect(search.start()).rejects.toBe(refusal)
    } else {
      await expect(search.start()).resolves.toBeNull()
    }
    expect([...new Set(resolve.mock.calls.map(([, input]) => input.trackId))]).toEqual(ids)
    if (ids.length === 1) expect(resolve).toHaveBeenCalledOnce()
  })

  it.each([
    ['pending', { ...song, identity: { status: 'pending', songKey: null, albumKey: null } }],
    ['provider-only', { ...song, identity: { ...song.identity, songKey: song.source?.mediaKey as string } }],
  ] as const)('returns the temporary refusal when the original track identity is %s', async (_identity, original) => {
    const refusal = new MusicResourceUnavailableError('Rate limited.', {
      status: 'unknown',
      reason: 'rate_limited',
      providerCode: '429',
      providerDetails: {},
    })
    const search = await sourceSearch(vi.fn().mockRejectedValue(refusal), original, true)

    await expect(search.start(true)).rejects.toBe(refusal)
    expect(search.forSong).not.toHaveBeenCalled()
  })

  it('returns the temporary refusal without a lookup when the original is the only source', async () => {
    const refusal = new MusicResourceUnavailableError('Risk control.', {
      status: 'unknown',
      reason: 'risk_control',
      providerCode: '20010',
      providerDetails: {},
    })
    const search = await sourceSearch(vi.fn().mockRejectedValue(refusal))

    await expect(search.start(true)).rejects.toBe(refusal)
    expect(search.forSong).not.toHaveBeenCalled()
  })

  it('waits for a pending match when the original source has no playable audio', async () => {
    const search = await sourceSearch(
      vi.fn().mockRejectedValue(new MusicResourceUnavailableError('VIP only.')),
      song,
      true,
    )
    search.forSong.mockResolvedValueOnce({ qq: { state: 'pending', trackIds: [], retryAfterSeconds: 47 } })

    await expect(search.start(true)).rejects.toMatchObject({ name: 'MetadataPendingError', retryAfterSeconds: 47 })
  })

  it('waits for a source AirMeta is still checking when a song is requested from the catalog', async () => {
    const search = await sourceSearch(vi.fn(), song, true)
    search.forSong.mockResolvedValueOnce({
      netease: { state: 'pending', trackIds: [], retryAfterSeconds: 120 },
      qq: { state: 'unavailable', trackIds: [] },
    })

    await expect(search.start()).rejects.toMatchObject({ name: 'MetadataPendingError', retryAfterSeconds: 120 })
  })

  it('settles a catalog song no source holds once AirMeta has checked them all', async () => {
    const search = await sourceSearch(vi.fn(), song, true)
    search.forSong.mockResolvedValueOnce({
      netease: { state: 'checked', trackIds: [] },
      qq: { state: 'unavailable', trackIds: [] },
    })

    await expect(search.start()).resolves.toBeNull()
  })

  it('propagates an unexpected download failure', async () => {
    const failure = new Error('Download store unavailable.')
    const search = await sourceSearch(vi.fn().mockRejectedValue(failure))

    await expect(search.start()).rejects.toBe(failure)
    expect(isMusicSourceBusy(failure)).toBe(false)
  })
})

describe('music downloads', () => {
  it('keeps the album from an index search when starting a node download', async () => {
    const search = await sourceSearch(async () => ({ quality: 'hires', extension: 'flac' }), {
      ...song,
      album: null,
      originalAlbum: 'Morning',
    })
    expect(await search.start(true)).toMatchObject({
      spec: { targetSubdirectory: 'Artist/Morning', title: 'Artist - Track Name.flac' },
    })
    expect(search.forSong).not.toHaveBeenCalled()
  })

  it('resolves and seals an index selection without recording a library song, preserving playlist authorization', async () => {
    const resolve = vi.fn(async () => ({
      url: 'https://music.test/dl/short',
      headers: {},
      quality: 'hires',
      extension: 'flac',
      contentType: 'audio/flac' as string | null,
    }))
    const save = vi.fn()
    const deps = {
      ...songDeps(save),
      musicSourcesRepo: { findByPlatform: async () => musicSource },
      musicPlatforms: musicPlatforms(resolve),
    } as unknown as Deps
    const grant = await prepareIndexDownload(deps, env, 'admin', {
      source: 'netease',
      id: '42',
      title: 'Sunrise',
      artists: ['Band'],
      album: 'Morning',
      durationMs: 120000,
    })
    expect(resolve).toHaveBeenCalledWith(
      { externalAccountId: '42' },
      { trackId: '42', durationMs: 120000, quality: 'hires' },
    )
    expect(grant).toMatchObject({
      sourceType: 'http',
      uri: '',
      filename: 'Band - Sunrise.flac',
      mediaType: 'audio/flac',
    })
    expect(await readLocalDownloadTicket(secret, grant.id)).toMatchObject({
      userId: 'admin',
      resourceRef: '',
      filename: grant.filename,
      mediaType: 'audio/flac',
      uri: '',
      sourceType: 'http',
      music: {
        resource: { url: 'https://music.test/dl/short' },
        tags: { album: 'Morning', artists: ['Band'], title: 'Sunrise' },
      },
    })
    expect(save).not.toHaveBeenCalled()
    resolve.mockResolvedValueOnce({
      url: 'https://music.test/dl/other',
      headers: {},
      quality: 'hires',
      extension: 'flac',
      contentType: null,
    })
    const playlist = await prepareLocalDownload(deps, env, 'user-1', 'music-track:netease:track:123')
    expect(playlist).toMatchObject({ mediaType: 'application/octet-stream' })
    expect(await readLocalDownloadTicket(secret, playlist.id)).toMatchObject({
      mediaType: 'application/octet-stream',
      userId: 'user-1',
      resourceRef: 'music-track:netease:track:123',
      filename: '01-03 Track Name.flac',
    })
    expect(save).toHaveBeenCalledOnce()
  })

  it('uses an index result’s album title for tags and folders without inventing a catalog release', () => {
    const bare = { ...song, album: null }
    expect(downloadableSong(bare)?.release).toBeNull()
    expect(downloadableSong({ ...bare, originalAlbum: 'Album from search' })?.release).toEqual({
      title: 'Album from search',
      artists: song.artists,
      trackNumber: null,
      discNumber: null,
      releaseDate: null,
      coverUrl: null,
    })
    expect(downloadableSong({ ...song, originalAlbum: 'Other' })?.release).toBe(song.album)
    expect(downloadableSong({ ...song, source: null })).toBeNull()
  })
  it('downloads a source song for a request from Airtrove at a signed address, at its best quality [spec: music/get/song-from-source]', async () => {
    const created: DownloadRecord[] = []
    const resolve = vi.fn(async (_credentials: never, input: { quality: string }) => {
      if (input.quality === 'hires' || input.quality === 'lossless')
        throw new MusicResourceUnavailableError('VIP only.')
      return { url: 'https://m701.music.126.net/a.mp3', headers: {}, quality: input.quality, extension: 'mp3' }
    })
    const availability = vi.fn(async () => undefined)
    const deps = {
      ...songDeps(availability),
      downloadsRepo: {
        findByIdempotency: async () => null,
        create: async (record: DownloadRecord) => created.push(record) > 0,
      },
      storagesRepo: { getDefault: async () => ({ id: 'storage-1' }) },
      musicPlatforms: musicPlatforms(resolve as never),
    } as never as Deps

    const download = await startSourceSongDownload(deps, { ...env, settings: { downloaderOrder: [] } } as never, {
      userId: 'requester-1',
      source: openSource(resolve as never),
      track,
      idempotencyKey: 'request:r1:1',
    })

    expect(resolve.mock.calls.map(([account]) => account)).toEqual(Array(3).fill({ externalAccountId: '42' }))
    expect(availability).toHaveBeenLastCalledWith('source-1', [expect.objectContaining({ status: 'available' })])
    expect(download).toMatchObject({
      userId: 'requester-1',
      idempotencyKey: 'request:r1:1',
      resourceKind: 'music_track',
      resourceKey: track.source.mediaKey,
      downloaderId: 'downloader-1',
      storageId: 'storage-1',
      spec: { sourceType: 'http', category: 'media:music', title: '01-03 Track Name.mp3' },
    })
    const url = new URL(download.spec.uri)
    expect(url.pathname).toBe('/api/music/tracks/track-1/content')
    expect(url.searchParams.get('key')).toMatch(new RegExp(`^${download.id}\\.exhigh\\.\\d+\\.[A-Za-z0-9_-]{43}$`))
    expect(startDownloadTask).toHaveBeenCalledOnce()
  })

  it('records a song no quality serves, and returns the download a racing run created [spec: music/get/song-from-source]', async () => {
    const availability = vi.fn(async () => undefined)
    const raced = { id: 'raced' } as DownloadRecord
    let lookups = 0
    const deps = {
      ...songDeps(availability),
      downloadsRepo: {
        findByIdempotency: async () => (lookups++ === 0 ? null : raced),
        create: async () => false,
      },
      storagesRepo: { getDefault: async () => ({ id: 'storage-1' }) },
      musicSourcesRepo: { update: vi.fn(async () => null) },
    } as never as Deps
    const input = {
      userId: 'requester-1',
      source: openSource(async () => ({
        url: 'https://m701.music.126.net/a.mp3',
        headers: {},
        quality: 'exhigh',
        extension: 'mp3',
      })),
      track,
      idempotencyKey: 'request:r1:1',
    }
    const runEnv = { ...env, settings: { downloaderOrder: [] } } as never
    expect(await startSourceSongDownload(deps, runEnv, input)).toBe(raced)

    lookups = 0
    const unserved = {
      ...input,
      source: openSource(async () => {
        throw new MusicResourceUnavailableError('VIP only.')
      }),
    }
    await expect(startSourceSongDownload(deps, runEnv, unserved)).rejects.toBeInstanceOf(MusicResourceUnavailableError)
    expect(availability).toHaveBeenLastCalledWith('source-1', [expect.objectContaining({ status: 'unavailable' })])

    lookups = 0
    const signedOut = {
      ...input,
      source: openSource(async () => {
        throw new MusicResourceUnavailableError('Sign in again.', {
          status: 'unknown',
          reason: 'authentication_required',
          providerCode: '401',
          providerDetails: {},
        })
      }),
    }
    await expect(startSourceSongDownload(deps, runEnv, signedOut)).rejects.toBeInstanceOf(MusicResourceUnavailableError)
    expect(deps.musicSourcesRepo.update).toHaveBeenCalledWith(
      'source-1',
      expect.objectContaining({ status: 'reauth_required' }),
      expect.any(Number),
    )
  })

  it('moves a queued song download to a downloader that is free [spec: music/get/song-from-source]', async () => {
    vi.mocked(startDownloadTask).mockImplementationOnce(async (_deps, _env, record) => ({
      ...record,
      status: 'queued',
    }))
    vi.mocked(rerouteQueuedDownloads).mockResolvedValueOnce([{ id: 'moved' } as DownloadRecord])
    const deps = {
      ...songDeps(),
      downloadsRepo: { findByIdempotency: async () => null, create: async () => true },
      storagesRepo: { getDefault: async () => ({ id: 'storage-1' }) },
    } as never as Deps
    const moved = await startSourceSongDownload(deps, { ...env, settings: { downloaderOrder: [] } } as never, {
      userId: 'requester-1',
      source: openSource(async () => ({
        url: 'https://m701.music.126.net/a.mp3',
        headers: {},
        quality: 'exhigh',
        extension: 'mp3',
      })),
      track,
      idempotencyKey: 'request:r1:2',
    })
    expect(moved).toEqual({ id: 'moved' })
  })

  it('downloads only a song in one of the member’s lists', async () => {
    const deps = { ...songDeps(undefined, 'someone-else'), musicPlatforms: new Map() } as unknown as Deps
    await expect(resolveLocalMusicDownload(deps, env, 'user-1', track.source.mediaKey)).rejects.toMatchObject({
      status: 404,
    })
  })

  it('rejects unsupported local providers before resolving audio', async () => {
    const deps = {
      ...songDeps(),
      musicPlatforms: new Map(),
    } as unknown as Deps
    await expect(resolveLocalMusicDownload(deps, env, 'user-1', track.source.mediaKey)).rejects.toMatchObject({
      status: 400,
    })
  })

  it('fetches a playlist song through the music source of its service, never the member sign-in', async () => {
    const availability = vi.fn(async () => undefined)
    const resolve = vi.fn(async (_credentials: never, input: { quality: string }) => ({
      url: 'https://m701.music.126.net/a.flac',
      headers: {},
      quality: input.quality,
      extension: 'flac',
    }))
    const findByKind = vi.fn()
    const deps = {
      ...songDeps(availability),
      connectorsRepo: { findByKind },
      musicSourcesRepo: { findByPlatform: async () => ({ ...musicSource }) },
      musicPlatforms: musicPlatforms(resolve as never),
    } as unknown as Deps

    const result = await resolveLocalMusicDownload(deps, env, 'user-1', track.source.mediaKey)

    expect(result.filename).toBe('01-03 Track Name.flac')
    expect(resolve).toHaveBeenCalledWith(
      { externalAccountId: '42' },
      {
        trackId: '123',
        quality: 'hires',
        durationMs: 180_000,
      },
    )
    expect(findByKind).not.toHaveBeenCalled()
    expect(availability).toHaveBeenCalledWith('source-1', [expect.objectContaining({ status: 'available' })])
  })

  it('tells the member the administrator has not set up a music source', async () => {
    const base = {
      ...songDeps(),
      musicPlatforms: musicPlatforms(vi.fn()),
    }
    for (const source of [null, { ...musicSource, enabled: false }, { ...musicSource, status: 'reauth_required' }]) {
      const deps = { ...base, musicSourcesRepo: { findByPlatform: async () => source } } as unknown as Deps
      await expect(resolveLocalMusicDownload(deps, env, 'user-1', track.source.mediaKey)).rejects.toMatchObject({
        status: 409,
        problemType: 'music-source-not-configured',
      })
    }
  })

  it('records local source failures instead of returning a successful handoff', async () => {
    const availability = vi.fn(async () => undefined)
    const deps = {
      ...songDeps(availability),
      musicSourcesRepo: { findByPlatform: async () => ({ ...musicSource }) },
      musicPlatforms: musicPlatforms(async () => {
        throw new Error('Provider unavailable')
      }),
    } as unknown as Deps
    await expect(resolveLocalMusicDownload(deps, env, 'user-1', track.source.mediaKey)).rejects.toMatchObject({
      status: 502,
    })
    expect(availability).toHaveBeenCalledWith('source-1', [
      expect.objectContaining({ itemId: track.id, status: 'unknown', reason: 'provider_error' }),
    ])
  })

  it("fetches a signed address through its service's music source while its download runs", async () => {
    const download = {
      id: 'download-1',
      resourceKind: 'music_track',
      resourceKey: track.source.mediaKey,
      status: 'running',
      spec: { title: '01-03 Track Name.mp3' },
    }
    const resolve = vi.fn(async () => ({
      url: 'https://m701.music.126.net/a.mp3',
      headers: {},
      quality: 'exhigh',
      extension: 'mp3',
    }))
    const deps = {
      downloadsRepo: { findById: async () => download },
      ...songDeps(),
      musicSourcesRepo: { findByPlatform: async () => ({ ...musicSource }) },
      musicPlatforms: musicPlatforms(resolve as never),
    } as never as Deps
    const key = await signMusicDownloadKey(secret, {
      downloadId: 'download-1',
      trackId: 'track-1',
      quality: 'exhigh',
      expiresAt: Date.now() + 60_000,
    })

    await expect(resolveMusicTrackDownload(deps, env, 'track-1', key)).resolves.toMatchObject({
      filename: '01-03 Track Name.mp3',
    })
    expect(resolve).toHaveBeenCalledWith(
      { externalAccountId: '42' },
      {
        trackId: '123',
        quality: 'exhigh',
        durationMs: 180_000,
      },
    )
    await expect(resolveMusicTrackDownload(deps, env, 'track-2', key)).rejects.toMatchObject({ status: 401 })
    await expect(resolveMusicTrackDownload(deps, env, 'track-1', key.replace('exhigh', 'hires'))).rejects.toMatchObject(
      {
        status: 401,
      },
    )
  })

  it('shows on the source why it refused a signed address as risk control [spec: music/get/source-refusal-health]', async () => {
    const download = { id: 'download-1', resourceKind: 'music_track', resourceKey: track.mediaKey, status: 'running' }
    const refusal = new MusicResourceUnavailableError('The service asks for a human verification check.', {
      status: 'unknown',
      reason: 'risk_control',
      providerCode: '30020',
      providerDetails: {},
    })
    const update = vi.fn(async () => null)
    const availability = vi.fn(async () => undefined)
    const deps = {
      downloadsRepo: { findById: async () => download },
      ...songDeps(availability),
      musicSourcesRepo: { findByPlatform: async () => ({ ...musicSource }), update },
      musicPlatforms: musicPlatforms(vi.fn().mockRejectedValue(refusal)),
    } as never as Deps
    const key = await signMusicDownloadKey(secret, {
      downloadId: 'download-1',
      trackId: 'track-1',
      quality: 'exhigh',
      expiresAt: Date.now() + 60_000,
    })

    await expect(resolveMusicTrackDownload(deps, env, 'track-1', key)).rejects.toBeDefined()
    expect(availability).toHaveBeenCalledWith('source-1', [
      expect.objectContaining({ itemId: track.id, reason: 'risk_control', providerCode: '30020' }),
    ])
    expect(update).toHaveBeenCalledWith(
      'source-1',
      expect.objectContaining({ status: 'error', healthMessage: expect.stringContaining('human verification check') }),
      expect.any(Number),
    )
  })

  it("stops serving a song's address as soon as its download is canceled", async () => {
    const download = {
      id: 'download-1',
      resourceKind: 'music_track',
      resourceKey: track.source.mediaKey,
      status: 'running',
    }
    const resolve = vi.fn()
    const deps = {
      downloadsRepo: { findById: async () => ({ ...download, status: 'canceled' }) },
      ...songDeps(),
      musicPlatforms: musicPlatforms(resolve),
    } as never as Deps
    const key = await signMusicDownloadKey(secret, {
      downloadId: 'download-1',
      trackId: 'track-1',
      quality: 'exhigh',
      expiresAt: Date.now() + 60_000,
    })

    await expect(resolveMusicTrackDownload(deps, env, 'track-1', key)).rejects.toMatchObject({
      message: 'Music download key is invalid.',
      status: 401,
    })
    expect(resolve).not.toHaveBeenCalled()
  })

  it('rejects an expired key before reading the track', async () => {
    const getTrack = vi.fn()
    const deps = { songsRepo: { get: getTrack } } as never as Deps
    const key = await signMusicDownloadKey(secret, {
      downloadId: 'download-1',
      trackId: 'track-1',
      quality: 'exhigh',
      expiresAt: Date.now() - 1_000,
    })

    await expect(resolveMusicTrackDownload(deps, env, 'track-1', key)).rejects.toMatchObject({
      message: 'Music download key has expired.',
      status: 410,
    })
    expect(getTrack).not.toHaveBeenCalled()
  })
})
