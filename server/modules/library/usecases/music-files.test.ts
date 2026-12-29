import { testMediaKinds } from '@server/test-support/media-kinds'
import type { MusicAlbumDetails } from '@shared/types/metadata'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { MusicLibraryAlbumRecord, MusicLibraryRepo, MusicLibraryTrackRow } from '../ports'
import type { LibraryDeps as Deps } from './deps'
import {
  getLibraryAlbum,
  listArtistLibrary,
  listLibraryAlbums,
  listLibraryArtists,
  listLibraryTracks,
  openLibraryTrack,
  pageLibraryAlbums,
  pageLibraryTracks,
} from './music-files'

afterEach(() => vi.restoreAllMocks())

const GROUP = 'b1392450-e666-3926-a536-22c65f834433'
const ALBUM_KEY = `airmeta:album:mb-${GROUP}`
const RADIOHEAD = 'airmeta:artist:mb-a74b1b7f-71a5-4011-9441-d0b5e4122711'
const links = { trackStream: (id: string) => `/api/library-tracks/${id}/stream` }

function _album(overrides: Partial<MusicAlbumDetails> = {}): MusicAlbumDetails {
  return {
    mediaKey: ALBUM_KEY,
    albumId: `mb-${GROUP}`,
    idAliases: [],
    externalIds: [{ source: 'musicbrainz', type: 'release-group', id: GROUP }],
    title: 'OK Computer',
    artist: 'Radiohead',
    artists: [{ id: 'mb-a74b1b7f-71a5-4011-9441-d0b5e4122711', name: 'Radiohead', joinPhrase: '' }],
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
      mediaKey: `musicbrainz:release:${GROUP}`,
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
          {
            position: 1,
            number: '1',
            title: 'Airbag',
            lengthMs: 1000,
            songKey: null,
            externalIds: [],
            isrcs: [],
          },
          {
            position: 2,
            number: '2',
            title: 'Paranoid Android',
            lengthMs: 2000,
            songKey: null,
            externalIds: [],
            isrcs: [],
          },
        ],
      },
    ] as unknown as MusicAlbumDetails['media'],
    ...overrides,
  } as MusicAlbumDetails
}

function albumRecord(overrides: Partial<MusicLibraryAlbumRecord> = {}): MusicLibraryAlbumRecord {
  return {
    itemId: 'album-1',
    albumKey: ALBUM_KEY,
    title: 'OK Computer',
    artist: 'Radiohead',
    artistKey: RADIOHEAD,
    artistImageUrl: null,
    releaseYear: '1997',
    coverUrl: 'https://cover/250',
    genres: [],
    tracks: [
      { discNumber: 1, trackNumber: 1, title: 'Airbag', songKey: null, durationMs: 1000 },
      { discNumber: 1, trackNumber: 2, title: 'Paranoid Android', songKey: null, durationMs: 2000 },
    ],
    ...overrides,
  }
}

type AlbumFile = Extract<MusicLibraryTrackRow, { album: MusicLibraryAlbumRecord }>

function trackRow(album: MusicLibraryAlbumRecord, overrides: Partial<AlbumFile>): AlbumFile {
  return {
    id: 'track-file',
    discNumber: 1,
    trackNumber: 1,
    title: 'Airbag',
    songKey: null,
    durationMs: 1000,
    format: 'flac',
    bitDepth: null,
    sampleRateHz: null,
    storageId: 'storage-1',
    key: 'a/01 Airbag.flac',
    objectKey: 'a/01 Airbag.flac',
    fileName: '01 Airbag.flac',
    sizeBytes: 10,
    createdAt: 1,
    album,
    ...overrides,
  }
}

function fakeDeps(rows: MusicLibraryTrackRow[] = []) {
  const albumFiles = rows.filter((row) => row.album !== null)
  const repo: MusicLibraryRepo = {
    async findAlbum(key) {
      return albumFiles.find((row) => row.album.albumKey === key)?.album ?? null
    },
    async getFile(id) {
      return rows.find((row) => row.id === id) ?? null
    },
    async listTracks(albumKey, songKey) {
      return rows.filter(
        (row) => (!albumKey || row.album?.albumKey === albumKey) && (!songKey || row.songKey === songKey),
      )
    },
    async pageTracks({ genreTags, songKeys, limit, offset }) {
      const kept = rows.filter(
        (row) =>
          (!genreTags || row.album?.genres.some((tag) => genreTags.includes(tag))) &&
          (!songKeys || (row.songKey !== null && songKeys.includes(row.songKey))),
      )
      return { rows: kept.slice(offset, offset + limit), total: kept.length }
    },
    async pageAlbums({ genreTags, sort, limit, offset }) {
      const kept = albumFiles.filter((row) => !genreTags || row.album.genres.some((tag) => genreTags.includes(tag)))
      const ordered = sort === 'title' ? [...kept].sort((a, b) => a.album.title.localeCompare(b.album.title)) : kept
      const all = [...new Set(ordered.map((row) => row.album.itemId))]
      const keys = all.slice(offset, offset + limit)
      return { rows: ordered.filter((row) => keys.includes(row.album.itemId)), total: all.length }
    },
    albumGenres: async () => [...new Set(albumFiles.flatMap((row) => row.album.genres))].sort(),
    heldAlbumKeys: async (keys) =>
      [...new Set(albumFiles.map((row) => row.album.albumKey))].filter((key) => keys.includes(key)),
    recordArtwork: async () => {},
    albumTrackItems: async () => null,
    heldSongKeys: async () => [],
    alignAlbumTracks: async () => {},
  }
  return { deps: { musicLibraryRepo: repo, musicGenreGraph: async () => new Map() } as unknown as Deps }
}

describe('music library', () => {
  const okComputer = albumRecord()
  const demo = albumRecord({
    itemId: 'album-2',
    albumKey: 'airmeta:album:mb-00000000-0000-4000-8000-000000000000',
    title: 'Demo',
    artist: 'Garage Band',
    artistKey: null,
    tracks: [{ discNumber: 1, trackNumber: 1, title: 'x', songKey: null, durationMs: 1000 }],
  })

  it('requires the downloaded track and release to agree with the catalog version [spec: music/get/filing/track-by-number-only]', async () => {
    const { deps } = fakeDeps()
    const details = _album({ title: 'Fearless', artist: 'Taylor Swift', artists: [], releaseYear: '2008' })
    details.media[0]!.tracks[0]!.title = 'Fearless'
    Object.assign(deps, { musicDetail: { album: async () => details } })
    const locate = (
      fileName: string,
      releaseTitle = 'Taylor Swift - Fearless',
      folder = 'Taylor Swift/Fearless (2008)',
    ) =>
      testMediaKinds.music.library.locate(deps, {
        from: 'download',
        file: {
          mediaKey: ALBUM_KEY,
          objectKey: `vault/My Music/${folder}/${fileName}`,
          fileName,
          releaseTitle,
          downloadId: 'd',
          storageId: 's',
          infoHash: null,
          contentType: 'audio/flac',
          sizeBytes: 10,
          fileIdx: 1,
        },
      })
    expect((await locate('01 - Fearless.flac'))?.items.at(-1)?.card?.title).toBe('Fearless')
    expect(await locate('01 - Fearless (Karaoke Version).flac')).toBeNull()
    expect(await locate('01 - Fearless.flac', 'Taylor Swift - Fearless (Karaoke Version)')).toBeNull()
    expect(await locate('01 - Fearless.flac', undefined, 'Another Artist/Fearless (2008)')).toBeNull()
    expect(await locate('01 - Fearless.flac', undefined, 'Taylor Swift/Another Album (2008)')).toBeNull()
    expect(await locate('01.flac')).toBeNull()
  })

  it('files a single-song release on the album track its upload was placed at [spec: music/get/filing/song-release-filed]', async () => {
    const { deps } = fakeDeps()
    Object.assign(deps, { musicDetail: { album: async () => _album() } })
    const located = await testMediaKinds.music.library.locate(deps, {
      from: 'download',
      file: {
        mediaKey: ALBUM_KEY,
        objectKey: 'vault/Music/Radiohead/OK Computer (1997)/02 - Paranoid Android.flac',
        fileName: '02 - Paranoid Android.flac',
        releaseTitle: 'Radiohead - Paranoid Android [FLAC]',
        downloadId: 'd',
        storageId: 's',
        infoHash: null,
        contentType: 'audio/flac',
        sizeBytes: 10,
        fileIdx: null,
      },
    })
    expect(located?.items.at(-1)?.card?.title).toBe('Paranoid Android')
  })

  it('lists albums, artists and tracks, grouping artists AirMeta does not credit by id', async () => {
    const { deps } = fakeDeps([
      trackRow(okComputer, { id: 'f2', trackNumber: 2, title: 'Paranoid Android', durationMs: 2000 }),
      trackRow(okComputer, { id: 'f1' }),
      trackRow(demo, { id: 'f3', title: 'x', format: 'mp3' }),
    ])
    const albums = await listLibraryAlbums(deps)
    expect(
      albums.map((item) => [item.title, item.trackCount, item.listedTrackCount, item.formats, item.durationMs]),
    ).toEqual([
      ['OK Computer', 2, 2, ['flac'], 3000],
      ['Demo', 1, 1, ['mp3'], 1000],
    ])
    expect(await listLibraryArtists(deps)).toEqual([
      { artistKey: null, name: 'Garage Band', albumCount: 1, trackCount: 1, coverUrl: null },
      { artistKey: RADIOHEAD, name: 'Radiohead', albumCount: 1, trackCount: 2, coverUrl: null },
    ])
    const tracks = await listLibraryTracks(deps, links)
    expect(tracks[0].streamUrl).toBe('/api/library-tracks/f2/stream')
    const details = await getLibraryAlbum(deps, ALBUM_KEY, links)
    expect(details?.tracks.map((track) => track.title)).toEqual(['Paranoid Android', 'Airbag'])
    expect(await getLibraryAlbum(deps, 'airmeta:album:mb-none', links)).toBeNull()
  })

  it('asks AirMeta for the size a card shows [spec: music/library/card-artwork-size]', async () => {
    const cover =
      'https://airmeta.app.test/api/music/albums/01a27d59-4722-75df-ac12-fe60690b891e/cover?v=a027e3df17ce9513c135bb858ca31506'
    const portrait =
      'https://airmeta.app.test/api/music/artists/01a27d59-4faa-70ff-9a8a-8c226866f909/portrait?v=8f0a167eb1d5015e24e1a49f2163e273'
    const { deps } = fakeDeps([trackRow(albumRecord({ coverUrl: cover, artistImageUrl: portrait }), { id: 'f1' })])
    expect(await listLibraryAlbums(deps)).toMatchObject([{ coverUrl: `${cover}&size=400` }])
    expect(await listLibraryArtists(deps)).toMatchObject([{ coverUrl: `${portrait}&size=400` }])
    expect(await listLibraryTracks(deps, links)).toMatchObject([{ coverUrl: `${cover}&size=400` }])
    const other = 'https://cdn-images.dzcdn.net/images/cover/abc/1000x1000-000000-80-0-0.jpg'
    const { deps: elsewhere } = fakeDeps([
      trackRow(albumRecord({ itemId: 'album-9', albumKey: 'airmeta:album:mb-other', coverUrl: other }), { id: 'f2' }),
    ])
    expect(await listLibraryAlbums(elsewhere)).toMatchObject([{ coverUrl: other }])
  })

  it('keeps a standalone copy of a recording out of its album and artist discography', async () => {
    const songKey = 'airmeta:song:mb-a3e1b7a9-0c1b-4f3c-9c0e-2d2b9b0f6a11'
    const file = trackRow(okComputer, { id: 'album-file', songKey })
    const { deps } = fakeDeps([
      file,
      { ...file, id: 'standalone', album: null, songKey, details: { creators: ['A', 'B'] } },
    ])
    expect(await listLibraryTracks(deps, links, songKey)).toMatchObject([
      { albumKey: ALBUM_KEY, artistKey: RADIOHEAD },
      { albumKey: null, albumTitle: null, artist: 'A, B', artistKey: null, coverUrl: null, songKey },
    ])
    expect(await listArtistLibrary(deps, links, RADIOHEAD)).toMatchObject({
      albums: [{ mediaKey: ALBUM_KEY, trackCount: 1, listedTrackCount: 2 }],
      tracks: [{ id: 'album-file' }],
    })
    expect(await listLibraryArtists(deps)).toMatchObject([{ artistKey: RADIOHEAD, albumCount: 1, trackCount: 1 }])
  })

  it('reclassifies held albums and tracks without changing the stored tags', async () => {
    const album = albumRecord({ genres: ['New style'] })
    const { deps } = fakeDeps([trackRow(album, { id: 'track' })])
    const page = { page: 1, pageSize: 10 }
    expect((await getLibraryAlbum(deps, ALBUM_KEY, links))?.album.genres).toEqual(['Other'])
    deps.musicGenreGraph = async () =>
      new Map([
        ['new style', ['c-pop']],
        ['c-pop', ['pop']],
      ])
    expect((await listLibraryAlbums(deps))[0].genres).toEqual(['C-Pop'])
    expect((await pageLibraryAlbums(deps, { sort: 'title', page })).genres).toEqual(['C-Pop'])
    expect((await pageLibraryTracks(deps, links, { genre: 'C-Pop', page })).total).toBe(1)
    expect((await pageLibraryTracks(deps, links, { genre: 'Other', page })).total).toBe(0)
    expect(album.genres).toEqual(['New style'])
  })

  it('groups two albums by one credited artist', async () => {
    const kidA = albumRecord({ itemId: 'album-3', albumKey: 'airmeta:album:mb-kid-a', title: 'Kid A' })
    const { deps } = fakeDeps([trackRow(okComputer, { id: 'f1' }), trackRow(kidA, { id: 'f2' })])
    expect(await listLibraryArtists(deps)).toEqual([expect.objectContaining({ albumCount: 2, trackCount: 2 })])
  })

  it("shows an artist's own portrait, never an album cover in its place", async () => {
    const kidA = albumRecord({ itemId: 'album-3', albumKey: 'airmeta:album:mb-kid-a' })
    const bare = fakeDeps([trackRow(okComputer, { id: 'f1' }), trackRow(kidA, { id: 'f2' })])
    expect(await listLibraryArtists(bare.deps)).toMatchObject([{ coverUrl: null }])
    const portrait = { artistImageUrl: 'https://radiohead' }
    const pictured = fakeDeps([
      trackRow({ ...okComputer, ...portrait }, { id: 'f1' }),
      trackRow({ ...kidA, ...portrait }, { id: 'f2' }),
    ])
    expect(await listLibraryArtists(pictured.deps)).toMatchObject([{ coverUrl: 'https://radiohead' }])
  })

  it('refuses to open a track the library does not hold', async () => {
    const { deps } = fakeDeps()
    await expect(openLibraryTrack(deps, 'secret', { trackId: 'missing', method: 'GET' })).rejects.toThrow(
      'Track not found',
    )
  })

  it('pages albums by genre and sort, returning every genre the library holds', async () => {
    const kidA = albumRecord({
      itemId: 'album-3',
      albumKey: 'airmeta:album:mb-kid-a',
      title: 'Kid A',
      genres: ['rock', 'electronic'],
    })
    const rock = albumRecord({ genres: ['rock'] })
    const { deps } = fakeDeps([
      trackRow(rock, { id: 'f1' }),
      trackRow(kidA, { id: 'f2' }),
      trackRow({ ...demo, genres: ['pop'] }, { id: 'f3' }),
    ])

    const first = await pageLibraryAlbums(deps, { genre: 'rock', sort: 'title', page: { page: 1, pageSize: 1 } })
    expect(first.items.map((album) => album.title)).toEqual(['Kid A'])
    expect(first.total).toBe(2)
    expect(first.genres).toEqual(['Electronic', 'Pop', 'Rock'])

    const second = await pageLibraryAlbums(deps, { genre: 'rock', sort: 'title', page: { page: 2, pageSize: 1 } })
    expect(second.items.map((album) => album.title)).toEqual(['OK Computer'])
  })

  it('pages tracks by genre and recording with stream links', async () => {
    const rock = albumRecord({ genres: ['rock'] })
    const { deps } = fakeDeps([
      trackRow(rock, { id: 'f1', songKey: 'rec-1' }),
      trackRow(rock, { id: 'f2', trackNumber: 2, title: 'Paranoid Android', songKey: 'rec-2' }),
      trackRow({ ...demo, genres: ['pop'] }, { id: 'f3', title: 'x', songKey: 'rec-1' }),
    ])

    const page = await pageLibraryTracks(deps, links, {
      genre: 'rock',
      songKeys: ['rec-1', 'rec-2'],
      page: { page: 2, pageSize: 1 },
    })
    expect(page).toEqual({
      items: [expect.objectContaining({ id: 'f2', streamUrl: '/api/library-tracks/f2/stream' })],
      total: 2,
    })
    const recorded = await pageLibraryTracks(deps, links, { songKeys: ['rec-1'], page: { page: 1, pageSize: 5 } })
    expect(recorded.items.map((track) => track.id)).toEqual(['f1', 'f3'])
  })
})
