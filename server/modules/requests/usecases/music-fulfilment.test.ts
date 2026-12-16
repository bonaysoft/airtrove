import type { Env } from '@server/env'
import { MetadataBusyError } from '@server/kernel/errors'
import { type DownloadRecord, startSongFromSources } from '@server/modules/acquisition'
import { MusicResourceUnavailableError, type MusicSourceRecord } from '@server/modules/acquisition/ports'
import { startSourceSongDownload } from '@server/modules/acquisition/usecases/music-downloads'
import type { SongInput, SongRecord } from '@server/modules/library'
import { MusicProviderError, type RecordingPlatformTracks } from '@server/modules/metadata'
import { encryptConnectorCredentials } from '@server/modules/platform/domain/connector-credentials'
import type { Deps } from '@server/modules/subscriptions/usecases/deps'
import { DEFAULT_FULFILMENT_RULES } from '@shared/fulfilment-rules'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { RequestRecord } from '../ports'
import type { FulfilmentRun, WantedSong } from './kinds/kind'
import { fillingSongBySong, fulfilAlbumFromSources, fulfilSongRequest } from './music-fulfilment'

vi.mock('@server/modules/metadata', async (original) => ({
  ...(await original<typeof import('@server/modules/metadata')>()),
}))
vi.mock('@server/modules/acquisition/usecases/music-downloads', async (original) => ({
  downloadableSong: (await original<typeof import('@server/modules/acquisition/usecases/music-downloads')>())
    .downloadableSong,
  startSourceSongDownload: vi.fn(async (_deps, _env, input: { track: { title: string }; idempotencyKey: string }) => ({
    id: `download-${input.idempotencyKey}`,
    idempotencyKey: input.idempotencyKey,
    spec: { title: `${input.track.title}.mp3` },
  })),
}))

const SECRET = 'music-fulfilment-test-secret-at-least-32-chars'
const env = { connectorCredentialsSecret: SECRET } as unknown as Env
const NOW = Date.parse('2026-12-04T00:00:00.000Z')
const DAY = 24 * 60 * 60 * 1000
const NEXT_SEARCH = NOW + 30 * 60 * 1000
const REC = '11111111-1111-4111-8111-111111111111'
const REC2 = '22222222-2222-4222-8222-222222222222'
const RG = '33333333-3333-4333-8333-333333333333'
const ARTIST = '44444444-4444-4444-8444-444444444444'
const ORIGINAL: SongRecord = {
  id: 'original-track',
  mediaKey: `airmeta:song:mb-${REC}`,
  source: { provider: 'netease', externalId: '287319', mediaKey: 'netease:track:287319' },
  title: 'Song on the playlist',
  artists: ['Radiohead'],
  album: null,
  coverUrl: null,
  durationMs: 383_500,
  held: false,
  identity: {
    status: 'matched',
    songKey: `airmeta:song:mb-${REC}`,
    albumKey: `airmeta:album:mb-${RG}`,
  },
}

function request(mediaKey: string, overrides: Partial<RequestRecord> = {}): RequestRecord {
  return {
    id: 'request-1',
    requestedByUserId: 'member-1',
    requesterName: 'Member',
    itemId: 'item-1',
    asked: null,
    itemType: mediaKey.includes(':song:') ? 'Audio' : 'MusicAlbum',
    kind: 'music',
    mediaKey,
    seasonNumber: null,
    bookFormat: null,
    status: 'approved',
    rejectionReason: null,
    downloadId: null,
    download: null,
    display: { title: 'x', year: null, imageUrl: null },
    subscriptionId: null,
    fulfilment: null,
    fulfilmentMessage: null,
    fulfilmentDetail: null,
    lastSearchedAt: null,
    nextSearchAt: null,
    nextAirDate: null,
    release: null,
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  }
}

async function fixture(
  options: {
    confirmed?: Record<string, RecordingPlatformTracks | undefined>
    held?: string[]
    coming?: Record<string, string>
    sources?: Array<Partial<MusicSourceRecord>>
    known?: { id?: string; songKey: string | null }
    original?: SongRecord
  } = {},
) {
  const credentialsEncrypted = await encryptConnectorCredentials(SECRET, ['MUSIC_U=x'])
  const confirmed = options.confirmed ?? {
    [REC]: { netease: { state: 'checked', trackIds: ['1'] }, qq: { state: 'checked', trackIds: ['1'] } },
    [REC2]: { netease: { state: 'checked', trackIds: ['2'] } },
  }
  const forSong = vi.fn(async (songId: string) => confirmed[songId.replace(/^mb-/, '')])
  const sources = (options.sources ?? [{ id: 's-netease' }])
    .map((item) => ({
      platform: 'netease',
      enabled: true,
      status: 'connected',
      priority: 1,
      credentialsEncrypted,
      ...item,
    }))
    .sort((a, b) => a.priority - b.priority)
  const open = vi.fn((credentials: unknown) => ({ credentials }))
  const platform = { capabilities: ['profiles', 'download'], open }
  const downloads = Object.keys(options.coming ?? {}).map(
    (resourceKey) => ({ resourceKind: 'music_track', resourceKey, status: 'running' }) as DownloadRecord,
  )
  const recorded = new Set<string>()
  const recordOf = (id: string) =>
    options.original?.id === id
      ? options.original
      : {
          id,
          mediaKey: `netease:track:${id.replace('track-', '')}`,
          source: {
            provider: 'netease',
            externalId: id.replace('track-', ''),
            mediaKey: `netease:track:${id.replace('track-', '')}`,
          },
          title: 'Song',
          artists: [],
          album: null,
          coverUrl: null,
          durationMs: null,
          held: false,
          identity: { status: 'matched', songKey: null, albumKey: null },
        }
  const deps = {
    platformTrackIds: { forSong },
    musicDetail: {
      recording: vi.fn(async () => ({
        mediaKey: `airmeta:song:mb-${REC}`,
        title: 'Paranoid Android',
        artists: [{ id: null, name: 'Radiohead', joinPhrase: '' }],
        durationMs: 383_500,
        isrcs: [],
        albumEditions: [],
        album: { mediaKey: `airmeta:album:mb-${RG}` },
      })),
      album: vi.fn(async () => ({
        albumId: `mb-${RG}`,
        externalIds: [{ source: 'musicbrainz', type: 'release-group', id: RG }],
        releaseMbid: null,
        artists: [{ id: null, name: 'Radiohead', joinPhrase: '' }],
        media: [
          {
            position: 1,
            format: null,
            title: null,
            trackCount: 2,
            tracks: [
              {
                position: 1,
                number: '1',
                title: 'Paranoid Android',
                lengthMs: 383_500,
                externalIds: [{ source: 'musicbrainz', type: 'recording', id: REC }],
                songKey: `airmeta:song:mb-${REC}`,
                isrcs: [],
              },
              {
                position: 2,
                number: '2',
                title: 'Airbag',
                lengthMs: 284_000,
                externalIds: [{ source: 'musicbrainz', type: 'recording', id: REC2 }],
                songKey: `airmeta:song:mb-${REC2}`,
                isrcs: [],
              },
            ],
          },
        ],
      })),
      artist: vi.fn(async () => ({
        mediaKey: `airmeta:artist:mb-${ARTIST}`,
        albums: [
          {
            mediaKey: 'airmeta:album:mb-old',
            title: 'Old',
            releaseYear: '1997',
            firstReleaseDate: '1997-05-21',
            coverArt: { frontThumbnailUrl: null, frontUrl: null },
          },
          {
            mediaKey: 'airmeta:album:mb-new',
            title: 'New',
            releaseYear: '2026',
            firstReleaseDate: '2026-12-10',
            coverArt: { frontThumbnailUrl: 't', frontUrl: 'f' },
          },
        ],
      })),
    },
    musicLibraryRepo: {
      listTracks: vi.fn(async () => (options.held ?? []).map((mbid) => ({ songKey: `airmeta:song:mb-${mbid}` }))),
      findAlbum: vi.fn(async () => null),
    },
    connectorsRepo: { listEnabled: vi.fn(async () => []), findByKind: vi.fn(), get: vi.fn() },
    musicSourcesRepo: {
      list: vi.fn(async () => sources),
      findByPlatform: vi.fn(async (id: string) => sources.find((source) => source.platform === id)),
      update: vi.fn(async () => null),
    },
    musicPlatforms: new Map([
      ['netease', { id: 'netease', ...platform }],
      ['qq', { id: 'qq', ...platform }],
      ['profiles-only', { id: 'profiles-only', capabilities: ['profiles'], open }],
    ]),
    events: { publish: vi.fn(async () => undefined) },
    songsRepo: {
      record: vi.fn(async (inputs: SongInput[]) =>
        inputs.map((input) => {
          recorded.add(`${input.provider}:track:${input.externalId}`)
          return `track-${input.externalId}`
        }),
      ),
      identify: vi.fn(async (itemId: string) => ({ itemId, mergedFrom: null })),
      get: vi.fn(async (id: string) => recordOf(id)),
      findByMediaKey: vi.fn(async (mediaKey: string) => {
        if (options.original?.source?.mediaKey === mediaKey || options.original?.mediaKey === mediaKey)
          return options.original
        const coming = options.coming?.[mediaKey]
        if (coming) return { identity: { status: 'matched', albumKey: null, songKey: coming } }
        if (recorded.has(mediaKey)) return recordOf(`track-${mediaKey.split(':').at(-1)}`)
        if (!options.known) return null
        const { id, songKey } = options.known
        const [provider, , externalId] = mediaKey.split(':')
        return {
          ...(id ? { id } : {}),
          mediaKey: songKey,
          source: { provider, externalId, mediaKey },
          identity: { status: 'matched', albumKey: null, songKey },
        }
      }),
    },
  } as unknown as Deps
  const run = (mediaKey: string, now: number, interval: number, overrides?: Partial<RequestRecord>) => {
    const requested = request(mediaKey, overrides)
    return {
      deps,
      env,
      request: requested,
      rules: DEFAULT_FULFILMENT_RULES,
      now,
      interval,
      downloads: async () => downloads,
      note: vi.fn(async () => undefined),
      completeIfHeld: vi.fn(async () => (options.held ?? []).length === 2),
      startSong: (song: WantedSong, key: string) => startSongFromSources(deps, env, requested, song, key),
    } as unknown as FulfilmentRun & { note: ReturnType<typeof vi.fn>; completeIfHeld: ReturnType<typeof vi.fn> }
  }
  return { deps, run, forSong, open }
}

beforeEach(() => {
  vi.mocked(startSourceSongDownload).mockClear()
})

function temporarilyUnavailable(reason: 'risk_control' | 'rate_limited') {
  return new MusicResourceUnavailableError('Temporarily refused by source.', {
    status: 'unknown',
    reason,
    providerCode: null,
    providerDetails: {},
  })
}

describe('temporary source refusals [spec: music/get/song-from-source]', () => {
  it.each([
    'risk_control',
    'rate_limited',
  ] as const)('retries a song after %s without trying another id on that source', async (reason) => {
    vi.mocked(startSourceSongDownload).mockRejectedValueOnce(temporarilyUnavailable(reason))
    const f = await fixture({ confirmed: { [REC]: { netease: { state: 'checked', trackIds: ['1', '2'] } } } })
    const run = f.run(`airmeta:song:mb-${REC}`, NOW, DAY, { fulfilment: 'waiting', fulfilmentMessage: 'no-release' })

    expect(await fulfilSongRequest(run)).toEqual({ kind: 'skipped' })
    expect(run.note).toHaveBeenCalledExactlyOnceWith({
      fulfilment: null,
      fulfilmentMessage: null,
      lastSearchedAt: NOW,
      nextSearchAt: NEXT_SEARCH,
    })
    expect(startSourceSongDownload).toHaveBeenCalledOnce()
  })

  it('retries a playlist song after its original source refuses the request', async () => {
    vi.mocked(startSourceSongDownload).mockRejectedValueOnce(temporarilyUnavailable('risk_control'))
    const f = await fixture({ original: ORIGINAL })
    const run = f.run(ORIGINAL.mediaKey, NOW, DAY, { sourceTrackId: ORIGINAL.id })

    expect(await fulfilSongRequest(run)).toEqual({ kind: 'skipped' })
    expect(run.note).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ nextSearchAt: NEXT_SEARCH }))
    expect(startSourceSongDownload).toHaveBeenCalledOnce()
  })

  it('completes a playlist request if the song is already held when the source refuses it', async () => {
    vi.mocked(startSourceSongDownload).mockRejectedValueOnce(temporarilyUnavailable('risk_control'))
    const f = await fixture({ original: ORIGINAL })
    const run = f.run(ORIGINAL.mediaKey, NOW, DAY, { sourceTrackId: ORIGINAL.id })
    run.completeIfHeld.mockResolvedValueOnce(true)

    expect(await fulfilSongRequest(run)).toEqual({ kind: 'skipped' })
    expect(run.completeIfHeld).toHaveBeenCalledOnce()
    expect(run.note).not.toHaveBeenCalled()
  })

  it('downloads from another source when it can serve the song now', async () => {
    vi.mocked(startSourceSongDownload).mockRejectedValueOnce(temporarilyUnavailable('rate_limited'))
    const f = await fixture({ sources: [{ id: 'first' }, { id: 'second', platform: 'qq', priority: 2 }] })
    const run = f.run(`airmeta:song:mb-${REC}`, NOW, DAY)

    expect(await fulfilSongRequest(run)).toMatchObject({ kind: 'started' })
    expect(vi.mocked(startSourceSongDownload).mock.calls.map(([, , input]) => input.source.source.id)).toEqual([
      'first',
      'second',
    ])
    expect(run.note).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ nextSearchAt: null }))
  })

  it.each([
    true,
    false,
  ])('defers the rest of an album after a refusal (download started: %s) [spec: music/get/album-from-source]', async (started) => {
    const downloads = vi.mocked(startSourceSongDownload)
    if (started) downloads.mockResolvedValueOnce({ id: 'started-song' } as DownloadRecord)
    downloads.mockRejectedValueOnce(temporarilyUnavailable('rate_limited'))
    const f = await fixture()
    const run = f.run(`airmeta:album:mb-${RG}`, NOW, DAY)

    expect(await fulfilAlbumFromSources(run)).toEqual(
      started ? { kind: 'started', downloadIds: ['started-song'] } : { kind: 'skipped' },
    )
    expect(run.note).toHaveBeenCalledExactlyOnceWith({
      fulfilment: null,
      fulfilmentMessage: null,
      lastSearchedAt: NOW,
      nextSearchAt: NEXT_SEARCH,
    })
    expect(downloads).toHaveBeenCalledTimes(started ? 2 : 1)
  })
})

describe('playlist requests [spec: music/playlists/request-with-original, music/playlists/request-by-synced-id]', () => {
  it.each([
    'unavailable',
    'pending',
  ] as const)('retries NetEase provider_unavailable at Retry-After while another catalog is %s', async (state) => {
    vi.mocked(startSourceSongDownload).mockRejectedValueOnce(new MusicResourceUnavailableError('Provider unavailable.'))
    const f = await fixture({
      original: ORIGINAL,
      sources: [{ id: 'netease' }, { id: 'qq', platform: 'qq', priority: 2 }],
      confirmed: { [REC]: { qq: { state, trackIds: [], retryAfterSeconds: 47 } } },
    })
    const run = f.run(ORIGINAL.mediaKey, NOW, 3_600_000, { sourceTrackId: ORIGINAL.id })
    await expect(fulfilSongRequest(run)).rejects.toMatchObject({ name: 'MetadataPendingError', retryAfterSeconds: 47 })
    expect(run.note).toHaveBeenCalledExactlyOnceWith({
      fulfilment: null,
      fulfilmentMessage: null,
      lastSearchedAt: NOW,
      nextSearchAt: NOW + 47_000,
    })
    expect(startSourceSongDownload).toHaveBeenCalledOnce()
  })

  it('uses track 287319 even if reverse mappings and recording details are unavailable', async () => {
    const f = await fixture({
      original: {
        ...ORIGINAL,
        mediaKey: 'netease:track:287319',
        identity: { status: 'pending', songKey: null, albumKey: null },
      },
    })
    const run = f.run('netease:track:287319', NOW, 3_600_000, { sourceTrackId: ORIGINAL.id })

    expect(await fulfilSongRequest(run)).toMatchObject({ kind: 'started' })
    expect(startSourceSongDownload).toHaveBeenCalledWith(
      f.deps,
      env,
      expect.objectContaining({
        track: expect.objectContaining({ source: expect.objectContaining({ externalId: '287319' }) }),
      }),
    )
    expect(f.deps.musicDetail?.recording).not.toHaveBeenCalled()
    expect(f.forSong).not.toHaveBeenCalled()
    expect(f.deps.songsRepo.identify).not.toHaveBeenCalled()
  })

  it.each([
    false,
    true,
  ])('uses the confirmed QQ Music ID when NetEase cannot serve it (configured: %s)', async (enabled) => {
    if (enabled) {
      vi.mocked(startSourceSongDownload).mockRejectedValueOnce(new MusicResourceUnavailableError('Preview only.'))
    }
    const f = await fixture({
      original: ORIGINAL,
      sources: [
        { id: 'netease', enabled },
        { id: 'qq', platform: 'qq', priority: 2 },
      ],
      confirmed: { [REC]: { qq: { state: 'checked', trackIds: ['qq-confirmed'] } } },
    })
    const run = f.run(`airmeta:song:mb-${REC}`, NOW, 3_600_000, { sourceTrackId: ORIGINAL.id })

    expect(await fulfilSongRequest(run)).toMatchObject({ kind: 'started' })
    expect(f.deps.songsRepo.record).toHaveBeenCalledExactlyOnceWith([
      expect.objectContaining({ provider: 'qq', externalId: 'qq-confirmed' }),
    ])
    expect(f.deps.songsRepo.identify).not.toHaveBeenCalledWith(ORIGINAL.id, expect.anything(), expect.anything())
  })
})

it('prefers a confirmed track from the requested MusicBrainz edition of the AirMeta album within a source [spec: music/get/configured-source-fallback]', async () => {
  const f = await fixture({
    confirmed: {
      [REC]: {
        netease: {
          state: 'checked',
          trackIds: ['unplaced', 'album', 'edition'],
          editions: {
            album: { releaseGroupMbid: RG, releaseMbid: null },
            edition: { releaseGroupMbid: RG, releaseMbid: REC2 },
          },
        },
      },
    },
  })
  await startSongFromSources(
    f.deps,
    env,
    request(`airmeta:song:mb-${REC}`),
    {
      songKey: `airmeta:song:mb-${REC}`,
      albumKey: `airmeta:album:mb-${RG}`,
      albumExternalIds: [{ source: 'musicbrainz', type: 'release-group', id: RG }],
      releaseMbid: REC2,
      title: 'Paranoid Android',
      artists: ['Radiohead'],
      lengthMs: 383_500,
      disambiguation: null,
    },
    'edition',
  )
  expect(f.deps.songsRepo.record).toHaveBeenCalledExactlyOnceWith([expect.objectContaining({ externalId: 'edition' })])
})

describe('song requests [spec: music/get/song-from-source]', () => {
  it('skips the source track whose files were rejected and takes another id AirMeta confirmed', async () => {
    const f = await fixture({ confirmed: { [REC]: { netease: { state: 'checked', trackIds: ['1', '2'] } } } })
    const wanted = {
      songKey: `airmeta:song:mb-${REC}`,
      albumKey: `airmeta:album:mb-${RG}`,
      title: 'Paranoid Android',
      artists: ['Radiohead'],
      lengthMs: 383_500,
      disambiguation: null,
    }
    await startSongFromSources(
      f.deps,
      env,
      request(`airmeta:song:mb-${REC}`),
      wanted,
      'retry',
      new Set(['netease:track:1']),
    )
    expect(f.deps.songsRepo.record).toHaveBeenCalledWith([expect.objectContaining({ externalId: '2' })])
  })

  it('fetches the song by the id AirMeta confirmed for its AirMeta song, filed under its AirMeta album, and that download completes the request', async () => {
    const f = await fixture()

    const run = f.run(`airmeta:song:mb-${REC}`, NOW, 3_600_000)
    const outcome = await fulfilSongRequest(run)

    expect(outcome).toEqual({ kind: 'started', downloadIds: [`download-request:request-1:${NOW}`] })
    expect(f.forSong).toHaveBeenCalledWith(`mb-${REC}`)
    expect(f.deps.songsRepo.record).toHaveBeenCalledWith([
      expect.objectContaining({
        provider: 'netease',
        externalId: '1',
        title: 'Paranoid Android',
        artists: ['Radiohead'],
        durationMs: 383_500,
      }),
    ])
    expect(f.deps.songsRepo.identify).toHaveBeenCalledWith(
      'track-1',
      expect.objectContaining({
        songKey: `airmeta:song:mb-${REC}`,
        albumKey: `airmeta:album:mb-${RG}`,
      }),
      expect.any(Number),
    )
    expect(vi.mocked(startSourceSongDownload).mock.calls[0]?.[2]).toMatchObject({ requestId: 'request-1' })
    expect(run.note).toHaveBeenCalledWith(expect.objectContaining({ nextSearchAt: null }))
  })

  it('searches the sources that are on in their order, and passes one that cannot serve the full song', async () => {
    vi.mocked(startSourceSongDownload).mockRejectedValueOnce(new MusicResourceUnavailableError('VIP only.'))
    const f = await fixture({
      sources: [
        { id: 's-second', platform: 'qq', priority: 2 },
        { id: 's-first', platform: 'netease', priority: 1 },
      ],
    })

    await fulfilSongRequest(f.run(`airmeta:song:mb-${REC}`, NOW, 3_600_000))
    const tried = vi.mocked(startSourceSongDownload).mock.calls.map(([, , input]) => input.source.source.id)
    expect(tried).toEqual(['s-first', 's-second'])
    expect(f.open).toHaveBeenCalledWith(['MUSIC_U=x'], { proxy: null })
    expect(f.deps.connectorsRepo.listEnabled).not.toHaveBeenCalled()
    expect(f.deps.connectorsRepo.findByKind).not.toHaveBeenCalled()
  })

  it('skips sources that are off, signed out or cannot download, and marks one whose sign-in cannot be read', async () => {
    const f = await fixture({
      sources: [
        { id: 's-off', platform: 'netease', enabled: false },
        { id: 's-signed-out', platform: 'qq', status: 'reauth_required' },
        { id: 's-profiles', platform: 'profiles-only' },
      ],
    })
    expect(await fulfilSongRequest(f.run(`airmeta:song:mb-${REC}`, NOW, 3_600_000))).toEqual({
      kind: 'waiting',
      message: 'no-release',
    })
    expect(f.forSong).not.toHaveBeenCalled()

    const failing = await fixture({ sources: [{ id: 's-error', status: 'error' }] })
    await fulfilSongRequest(failing.run(`airmeta:song:mb-${REC}`, NOW, 3_600_000))
    expect(vi.mocked(startSourceSongDownload).mock.calls.map(([, , input]) => input.source.source.id)).toEqual([
      's-error',
    ])

    vi.mocked(startSourceSongDownload).mockClear()
    const unreadable = await fixture({
      sources: [
        {
          id: 's-old-secret',
          platform: 'qq',
          priority: 1,
          credentialsEncrypted: await encryptConnectorCredentials('an-older-connector-secret-of-32-characters', [
            'MUSIC_U=x',
          ]),
        },
        { id: 's-netease', platform: 'netease', priority: 2 },
      ],
    })
    await fulfilSongRequest(unreadable.run(`airmeta:song:mb-${REC}`, NOW, 3_600_000))
    expect(vi.mocked(startSourceSongDownload).mock.calls.map(([, , input]) => input.source.source.id)).toEqual([
      's-netease',
    ])
    expect(unreadable.deps.musicSourcesRepo.update).toHaveBeenCalledWith(
      's-old-secret',
      expect.objectContaining({ status: 'reauth_required' }),
      expect.any(Number),
    )

    const malformed = await fixture({ sources: [{ id: 's-bad', credentialsEncrypted: 'v0.bad' }] })
    await expect(fulfilSongRequest(malformed.run(`airmeta:song:mb-${REC}`, NOW, 3_600_000))).rejects.toThrow(
      'unsupported format',
    )
  })

  it('passes a source AirMeta confirmed no id in, and fetches the song from the next', async () => {
    const f = await fixture({
      sources: [
        { id: 's-first', platform: 'netease', priority: 1 },
        { id: 's-second', platform: 'qq', priority: 2 },
      ],
      confirmed: {
        [REC]: { netease: { state: 'checked', trackIds: [] }, qq: { state: 'checked', trackIds: ['7'] } },
      },
    })

    const outcome = await fulfilSongRequest(f.run(`airmeta:song:mb-${REC}`, NOW, 3_600_000))

    expect(outcome).toEqual({ kind: 'started', downloadIds: [`download-request:request-1:${NOW}`] })
    const tried = vi.mocked(startSourceSongDownload).mock.calls.map(([, , input]) => input.source.source.id)
    expect(tried).toEqual(['s-second'])
  })

  it('waits, searching no source, when AirMeta confirmed no id, could not ask a catalog, or cannot be read', async () => {
    const waiting = { kind: 'waiting', message: 'no-release' }
    const answers: Record<string, RecordingPlatformTracks | undefined>[] = [
      { [REC]: { netease: { state: 'checked', trackIds: [] } } },
      { [REC]: { netease: { state: 'unavailable', trackIds: [] } } },
      { [REC]: {} },
      { [REC]: undefined },
    ]
    for (const confirmed of answers) {
      const none = await fixture({ confirmed })
      expect(await fulfilSongRequest(none.run(`airmeta:song:mb-${REC}`, NOW, 3_600_000))).toEqual(waiting)
      expect(none.deps.songsRepo.record).not.toHaveBeenCalled()
    }
    const down = await fixture()
    down.forSong.mockRejectedValueOnce(new Error('AirMeta batch failed: 503'))
    expect(await fulfilSongRequest(down.run(`airmeta:song:mb-${REC}`, NOW, 3_600_000))).toEqual(waiting)
    const unwired = await fixture()
    ;(unwired.deps as { platformTrackIds?: unknown }).platformTrackIds = undefined
    expect(await fulfilSongRequest(unwired.run(`airmeta:song:mb-${REC}`, NOW, 3_600_000))).toEqual(waiting)
    expect(startSourceSongDownload).not.toHaveBeenCalled()
    const unset = await fixture({ sources: [] })
    expect(await fulfilSongRequest(unset.run(`airmeta:song:mb-${REC}`, NOW, 3_600_000))).toEqual({
      kind: 'waiting',
      message: 'no-release',
    })
  })

  it('tries the song again soon, not as no-release, when AirMeta cannot answer the reverse lookup [spec: music/get/song-from-source]', async () => {
    const f = await fixture()
    f.forSong.mockRejectedValueOnce(new MetadataBusyError(60))
    const run = f.run(`airmeta:song:mb-${REC}`, NOW, 3_600_000)
    expect(await fulfilSongRequest(run)).toEqual({ kind: 'skipped' })
    expect(run.note).toHaveBeenCalledWith({
      fulfilment: null,
      fulfilmentMessage: null,
      lastSearchedAt: NOW,
      nextSearchAt: NOW + 30 * 60 * 1000,
    })
    expect(startSourceSongDownload).not.toHaveBeenCalled()
  })

  it('does not take a source song a playlist identified as another song, nor change its identity', async () => {
    const f = await fixture({ known: { songKey: 'airmeta:song:mb-someone-else' } })
    const outcome = await fulfilSongRequest(f.run(`airmeta:song:mb-${REC}`, NOW, 3_600_000))
    expect(outcome).toEqual({ kind: 'waiting', message: 'no-release' })
    expect(f.deps.songsRepo.record).not.toHaveBeenCalled()
  })

  it('downloads a song a synced playlist already holds by its stored id, without renaming it', async () => {
    const f = await fixture({ known: { id: 'track-1', songKey: `airmeta:song:mb-${REC}` } })
    const outcome = await fulfilSongRequest(f.run(`airmeta:song:mb-${REC}`, NOW, 3_600_000))
    expect(outcome).toEqual({ kind: 'started', downloadIds: [`download-request:request-1:${NOW}`] })
    expect(f.deps.songsRepo.record).not.toHaveBeenCalled()
    expect(f.deps.songsRepo.identify).toHaveBeenCalledWith('track-1', expect.anything(), expect.any(Number))
  })
})

describe('when MusicBrainz is busy [spec: music/get/song-from-source]', () => {
  it('asks once, and leaves the song for the next run as it stands when MusicBrainz cannot answer', async () => {
    const f = await fixture()
    const busy = new MusicProviderError('busy', 503, 'MUSICBRAINZ_REQUEST_FAILED')
    const recording = vi.mocked(f.deps.musicDetail.recording)
    recording.mockRejectedValue(busy)
    const run = f.run(`airmeta:song:mb-${REC}`, NOW, 3_600_000)
    expect(await fulfilSongRequest(run)).toEqual({ kind: 'skipped' })
    expect(recording).toHaveBeenCalledOnce()
    expect(run.note).toHaveBeenCalledWith({
      fulfilment: null,
      fulfilmentMessage: null,
      lastSearchedAt: NOW,
      nextSearchAt: NOW + 30 * 60 * 1000,
    })

    vi.mocked(f.deps.musicDetail.album).mockRejectedValue(busy)
    expect(await fulfilAlbumFromSources(f.run(`airmeta:album:mb-${RG}`, NOW, 1))).toEqual({
      kind: 'skipped',
    })
    expect(f.deps.musicDetail.album).toHaveBeenCalledOnce()
    expect(startSourceSongDownload).not.toHaveBeenCalled()
  })
})

describe('albums no indexer has [spec: music/get/album-from-source]', () => {
  it('uses different sources for missing recordings on the same album [spec: music/get/album-sources-in-order]', async () => {
    const f = await fixture({
      sources: [
        { id: 'netease', priority: 1 },
        { id: 'qq', platform: 'qq', priority: 2 },
      ],
      confirmed: {
        [REC]: { netease: { state: 'checked', trackIds: ['1'] } },
        [REC2]: { qq: { state: 'checked', trackIds: ['2'] } },
      },
    })
    const outcome = await fulfilAlbumFromSources(f.run(`airmeta:album:mb-${RG}`, NOW, 3_600_000))
    expect(outcome).toMatchObject({ kind: 'started', downloadIds: expect.arrayContaining([expect.any(String)]) })
    expect(vi.mocked(startSourceSongDownload).mock.calls.map(([, , input]) => input.source.platform.id)).toEqual([
      'netease',
      'qq',
    ])
  })

  it('fetches each song the library does not hold and that is not on its way', async () => {
    const f = await fixture({ coming: { 'netease:track:1': `airmeta:song:mb-${REC}` } })

    const outcome = await fulfilAlbumFromSources(f.run(`airmeta:album:mb-${RG}`, NOW, 1))

    expect(outcome).toEqual({ kind: 'started', downloadIds: [`download-request:request-1:song:mb-${REC2}:${NOW}`] })
  })

  it('fills an album song by song once a song came from the sources or a release left songs out', () => {
    const download = (resourceKind: string, status: string) => ({ resourceKind, status }) as DownloadRecord
    expect(fillingSongBySong([])).toBe(false)
    expect(fillingSongBySong([download('release', 'running')])).toBe(false)
    expect(fillingSongBySong([download('music_track', 'failed')])).toBe(true)
    expect(fillingSongBySong([download('release', 'completed')])).toBe(true)
  })

  it('starts further along the album each run, so a song no source serves does not hold up the rest', async () => {
    const f = await fixture({
      confirmed: {
        [REC]: { netease: { state: 'checked', trackIds: [] } },
        [REC2]: { netease: { state: 'checked', trackIds: ['2'] } },
      },
    })
    const step = 30 * 60 * 1000
    const first = await fulfilAlbumFromSources(f.run(`airmeta:album:mb-${RG}`, 0, 1))
    expect(first).toEqual({ kind: 'started', downloadIds: [`download-request:request-1:song:mb-${REC2}:0`] })
    vi.mocked(startSourceSongDownload).mockClear()
    f.forSong.mockClear()
    await fulfilAlbumFromSources(f.run(`airmeta:album:mb-${RG}`, step, 1))
    expect(f.forSong.mock.calls[0]?.[0]).toBe(`mb-${REC2}`)
  })

  it('fills the rest and retries a song whose reverse lookup is busy [spec: music/get/album-from-source]', async () => {
    const f = await fixture({
      confirmed: {
        [REC2]: { netease: { state: 'checked', trackIds: ['2'] } },
      },
    })
    f.forSong.mockRejectedValueOnce(new MetadataBusyError(60))
    const outcome = await fulfilAlbumFromSources(f.run(`airmeta:album:mb-${RG}`, 0, 1))
    expect(outcome).toEqual({ kind: 'started', downloadIds: [`download-request:request-1:song:mb-${REC2}:0`] })
  })

  it('completes the album once the library holds every song', async () => {
    const f = await fixture({ held: [REC, REC2] })
    const run = f.run(`airmeta:album:mb-${RG}`, NOW, 1)
    expect(await fulfilAlbumFromSources(run)).toEqual({ kind: 'skipped' })
    expect(run.completeIfHeld).toHaveBeenCalledOnce()
    expect(startSourceSongDownload).not.toHaveBeenCalled()
  })
})
