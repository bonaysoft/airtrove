import type { ArchivedFile } from '@server/kernel/domain/media-file'
import { NoArchivableFilesError } from '@server/kernel/errors'
import type { DownloadRecord } from '@server/modules/acquisition'
import type { MusicLibraryAlbumRecord } from '@server/modules/library/ports'
import { createMemoryLibraryCatalog } from '@server/modules/library/testing'
import { testMediaKinds } from '@server/test-support/media-kinds'
import { DEFAULT_FULFILMENT_RULES } from '@shared/fulfilment-rules'
import type { MusicAlbumDetails } from '@shared/types/metadata'
import type { MusicBrainzMatch } from '@shared/types/shelf'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Deps } from '../deps'

const music = testMediaKinds.music

afterEach(() => vi.restoreAllMocks())

vi.mock('@server/modules/metadata/usecases/sources', async (original) => ({
  ...(await original<typeof import('@server/modules/metadata/usecases/sources')>()),
  resolveMusicTargets: async () => ({ musicbrainz: { baseUrl: 'mb' } }),
}))

const GROUP = 'b1392450-e666-3926-a536-22c65f834433'
const ALBUM_KEY = `musicbrainz:release-group:${GROUP}`
const ARTIST = 'a74b1b7f-71a5-4011-9441-d0b5e4122711'

function album(overrides: Partial<MusicAlbumDetails> = {}): MusicAlbumDetails {
  return {
    mediaKey: ALBUM_KEY,
    provider: 'musicbrainz',
    resourceType: 'release-group',
    mbid: GROUP,
    releaseGroupMbid: GROUP,
    title: 'OK Computer',
    artist: 'Radiohead',
    artists: [{ id: 'a74b1b7f-71a5-4011-9441-d0b5e4122711', name: 'Radiohead', joinPhrase: '' }],
    firstReleaseDate: '1997-05-21',
    releaseYear: '1997',
    releaseDate: '1997-05-21',
    country: null,
    primaryType: 'Album',
    secondaryTypes: [],
    disambiguation: null,
    coverArt: { frontUrl: null, frontThumbnailUrl: 'https://cover/250', backUrl: null, backThumbnailUrl: null },
    detailMediaKey: ALBUM_KEY,
    releaseMbid: null,
    preferredRelease: {
      mbid: GROUP,
      mediaKey: ALBUM_KEY,
      title: 'OK Computer',
      date: null,
      country: null,
      status: null,
      barcode: null,
      formats: [],
    },
    releases: [],
    barcode: null,
    aliases: [],
    formats: [],
    media: [
      {
        position: 1,
        format: 'CD',
        title: null,
        trackCount: 2,
        tracks: [
          { position: 1, number: '1', title: 'Airbag', lengthMs: 1000, recordingMediaKey: null, isrcs: [] },
          { position: 2, number: '2', title: 'Paranoid Android', lengthMs: 2000, recordingMediaKey: null, isrcs: [] },
        ],
      },
    ] as unknown as MusicAlbumDetails['media'],
    ...overrides,
  } as MusicAlbumDetails
}

function archived(overrides: Partial<ArchivedFile> = {}): ArchivedFile {
  return {
    downloadId: 'download-1',
    mediaKey: ALBUM_KEY,
    releaseTitle: 'Radiohead - OK Computer',
    infoHash: null,
    storageId: 'storage-1',
    objectKey: 'Music/Radiohead/OK Computer (1997)/02 Paranoid Android.flac',
    fileName: '02 Paranoid Android.flac',
    contentType: 'audio/flac',
    sizeBytes: 10,
    fileIdx: 1,
    ...overrides,
  }
}

function fakeDeps(details: (key: string) => Promise<MusicAlbumDetails> = async () => album()) {
  const known = new Map<string, MusicLibraryAlbumRecord>()
  const songs = new Map<string, MusicBrainzMatch>()
  const detailsSpy = vi.fn(details)
  const described = vi.fn(async () => undefined)
  const deps = {
    libraryCatalog: { describe: described },
    musicLibraryRepo: { findAlbum: async (key: string) => known.get(key) ?? null },
    songsRepo: {
      async findByMediaKey(mediaKey: string) {
        const musicbrainz = songs.get(mediaKey)
        return musicbrainz ? { mediaKey, musicbrainz, title: '偏执的安卓' } : null
      },
    },
    musicDetail: { album: (id: string) => detailsSpy(`musicbrainz:release-group:${id}`) },
  } as unknown as Deps
  return { deps, known, songs, detailsSpy, described }
}

const locate = (deps: Deps, file: ArchivedFile) => music.library.locate(deps, { from: 'download', file })

describe('music kind', () => {
  it('files an album file on its track, under its album and artist, listing the other tracks [spec: music/get/album-filed]', async () => {
    const { deps, known, detailsSpy } = fakeDeps()
    const placement = await locate(deps, archived())
    expect(placement).toMatchObject({
      collection: 'music',
      items: [
        { key: { type: 'MusicArtist', externalId: ARTIST }, card: { title: 'Radiohead' } },
        {
          key: { type: 'MusicAlbum', provider: 'musicbrainz-release-group', externalId: GROUP },
          card: { title: 'OK Computer', year: 1997 },
        },
        {
          key: { type: 'Audio', externalId: `${GROUP}/1/2` },
          indexNumber: 2,
          parentIndexNumber: 1,
          card: { title: 'Paranoid Android', runtimeTicks: 20_000_000 },
        },
      ],
      siblings: [{ key: { type: 'Audio', externalId: `${GROUP}/1/1` }, card: { title: 'Airbag' } }],
    })
    expect(detailsSpy).toHaveBeenCalledOnce()

    known.set(ALBUM_KEY, {
      itemId: 'album-1',
      albumKey: ALBUM_KEY,
      title: 'OK Computer',
      artist: 'Radiohead',
      artistKey: `musicbrainz:artist:${ARTIST}`,
      releaseYear: '1997',
      coverUrl: null,
      genres: [],
      tracks: [
        { discNumber: 1, trackNumber: 1, title: 'Airbag', recordingKey: null, durationMs: 1000 },
        { discNumber: 1, trackNumber: 2, title: 'Paranoid Android', recordingKey: null, durationMs: 2000 },
      ],
    })
    const second = await locate(
      deps,
      archived({ objectKey: 'Music/Radiohead/OK Computer (1997)/01 - Airbag.mp3', fileName: '01 - Airbag.mp3' }),
    )
    expect(second?.items.at(-1)).toMatchObject({ key: { externalId: `${GROUP}/1/1` }, card: { title: 'Airbag' } })
    expect(second?.siblings).toEqual([])
    expect(detailsSpy).toHaveBeenCalledTimes(2)
  })

  it('files a connector song on the MusicBrainz track it was matched to, and leaves an unmatched one out [spec: music/playlists/song-filed]', async () => {
    const RECORDING = 'musicbrainz:recording:6b9ebfb6-2d84-4a10-91c6-9fb2b3e9e1f4'
    const { deps, songs } = fakeDeps(async () =>
      album({
        media: [
          {
            position: 1,
            format: 'CD',
            title: null,
            trackCount: 2,
            tracks: [
              { position: 1, number: '1', title: 'Airbag', lengthMs: 1000, recordingMediaKey: null, isrcs: [] },
              {
                position: 2,
                number: '2',
                title: 'Paranoid Android',
                lengthMs: 2000,
                recordingMediaKey: RECORDING,
                isrcs: [],
              },
            ],
          },
        ] as unknown as MusicAlbumDetails['media'],
      }),
    )
    songs.set('netease:track:1', { status: 'matched', recordingKey: RECORDING, albumKey: ALBUM_KEY })
    songs.set('netease:track:2', { status: 'not_found', recordingKey: null, albumKey: null })
    const song = archived({
      mediaKey: 'netease:track:1',
      objectKey: 'Music/Radiohead/OK Computer (1997)/07 偏执的安卓.flac',
      fileName: '07 偏执的安卓.flac',
      category: 'media:music',
    })
    expect((await locate(deps, song))?.items.at(-1)).toMatchObject({
      key: { externalId: `${GROUP}/1/2` },
      card: { title: 'Paranoid Android' },
      externalIds: [{ provider: 'musicbrainz-recording', externalId: '6b9ebfb6-2d84-4a10-91c6-9fb2b3e9e1f4' }],
    })
    expect(await locate(deps, { ...song, mediaKey: 'netease:track:2', objectKey: 'Music/x/a.flac' })).toBeNull()

    const download = (resourceKey: string) =>
      ({ id: 'd', resourceKind: 'music_track', resourceKey, spec: { title: 'song' } }) as unknown as DownloadRecord
    expect(await music.acquisition.archiveSubject(deps, download('netease:track:1'))).toMatchObject({
      kind: 'album',
      title: 'OK Computer',
      artist: 'Radiohead',
      year: 1997,
      recordingKey: RECORDING,
    })
    await expect(music.acquisition.archiveSubject(deps, download('netease:track:2'))).rejects.toBeInstanceOf(
      NoArchivableFilesError,
    )
  })

  it("keeps the resolution a lossless file's release names", async () => {
    const { deps } = fakeDeps()
    const placement = await locate(deps, archived({ releaseTitle: 'Radiohead - OK Computer [FLAC 16bit-44.1kHz]' }))
    expect(placement?.mediaInfo).toEqual({ bitDepth: 16, sampleRate: 44100 })
  })

  it('leaves out a file the album does not list', async () => {
    const { deps } = fakeDeps()
    const placement = await locate(
      deps,
      archived({ objectKey: 'Music/Radiohead/OK Computer (1997)/99 - Hidden.flac', fileName: '99 - Hidden.flac' }),
    )
    expect(placement).toBeNull()
  })

  it('leaves out files that are not album tracks', async () => {
    const { deps } = fakeDeps()
    expect(await locate(deps, archived({ mediaKey: 'tmdb:movie:550' }))).toBeNull()
    expect(
      await locate(deps, archived({ fileName: 'cover.jpg', objectKey: 'cover.jpg', contentType: null })),
    ).toBeNull()
  })

  it('requires the artist and a track list from the catalog before archiving an album', async () => {
    const download = (resourceKey: string) =>
      ({ id: 'd', resourceKind: 'release', resourceKey, spec: { title: 'OKC' } }) as unknown as DownloadRecord
    const plain = fakeDeps(async () => album({ releaseYear: null, artist: null, artists: [] }))
    await expect(
      music.acquisition.archiveSubject(plain.deps, download(`musicbrainz:release:${GROUP}`)),
    ).rejects.toBeInstanceOf(NoArchivableFilesError)
    const empty = fakeDeps(async () => album({ media: [] }))
    await expect(music.acquisition.archiveSubject(empty.deps, download(ALBUM_KEY))).rejects.toBeInstanceOf(
      NoArchivableFilesError,
    )
    const failing = fakeDeps(async () => {
      throw new Error('down')
    })
    await expect(music.acquisition.archiveSubject(failing.deps, download(ALBUM_KEY))).rejects.toBeInstanceOf(
      NoArchivableFilesError,
    )
    expect(await music.acquisition.archiveSubject(failing.deps, download('tmdb:movie:550'))).toBeNull()
  })

  it('uses complete album details even if caching fails, and refuses incomplete details for a known album', async () => {
    const download = { id: 'd', resourceKind: 'release', resourceKey: ALBUM_KEY, spec: { title: 'OKC' } }
    const { deps, described } = fakeDeps()
    described.mockRejectedValueOnce(new Error('D1 down') as never)
    expect(await music.acquisition.archiveSubject(deps, download as unknown as DownloadRecord)).toMatchObject({
      kind: 'album',
      title: 'OK Computer',
      artist: 'Radiohead',
      year: 1997,
    })

    const degraded = fakeDeps(async () => album({ preferredRelease: null }))
    degraded.known.set(ALBUM_KEY, {
      itemId: 'item-1',
      albumKey: ALBUM_KEY,
      title: 'OK Computer',
      artist: 'Radiohead',
      artistKey: `musicbrainz:artist:${ARTIST}`,
      releaseYear: null,
      coverUrl: null,
      genres: [],
      tracks: [],
    })
    await expect(
      music.acquisition.archiveSubject(degraded.deps, download as unknown as DownloadRecord),
    ).rejects.toBeInstanceOf(NoArchivableFilesError)
    expect(degraded.described).not.toHaveBeenCalled()
    await expect(locate(fakeDeps(async () => album({ preferredRelease: null })).deps, archived())).rejects.toThrow(
      'Complete album details are unavailable.',
    )
  })

  it('searches for an album by its artist and title, and names the items its keys hold', async () => {
    const { deps } = fakeDeps(async () =>
      album({
        names: [{ value: 'OK 電腦' }],
        aliases: [{ name: 'OK 电脑', locale: 'zh', primary: true, type: null }],
        artists: [
          { id: ARTIST, name: 'Radiohead', names: [{ value: '电台司令' }], joinPhrase: '' },
          { id: null, name: 'Thom Yorke', joinPhrase: ' & ' },
        ],
      }),
    )
    const request = { mediaKey: ALBUM_KEY } as Parameters<typeof music.acquisition.searchPlan>[1]
    const plan = await music.acquisition.searchPlan(deps, request, {} as never)
    expect(plan).toMatchObject({
      display: { title: 'OK Computer', year: '1997', imageUrl: 'https://cover/250' },
      target: {
        kind: 'music',
        subject: {
          titles: ['OK Computer', 'OK 電腦', 'OK 电脑'],
          creators: ['Radiohead', '电台司令', 'Thom Yorke'],
          year: '1997',
          imdbId: null,
          tmdbId: null,
        },
      },
      inputs: [
        { query: 'Radiohead OK Computer', searchType: 'audiosearch', categories: [3000, 3040] },
        { query: 'Radiohead OK Computer', searchType: 'audiosearch' },
      ],
    })
    expect(music.library.itemKey(ALBUM_KEY)).toMatchObject({ type: 'MusicAlbum', externalId: GROUP })
    expect(music.library.itemKey(`musicbrainz:release:${GROUP}`)).toEqual({
      type: 'MusicAlbum',
      provider: 'musicbrainz-release',
      externalId: GROUP,
    })
    expect(music.library.itemKey(`musicbrainz:recording:${GROUP}`)).toMatchObject({ type: 'Audio', externalId: GROUP })
    expect(music.library.itemKey(`musicbrainz:artist:${ARTIST}`)).toMatchObject({ type: 'MusicArtist' })
    expect(music.library.itemKey('tmdb:movie:1')).toBeNull()
  })
})

describe('the item a member marks an album or a song on', () => {
  function catalogDeps() {
    const { deps, known, detailsSpy } = fakeDeps()
    const describe = vi.fn(async (placement: { items: Array<{ key: { externalId: string } }> }) =>
      placement.items.map((item) => `item:${item.key.externalId}`),
    )
    const catalogued = new Map<string, string>()
    const find = vi.fn(async (key: { externalId: string }) => catalogued.get(key.externalId) ?? null)
    ;(deps as unknown as { libraryCatalog: unknown }).libraryCatalog = { describe, find }
    return { deps, known, detailsSpy, describe, catalogued }
  }
  const recording = (overrides: Record<string, unknown> = {}) =>
    ({
      mediaKey: 'musicbrainz:recording:a3e1b7a9-0c1b-4f3c-9c0e-2d2b9b0f6a12',
      title: 'Paranoid Android',
      durationMs: 2000,
      artists: [{ id: ARTIST, name: 'Radiohead' }],
      album: { releaseGroupMbid: GROUP },
      ...overrides,
    }) as never

  it('describes an album with its tracks, and names the album', async () => {
    const { deps, detailsSpy, describe: described } = catalogDeps()
    const itemId = await music.library.itemOf(deps, ALBUM_KEY)
    expect(detailsSpy).toHaveBeenCalledOnce()
    expect(itemId).toBe(`item:${GROUP}`)
    expect(described.mock.calls[0]?.[0]).toMatchObject({ collection: 'music', siblings: [expect.anything()] })
  })

  it('describes an album without tracks on its own', async () => {
    const { deps, describe: described } = catalogDeps()
    deps.musicDetail.album = (async () => album({ media: [] as never })) as never
    expect(await music.library.itemOf(deps, ALBUM_KEY)).toBe(`item:${GROUP}`)
    expect(described.mock.calls[0]?.[0]).not.toHaveProperty('siblings')
  })

  it('names an album or a song the catalog already holds without reading or describing it', async () => {
    const { deps, detailsSpy, describe: described, catalogued } = catalogDeps()
    const recordingId = 'a3e1b7a9-0c1b-4f3c-9c0e-2d2b9b0f6a12'
    catalogued.set(GROUP, 'album-item')
    catalogued.set(recordingId, 'track-item')
    const songDetail = vi.fn()
    deps.musicDetail.recording = songDetail as never
    expect(await music.library.itemOf(deps, ALBUM_KEY)).toBe('album-item')
    expect(await music.library.itemOf(deps, `musicbrainz:recording:${recordingId}`)).toBe('track-item')
    expect(detailsSpy).not.toHaveBeenCalled()
    expect(songDetail).not.toHaveBeenCalled()
    expect(described).not.toHaveBeenCalled()
  })

  it('refuses a key that is neither an album nor a song', async () => {
    const { deps } = catalogDeps()
    await expect(music.library.itemOf(deps, `musicbrainz:artist:${ARTIST}`)).rejects.toThrow('Not an album or song key')
  })

  it('names a song its album lists as that track, and one it does not by its own title', async () => {
    const listed = { ...album(), degraded: false }
    listed.media[0].tracks[1].recordingMediaKey = 'musicbrainz:recording:a3e1b7a9-0c1b-4f3c-9c0e-2d2b9b0f6a12'
    const { deps, describe: described } = catalogDeps()
    deps.musicDetail.album = (async () => listed) as never
    expect(
      await music.library.itemOf(deps, 'musicbrainz:recording:a3e1b7a9-0c1b-4f3c-9c0e-2d2b9b0f6a12', {
        read: { song: recording() },
      }),
    ).toBe(`item:${GROUP}/1/2`)
    const elsewhere = await music.library.itemOf(deps, 'musicbrainz:recording:a3e1b7a9-0c1b-4f3c-9c0e-2d2b9b0f6a19', {
      read: {
        song: recording({ mediaKey: 'musicbrainz:recording:a3e1b7a9-0c1b-4f3c-9c0e-2d2b9b0f6a19', title: 'B-side' }),
      },
    })
    expect(elsewhere).toMatch(new RegExp(`^item:${GROUP}/1/`))
    expect(described).toHaveBeenCalledTimes(2)
  })

  it('names a song MusicBrainz files on no album as an item of its own', async () => {
    const { deps, describe: described } = catalogDeps()
    const itemId = await music.library.itemOf(deps, 'musicbrainz:recording:a3e1b7a9-0c1b-4f3c-9c0e-2d2b9b0f6a13', {
      read: {
        song: recording({ mediaKey: 'musicbrainz:recording:a3e1b7a9-0c1b-4f3c-9c0e-2d2b9b0f6a13', album: null }),
      },
    })
    expect(itemId).toBe('item:a3e1b7a9-0c1b-4f3c-9c0e-2d2b9b0f6a13')
    expect(described.mock.calls[0]?.[0]).toMatchObject({
      items: [
        {
          key: { type: 'Audio', externalId: 'a3e1b7a9-0c1b-4f3c-9c0e-2d2b9b0f6a13' },
          card: { title: 'Paranoid Android' },
        },
      ],
    })
  })
})

describe('music requests', () => {
  const REC = '11111111-1111-4111-8111-111111111111'
  const SONG = `musicbrainz:recording:${REC}`

  it('asks for a song as its track under the album a playlist matched, reading only that album', async () => {
    const libraryCatalog = createMemoryLibraryCatalog()
    const tracks = [
      { position: 1, number: '1', title: 'Airbag', lengthMs: 1000, recordingMediaKey: null, isrcs: [] },
      { position: 2, number: '2', title: 'Paranoid Android', lengthMs: 2000, recordingMediaKey: SONG, isrcs: [] },
    ]
    const { deps, detailsSpy } = fakeDeps(async () =>
      album({
        media: [{ position: 1, format: 'CD', title: null, trackCount: 2, tracks }] as never,
      }),
    )
    const recording = vi.fn()
    Object.assign(deps, { libraryCatalog, musicDetail: { ...deps.musicDetail, recording } })

    const itemId = await music.request.describeRequested(deps, { mediaKey: SONG, albumKey: ALBUM_KEY })

    const view = (await libraryCatalog.views([itemId])).get(itemId)
    expect(view).toMatchObject({ type: 'Audio', mediaKey: SONG, title: 'Paranoid Android' })
    expect(detailsSpy).toHaveBeenCalledOnce()
    expect(recording).not.toHaveBeenCalled()
  })
  const albumWithSong = () =>
    album({
      media: [
        {
          position: 1,
          format: 'CD',
          title: null,
          trackCount: 2,
          tracks: [
            { position: 1, number: '1', title: 'Airbag', lengthMs: 1000, recordingMediaKey: null, isrcs: [] },
            { position: 2, number: '2', title: 'Paranoid Android', lengthMs: 2000, recordingMediaKey: SONG, isrcs: [] },
          ],
        },
      ] as never,
    })

  it('asks for an album with each of its tracks, so it is held once every track is', async () => {
    const libraryCatalog = createMemoryLibraryCatalog()
    const { deps } = fakeDeps(async () => albumWithSong())
    Object.assign(deps, { libraryCatalog })
    const id = await music.request.describeRequested(deps, { mediaKey: ALBUM_KEY })
    expect((await libraryCatalog.views([id])).get(id)).toMatchObject({ type: 'MusicAlbum', mediaKey: ALBUM_KEY })
    expect(await libraryCatalog.holdsItems([id])).toEqual([false])

    const empty = fakeDeps(async () => album({ media: [] as never }))
    Object.assign(empty.deps, { libraryCatalog })
    await expect(music.request.describeRequested(empty.deps, { mediaKey: ALBUM_KEY })).rejects.toThrow(
      'Complete album details are unavailable.',
    )
  })

  it('places a song under the album MusicBrainz lists it on, and refuses a song on no album', async () => {
    const libraryCatalog = createMemoryLibraryCatalog()
    const { deps } = fakeDeps(async () => albumWithSong())
    const song = {
      mediaKey: SONG,
      title: 'Paranoid Android',
      artists: [{ id: null, name: 'Radiohead', joinPhrase: '' }],
      durationMs: 2000,
      album: { releaseGroupMbid: GROUP },
    }
    const recording = vi.fn(async () => song)
    Object.assign(deps, { libraryCatalog, musicDetail: { ...deps.musicDetail, recording } })
    const id = await music.request.describeRequested(deps, { mediaKey: SONG })
    expect((await libraryCatalog.views([id])).get(id)).toMatchObject({ type: 'Audio', mediaKey: SONG })

    recording.mockResolvedValueOnce({ ...song, album: null } as never)
    await expect(music.request.describeRequested(deps, { mediaKey: SONG })).rejects.toThrow(
      'lists this song on no album',
    )
  })

  it('leaves an album alone while its release downloads, and looks for nothing once it is complete', async () => {
    const note = vi.fn(async () => undefined)
    const base = {
      request: { mediaKey: ALBUM_KEY, status: 'approved' },
      rules: DEFAULT_FULFILMENT_RULES,
      now: 1,
      note,
    }
    const downloading = {
      ...base,
      downloads: async () => [{ resourceKind: 'release', status: 'running' } as DownloadRecord],
    } as never
    expect(await music.request.fulfil(downloading)).toEqual({ kind: 'skipped' })
    expect(note).toHaveBeenCalledWith(expect.objectContaining({ nextSearchAt: null }))
    expect(await music.request.followUp(base as never)).toEqual({ kind: 'skipped' })
    expect(await music.request.followUpAt(base as never)).toBeNull()
  })
})
