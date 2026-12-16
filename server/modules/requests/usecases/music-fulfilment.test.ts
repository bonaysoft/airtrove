import type { Env } from '@server/env'
import { type DownloadRecord, IndexerSearchError } from '@server/modules/acquisition'
import type { SongRecord } from '@server/modules/library'
import { MusicProviderError } from '@server/modules/metadata'
import type { Deps } from '@server/modules/subscriptions/usecases/deps'
import { DEFAULT_FULFILMENT_RULES, pickRelease } from '@shared/fulfilment-rules'
import type { IndexerSearchItem } from '@shared/types/acquisition'
import { describe, expect, it, vi } from 'vitest'
import type { RequestRecord } from '../ports'
import type { Found, FulfilmentRun } from './kinds/kind'
import { fillingSongBySong, fulfilAlbumSongBySong, fulfilSongRequest } from './music-fulfilment'

vi.mock('@server/modules/metadata', async (original) => ({
  ...(await original<typeof import('@server/modules/metadata')>()),
}))

const env = {} as Env
const NOW = Date.parse('2026-12-04T00:00:00.000Z')
const DAY = 24 * 60 * 60 * 1000
const NEXT_SEARCH = NOW + 30 * 60 * 1000
const REC = '11111111-1111-4111-8111-111111111111'
const REC2 = '22222222-2222-4222-8222-222222222222'
const RG = '33333333-3333-4333-8333-333333333333'
const SONG = `airmeta:song:mb-${REC}`
const SONG2 = `airmeta:song:mb-${REC2}`
const ALBUM = `airmeta:album:mb-${RG}`
const ORIGINAL: SongRecord = {
  id: 'original-track',
  mediaKey: SONG,
  source: { provider: 'netease', externalId: '287319', mediaKey: 'netease:track:287319' },
  title: 'Song on the playlist',
  artists: ['Radiohead'],
  album: null,
  coverUrl: null,
  durationMs: 383_500,
  held: false,
  identity: { status: 'matched', songKey: SONG, albumKey: ALBUM },
}

function request(mediaKey: string, overrides: Partial<RequestRecord> = {}): RequestRecord {
  return {
    id: 'request-1',
    requestedByUserId: 'member-1',
    requesterName: 'Member',
    itemId: 'item-1',
    asked: null,
    itemType: mediaKey.includes(':album:') ? 'MusicAlbum' : 'Audio',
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

function file(title: string): IndexerSearchItem {
  return {
    id: `guid:${title}`,
    downloadTarget: null,
    title,
    fileName: null,
    indexer: 'AirIndex',
    size: 30_000_000,
    seeders: null,
    leechers: null,
    files: null,
    protocol: 'http',
    publishDate: null,
    downloadUrl: 'https://index.test/dl/token',
    magnetUrl: null,
    infoUrl: null,
    infoHash: null,
    categories: [],
    categoryIds: [3000],
    indexerFlags: [],
    imdbId: null,
    tmdbId: null,
    tvdbId: null,
  }
}

function fixture(
  options: {
    releases?: IndexerSearchItem[]
    held?: string[]
    downloads?: Array<Partial<DownloadRecord>>
    original?: SongRecord
    pendingIds?: boolean
  } = {},
) {
  const releases = options.releases ?? [
    file('Radiohead - Paranoid Android [MP3 320]'),
    file('Radiohead - Paranoid Android [FLAC]'),
    file('Radiohead - Airbag [FLAC]'),
  ]
  const track = (position: number, title: string, songKey: string) => ({
    position,
    number: String(position),
    title,
    lengthMs: 1000,
    externalIds: [],
    songKey,
    isrcs: [],
  })
  const deps = {
    musicDetail: {
      recording: vi.fn(async () => ({
        mediaKey: SONG,
        title: 'Paranoid Android',
        artists: [{ id: null, name: 'Radiohead', joinPhrase: '' }],
        durationMs: 383_500,
        isrcs: [],
        albumEditions: [],
        album: { mediaKey: ALBUM, title: 'OK Computer' },
      })),
      album: vi.fn(async () => ({
        albumId: `mb-${RG}`,
        title: 'OK Computer',
        externalIds: [],
        releaseMbid: null,
        artists: [{ id: null, name: 'Radiohead', joinPhrase: '' }],
        media: [
          {
            position: 1,
            format: null,
            title: null,
            trackCount: 2,
            tracks: [track(1, 'Paranoid Android', SONG), track(2, 'Airbag', SONG2)],
          },
        ],
      })),
    },
    musicLibraryRepo: {
      listTracks: vi.fn(async () => (options.held ?? []).map((songKey) => ({ songKey }))),
    },
    musicIds: {
      get: vi.fn(async () => (options.pendingIds ? null : { airmeta: { song: `mb-${REC}`, album: `mb-${RG}` } })),
    },
    events: { publish: vi.fn(async () => undefined) },
    songsRepo: {
      get: vi.fn(async (id: string) => (options.original?.id === id ? options.original : null)),
      identify: vi.fn(async (itemId: string) => ({ itemId, mergedFrom: null })),
      findByMediaKey: vi.fn(async () => null),
    },
  } as unknown as Deps
  const downloads = (options.downloads ?? []).map((download) => ({ spec: {}, ...download }) as DownloadRecord)
  const run = (mediaKey: string, now: number, overrides?: Partial<RequestRecord>) => {
    const search = vi.fn(async (plan: Found['plan']): Promise<Found> => {
      const choice = pickRelease(DEFAULT_FULFILMENT_RULES, plan.target, releases)
      return { plan, outcome: { choice, indexerId: choice ? 'airindex' : null, releases, answered: true } }
    })
    const start = vi.fn(async (_found: Found, attempt: string) => ({ id: `download-${attempt}` }) as DownloadRecord)
    const take = vi.fn(async (found: Found) =>
      found.outcome.choice
        ? { kind: 'started' as const, downloadIds: [`download-${now}`] }
        : { kind: 'waiting' as const, message: 'no-release' as const },
    )
    return {
      deps,
      env,
      request: request(mediaKey, overrides),
      rules: DEFAULT_FULFILMENT_RULES,
      now,
      interval: DAY,
      downloads: async () => downloads,
      note: vi.fn(async () => undefined),
      completeIfHeld: vi.fn(async () => (options.held ?? []).length === 2),
      search,
      start,
      take,
    } as unknown as FulfilmentRun & {
      note: ReturnType<typeof vi.fn>
      completeIfHeld: ReturnType<typeof vi.fn>
      search: typeof search
      start: typeof start
      take: typeof take
    }
  }
  return { deps, run }
}

const chosen = (found: Found | undefined) => found?.outcome.choice?.release.title

describe('song requests [spec: music/get/song-from-indexers]', () => {
  it('searches the indexers by artist and title and starts the release the rules pick, filed under its AirMeta album', async () => {
    const run = fixture().run(SONG, NOW)

    expect(await fulfilSongRequest(run)).toEqual({ kind: 'started', downloadIds: [`download-${NOW}`] })
    const [plan] = run.search.mock.calls[0] ?? []
    expect(plan).toMatchObject({
      inputs: [{ query: 'Radiohead Paranoid Android' }, { query: 'Radiohead Paranoid Android' }],
      fileAs: { mediaKey: ALBUM, songKey: SONG },
    })
    expect(chosen(run.take.mock.calls[0]?.[0])).toBe('Radiohead - Paranoid Android [FLAC]')
  })

  it('waits for a release when no indexer lists the song, and for a song on no album without searching', async () => {
    const f = fixture({ releases: [file('Radiohead - Airbag [FLAC]')] })
    expect(await fulfilSongRequest(f.run(SONG, NOW))).toEqual({ kind: 'waiting', message: 'no-release' })

    vi.mocked(f.deps.musicDetail.recording).mockResolvedValueOnce({ title: 'x', artists: [], album: null } as never)
    const unfiled = f.run(SONG, NOW)
    expect(await fulfilSongRequest(unfiled)).toEqual({ kind: 'waiting', message: 'no-release' })
    expect(unfiled.search).not.toHaveBeenCalled()
  })

  it('leaves a song alone while its download runs, and one whose filing failed', async () => {
    const f = fixture({ downloads: [{ status: 'running', resourceKind: 'release', spec: { songKey: SONG } as never }] })
    const downloading = f.run(SONG, NOW)
    expect(await fulfilSongRequest(downloading)).toEqual({ kind: 'skipped' })
    expect(downloading.note).toHaveBeenCalledWith(expect.objectContaining({ nextSearchAt: null }))
    const failed = fixture().run(SONG, NOW, { fulfilmentMessage: 'filing-failed' })
    expect(await fulfilSongRequest(failed)).toEqual({ kind: 'skipped' })
    expect([...downloading.search.mock.calls, ...failed.search.mock.calls]).toEqual([])
  })

  it('asks MusicBrainz once, and leaves the song for the next run when it cannot answer', async () => {
    const f = fixture()
    const busy = new MusicProviderError('busy', 503, 'MUSICBRAINZ_REQUEST_FAILED')
    const recording = vi.mocked(f.deps.musicDetail.recording)
    recording.mockRejectedValue(busy)
    const run = f.run(SONG, NOW)
    expect(await fulfilSongRequest(run)).toEqual({ kind: 'skipped' })
    expect(recording).toHaveBeenCalledOnce()
    expect(run.note).toHaveBeenCalledWith({
      fulfilment: null,
      fulfilmentMessage: null,
      lastSearchedAt: NOW,
      nextSearchAt: NEXT_SEARCH,
    })
    expect(run.search).not.toHaveBeenCalled()
  })
})

describe('playlist songs [spec: music/playlists/request-by-synced-id, music/playlists/filed-when-known]', () => {
  it('searches for a synced song by its own title and artists, filed under the AirMeta song it was identified as', async () => {
    const f = fixture({ original: ORIGINAL, releases: [file('Radiohead - Song on the playlist [FLAC]')] })
    const run = f.run(ORIGINAL.mediaKey, NOW, { sourceTrackId: ORIGINAL.id })

    expect(await fulfilSongRequest(run)).toMatchObject({ kind: 'started' })
    expect(run.search.mock.calls[0]?.[0]).toMatchObject({
      inputs: [{ query: 'Radiohead Song on the playlist' }, expect.anything()],
      fileAs: { mediaKey: ALBUM, songKey: SONG },
    })
    expect(f.deps.musicDetail.recording).not.toHaveBeenCalled()
  })

  it('identifies a synced song AirMeta has not matched yet, and asks again when AirMeta is still checking', async () => {
    const pending = { ...ORIGINAL, identity: { status: 'pending' as const, songKey: null, albumKey: null } }
    const matched = fixture({ original: pending, releases: [file('Radiohead - Song on the playlist [FLAC]')] })
    expect(await fulfilSongRequest(matched.run(SONG, NOW, { sourceTrackId: ORIGINAL.id }))).toMatchObject({
      kind: 'started',
    })
    expect(matched.deps.songsRepo.identify).toHaveBeenCalledWith(ORIGINAL.id, expect.anything(), expect.any(Number))

    const checking = fixture({ original: pending, pendingIds: true })
    const run = checking.run(SONG, NOW, { sourceTrackId: ORIGINAL.id })
    await expect(fulfilSongRequest(run)).rejects.toMatchObject({ name: 'MetadataPendingError' })
    expect(run.note).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ nextSearchAt: expect.any(Number) }))
    expect(run.search).not.toHaveBeenCalled()
  })
})

describe('albums no indexer lists whole [spec: music/get/album-song-by-song]', () => {
  it('searches for each song the library does not hold and that is not on its way, and starts its release', async () => {
    const f = fixture({ downloads: [{ status: 'running', resourceKind: 'release', spec: { songKey: SONG } as never }] })
    const run = f.run(ALBUM, NOW)

    expect(await fulfilAlbumSongBySong(run)).toEqual({
      kind: 'started',
      downloadIds: [`download-song:mb-${REC2}:${NOW}`],
    })
    expect(run.search).toHaveBeenCalledOnce()
    expect(chosen(run.start.mock.calls[0]?.[0])).toBe('Radiohead - Airbag [FLAC]')
    expect(run.start.mock.calls[0]?.[0].plan.fileAs).toEqual({ mediaKey: ALBUM, songKey: SONG2 })
    expect(run.note).toHaveBeenCalledWith(expect.objectContaining({ nextSearchAt: NEXT_SEARCH }))
  })

  it('starts further along the album each run, so a song no indexer lists does not hold up the rest', async () => {
    const f = fixture({ releases: [file('Radiohead - Airbag [FLAC]')] })
    const step = 30 * 60 * 1000
    const first = f.run(ALBUM, 0)
    expect(await fulfilAlbumSongBySong(first)).toEqual({ kind: 'started', downloadIds: [`download-song:mb-${REC2}:0`] })
    expect(first.note).toHaveBeenCalledWith(expect.objectContaining({ fulfilment: null }))
    const next = f.run(ALBUM, step)
    await fulfilAlbumSongBySong(next)
    expect(next.search.mock.calls[0]?.[0].fileAs?.songKey).toBe(SONG2)
  })

  it('keeps the songs it started when an indexer stops answering, and waits when none is listed', async () => {
    const f = fixture()
    const run = f.run(ALBUM, 0)
    run.search.mockImplementationOnce(async (plan) => ({
      plan,
      outcome: {
        choice: pickRelease(DEFAULT_FULFILMENT_RULES, plan.target, [file('Radiohead - Paranoid Android [FLAC]')]),
        indexerId: 'airindex',
        releases: [],
        answered: true,
      },
    }))
    run.search.mockRejectedValueOnce(new IndexerSearchError('down'))
    expect(await fulfilAlbumSongBySong(run)).toEqual({ kind: 'started', downloadIds: [`download-song:mb-${REC}:0`] })

    const none = fixture({ releases: [] }).run(ALBUM, NOW)
    expect(await fulfilAlbumSongBySong(none)).toEqual({ kind: 'waiting', message: 'no-release' })
  })

  it('completes the album once the library holds every song', async () => {
    const run = fixture({ held: [SONG, SONG2] }).run(ALBUM, NOW)
    expect(await fulfilAlbumSongBySong(run)).toEqual({ kind: 'skipped' })
    expect(run.completeIfHeld).toHaveBeenCalledOnce()
    expect(run.search).not.toHaveBeenCalled()
  })

  it('fills an album song by song once a song release started or a release left songs out', () => {
    const download = (resourceKind: string, status: string, spec = {}) =>
      ({ resourceKind, status, spec }) as DownloadRecord
    expect(fillingSongBySong([])).toBe(false)
    expect(fillingSongBySong([download('release', 'running')])).toBe(false)
    expect(fillingSongBySong([download('release', 'failed', { songKey: SONG })])).toBe(true)
    expect(fillingSongBySong([download('music_track', 'failed')])).toBe(true)
    expect(fillingSongBySong([download('release', 'completed')])).toBe(true)
  })
})
