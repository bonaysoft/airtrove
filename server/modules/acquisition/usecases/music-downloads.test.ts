import type { Env } from '@server/env'
import type { SongRecord } from '@server/modules/library'
import { encryptConnectorCredentials } from '@server/modules/platform/domain/connector-credentials'
import type { Deps } from '@server/modules/views/usecases/deps'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { DownloadRecord } from '../domain/download'
import { MusicResourceUnavailableError, type MusicSourceRecord } from '../ports'
import { startDownloadTask } from './agent-dispatch'
import { rerouteQueuedDownloads } from './download-routing'
import { signMusicDownloadKey } from './music-download-address'
import {
  downloadableSong,
  resolveLocalMusicDownload,
  resolveMusicTrackDownload,
  startSourceSongDownload,
} from './music-downloads'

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
  provider: 'netease',
  externalId: '123',
  mediaKey: 'netease:track:123',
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
const track = downloadableSong(song)

function songDeps(save: (...args: never[]) => Promise<void> = async () => undefined, member = 'user-1') {
  return {
    songsRepo: {
      findByMediaKey: async (mediaKey: string) => (mediaKey === song.mediaKey ? song : null),
      get: async (id: string) => (id === song.id ? song : null),
    },
    memberStateRepo: { marksOf: async () => new Map() },
    playlistsRepo: { holdsSong: async (userId: string, itemId: string) => userId === member && itemId === song.id },
    songAvailabilityRepo: { save },
  }
}

const musicSource: MusicSourceRecord = {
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
    session: platform.open(['MUSIC_U=instance-account']),
  }
}

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

function musicPlatforms(resolve: (...args: never[]) => unknown) {
  return new Map([
    [
      'netease',
      {
        id: 'netease',
        capabilities: ['profiles', 'download'],
        accountAuth: { modes: ['qr', 'sms'] },
        open: (credentials: unknown) => ({
          resolve: (input: unknown) => resolve(credentials as never, input as never),
        }),
      },
    ],
  ])
}

describe('music downloads', () => {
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

    expect(
      resolve.mock.calls.every(([credentials]) => (credentials as string[])[0] === 'MUSIC_U=instance-account'),
    ).toBe(true)
    expect(availability).toHaveBeenLastCalledWith('source-1', [expect.objectContaining({ status: 'available' })])
    expect(download).toMatchObject({
      userId: 'requester-1',
      idempotencyKey: 'request:r1:1',
      resourceKind: 'music_track',
      resourceKey: track.mediaKey,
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
    await expect(resolveLocalMusicDownload(deps, env, 'user-1', track.mediaKey)).rejects.toMatchObject({ status: 404 })
  })

  it('rejects unsupported local providers before resolving audio', async () => {
    const deps = {
      ...songDeps(),
      musicPlatforms: new Map(),
    } as unknown as Deps
    await expect(resolveLocalMusicDownload(deps, env, 'user-1', track.mediaKey)).rejects.toMatchObject({ status: 400 })
  })

  it('fetches a playlist song through the music source of its service, never the member sign-in', async () => {
    const availability = vi.fn(async () => undefined)
    const encrypted = await encryptConnectorCredentials(secret, ['MUSIC_U=instance-account'])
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
      musicSourcesRepo: { findByPlatform: async () => ({ ...musicSource, credentialsEncrypted: encrypted }) },
      musicPlatforms: musicPlatforms(resolve as never),
    } as unknown as Deps

    const result = await resolveLocalMusicDownload(deps, env, 'user-1', track.mediaKey)

    expect(result.filename).toBe('01-03 Track Name.flac')
    expect(resolve).toHaveBeenCalledWith(['MUSIC_U=instance-account'], {
      trackId: '123',
      quality: 'hires',
      durationMs: 180_000,
    })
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
      await expect(resolveLocalMusicDownload(deps, env, 'user-1', track.mediaKey)).rejects.toMatchObject({
        status: 409,
        problemType: 'music-source-not-configured',
      })
    }
  })

  it('records local source failures instead of returning a successful handoff', async () => {
    const availability = vi.fn(async () => undefined)
    const encrypted = await encryptConnectorCredentials(secret, ['MUSIC_U=session-value'])
    const deps = {
      ...songDeps(availability),
      musicSourcesRepo: { findByPlatform: async () => ({ ...musicSource, credentialsEncrypted: encrypted }) },
      musicPlatforms: musicPlatforms(async () => {
        throw new Error('Provider unavailable')
      }),
    } as unknown as Deps
    await expect(resolveLocalMusicDownload(deps, env, 'user-1', track.mediaKey)).rejects.toMatchObject({ status: 502 })
    expect(availability).toHaveBeenCalledWith('source-1', [
      expect.objectContaining({ itemId: track.id, status: 'unknown', reason: 'provider_error' }),
    ])
  })

  it("fetches a signed address through its service's music source while its download runs", async () => {
    const encrypted = await encryptConnectorCredentials(secret, ['MUSIC_U=instance-account'])
    const download = {
      id: 'download-1',
      resourceKind: 'music_track',
      resourceKey: track.mediaKey,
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
      musicSourcesRepo: { findByPlatform: async () => ({ ...musicSource, credentialsEncrypted: encrypted }) },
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
    expect(resolve).toHaveBeenCalledWith(['MUSIC_U=instance-account'], {
      trackId: '123',
      quality: 'exhigh',
      durationMs: 180_000,
    })
    await expect(resolveMusicTrackDownload(deps, env, 'track-2', key)).rejects.toMatchObject({ status: 401 })
    await expect(resolveMusicTrackDownload(deps, env, 'track-1', key.replace('exhigh', 'hires'))).rejects.toMatchObject(
      {
        status: 401,
      },
    )
  })

  it("stops serving a song's address as soon as its download is canceled", async () => {
    const download = { id: 'download-1', resourceKind: 'music_track', resourceKey: track.mediaKey, status: 'running' }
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
