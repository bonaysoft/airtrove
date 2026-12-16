import { MetadataIncompleteError, ResourceUpstreamError } from '@server/kernel/errors'
import { memoryMemberState } from '@server/test-support/memory-music'
import { describe, expect, it, vi } from 'vitest'
import { artistKey, PROVIDERS, songItemKey } from '../../domain/item-keys'
import { createMemoryLibraryCatalog } from '../../testing'
import type { LibraryKindDeps } from './kind'
import { createMusicLibraryKind } from './music'

const GROUP = 'b1392450-e666-3926-a536-22c65f834433'
const ALBUM = `mb-${GROUP}`
const SONG = 'am-01a27b53-b461-7caa-a89c-92572d2c3d23'
const ALBUM_KEY = `airmeta:album:${ALBUM}`
const SONG_KEY = `airmeta:song:${SONG}`
const album = {
  albumId: ALBUM,
  idAliases: [],
  externalIds: [{ source: 'musicbrainz', type: 'release-group', id: GROUP }],
}

function setup(catalogued: Record<string, string>) {
  const reads = { musicAlbum: vi.fn(), musicRecording: vi.fn() }
  const describe = vi.fn(async () => ['described'])
  const findAlbum = vi.fn(async () => null)
  const find = vi.fn(async (key: { externalId: string }) => catalogued[key.externalId] ?? null)
  const deps = { libraryCatalog: { describe, find }, musicLibraryRepo: { findAlbum } } as unknown as LibraryKindDeps
  return { kind: createMusicLibraryKind(reads), deps, reads, describe, find }
}

describe('reading an album track list', () => {
  it('distinguishes a temporary gap from a catalog entry with no edition', async () => {
    const { kind, deps, reads } = setup({})
    const details = { ...album, preferredRelease: null, media: [] }
    reads.musicAlbum.mockResolvedValueOnce({ ...details, degraded: true })
    reads.musicAlbum.mockResolvedValueOnce({ ...details, degraded: false })

    const temporary = await kind.album(deps, ALBUM_KEY).catch((error: unknown) => error)
    expect(temporary).toBeInstanceOf(MetadataIncompleteError)
    expect(temporary).toMatchObject({ message: 'Complete album details are unavailable.' })
    const missing = await kind.album(deps, ALBUM_KEY).catch((error: unknown) => error)
    expect(missing).toBeInstanceOf(ResourceUpstreamError)
    expect(missing).not.toBeInstanceOf(MetadataIncompleteError)
  })

  it('uses available tracks even when the metadata is degraded', async () => {
    const { kind, deps, reads } = setup({})
    const emptyDisc = { position: 1, tracks: [] }
    const details = { ...album, preferredRelease: { mbid: GROUP }, degraded: true, artists: [] }
    reads.musicAlbum.mockResolvedValueOnce({ ...details, media: [emptyDisc] })
    reads.musicAlbum.mockResolvedValueOnce({
      ...details,
      media: [emptyDisc, { position: 2, tracks: [{ position: 1, title: 'Airbag' }] }],
    })

    await expect(kind.album(deps, ALBUM_KEY)).rejects.toBeInstanceOf(MetadataIncompleteError)
    await expect(kind.album(deps, ALBUM_KEY)).resolves.toMatchObject({ tracks: [{ title: 'Airbag', discNumber: 2 }] })
  })
})

describe('reading an album MusicBrainz does not hold', () => {
  it('takes an album AirMeta composed, with no MusicBrainz release, as complete', async () => {
    const { kind, deps, reads } = setup({})
    reads.musicAlbum.mockResolvedValue({
      albumId: 'am-01a27b53-b461-7116-80c0-6fa0d937f9f4',
      idAliases: [],
      externalIds: [],
      preferredRelease: null,
      releaseMbid: null,
      degraded: false,
      artists: [],
      coverArt: {
        frontUrl: 'https://cover.example/am.jpg',
        frontThumbnailUrl: null,
        backUrl: null,
        backThumbnailUrl: null,
      },
      media: [{ position: 1, tracks: [{ position: 1, title: '达拉崩吧 (Live)', songKey: SONG_KEY }] }],
    })
    await expect(kind.album(deps, 'airmeta:album:am-01a27b53-b461-7116-80c0-6fa0d937f9f4')).resolves.toMatchObject({
      coverUrl: 'https://cover.example/am.jpg',
      albumId: 'am-01a27b53-b461-7116-80c0-6fa0d937f9f4',
      tracks: [{ title: '达拉崩吧 (Live)', songKey: SONG_KEY, discNumber: 1, trackNumber: 1 }],
    })
  })

  it('takes an answer under the id it merged the asked one into, and refuses another album', async () => {
    const { kind, deps, reads } = setup({})
    const answer = {
      ...album,
      idAliases: ['am-old'],
      preferredRelease: { mbid: GROUP },
      degraded: false,
      artists: [],
      coverArt: {},
    }
    reads.musicAlbum.mockResolvedValue({ ...answer, media: [{ position: 1, tracks: [{ position: 1, title: 'A' }] }] })
    await expect(kind.album(deps, 'airmeta:album:am-old')).resolves.toMatchObject({ albumId: ALBUM })
    await expect(kind.album(deps, 'airmeta:album:am-other')).rejects.toBeInstanceOf(ResourceUpstreamError)
  })
})

describe('the item of an album or a song', () => {
  it('is the one the catalog already holds, read and described no further', async () => {
    const { kind, deps, reads, describe, find } = setup({ [ALBUM]: 'album-item', [SONG]: 'track-item' })
    expect(await kind.itemOf(deps, ALBUM_KEY)).toBe('album-item')
    expect(await kind.itemOf(deps, SONG_KEY, { card: { title: 'Paranoid Android' } })).toBe('track-item')
    expect(find.mock.calls.map(([key]) => key)).toEqual([kind.itemKey(ALBUM_KEY), kind.itemKey(SONG_KEY)])
    expect(reads.musicAlbum).not.toHaveBeenCalled()
    expect(reads.musicRecording).not.toHaveBeenCalled()
    expect(describe).not.toHaveBeenCalled()
  })

  it('reads an album the catalog does not hold', async () => {
    const { kind, deps, reads } = setup({})
    reads.musicAlbum.mockRejectedValue(new Error('read'))
    await expect(kind.itemOf(deps, ALBUM_KEY)).rejects.toThrow('read')
    expect(reads.musicAlbum).toHaveBeenCalledWith(deps, ALBUM_KEY)
  })

  it('places a song read for a request even when the catalog holds its recording', async () => {
    const { kind, deps, find, describe } = setup({ [SONG]: 'track-item' })
    const song = {
      mediaKey: SONG_KEY,
      title: 'Paranoid Android',
      durationMs: 2000,
      artists: [],
      album: null,
      idAliases: [],
    }
    expect(await kind.itemOf(deps, SONG_KEY, { read: { song } as never })).toBe('described')
    expect(find).not.toHaveBeenCalled()
    expect(describe).toHaveBeenCalledOnce()
  })

  it('refuses a key that is neither an album nor a song', async () => {
    const { kind, deps, find } = setup({})
    await expect(kind.itemOf(deps, 'tmdb:movie:1')).rejects.toThrow('Not an album or song key')
    expect(find).not.toHaveBeenCalled()
  })
})

describe('a song whose AirMeta id changes', () => {
  it('keeps its item, file, request, playlist entry and plays when MusicBrainz later holds it [spec: music/playlists/identity-stable]', async () => {
    const catalog = createMemoryLibraryCatalog()
    const deps = { libraryCatalog: catalog } as unknown as LibraryKindDeps
    const kind = createMusicLibraryKind({ musicAlbum: vi.fn(), musicRecording: vi.fn() })
    const recording = 'a9cc7915-0f43-4d4b-9a3c-ec5f4f0a4f1e'
    const merged = '019ff41a-7da6-708f-8b05-44d4d0373685'
    const song = { title: 'Lucky', durationMs: 2000, artists: [], album: null, externalIds: [] }
    const read = (idAliases: string[], musicbrainzRecording: string | null) =>
      ({
        song: {
          ...song,
          mediaKey: musicbrainzRecording ? `airmeta:song:${merged}` : SONG_KEY,
          idAliases,
          externalIds: musicbrainzRecording
            ? [{ source: 'musicbrainz', type: 'recording', id: musicbrainzRecording }]
            : [],
        },
      }) as never

    const itemId = await kind.itemOf(deps, SONG_KEY, { read: read([], null) })
    await catalog.hold(songItemKey(SONG))
    const shelf = memoryMemberState()
    await shelf.repo.setFavorite('listener', itemId, 1, 1)
    await shelf.repo.savePlace(
      'listener',
      itemId,
      { fileId: 'file-1', location: '0', fraction: 1, chapter: null },
      true,
      2,
    )
    const request = { userId: 'listener', itemId }
    const playlist = [itemId]

    expect(await kind.itemOf(deps, `airmeta:song:${merged}`, { read: read([SONG], recording) })).toBe(itemId)
    for (const songKey of [SONG_KEY, `airmeta:song:${merged}`])
      expect(await kind.itemOf(deps, songKey)).toBe(request.itemId)
    expect(catalog.items.get(itemId)?.ids).toEqual([
      { provider: PROVIDERS.airmetaSong, externalId: SONG },
      { provider: PROVIDERS.airmetaSong, externalId: merged },
      { provider: PROVIDERS.musicbrainzRecording, externalId: recording },
    ])
    expect(await catalog.holdsItems(playlist)).toEqual([true])
    expect(await shelf.repo.marksOf('listener', playlist)).toEqual(
      new Map([[itemId, expect.objectContaining({ favoritedAt: 1, playedAt: 2 })]]),
    )
  })
})

describe('refreshing a held artist', () => {
  const item = { key: artistKey(ALBUM), itemId: 'artist', mediaKey: `airmeta:artist:${ALBUM}`, refreshedAt: null }
  const photoUrl = 'https://cdn.test/portishead.jpg'

  function refreshing() {
    const { kind, deps, reads } = setup({})
    const refreshCard = vi.fn(async () => true)
    const artist = vi.fn()
    Object.assign(deps, { musicDetail: { artist }, siteSettings: { get: vi.fn(async () => null) } })
    Object.assign(deps.libraryCatalog, { refreshCard })
    return { kind, deps, reads, artist, refreshCard }
  }

  it.each([false, true])('uses a known portrait when degraded is %s', async (degraded) => {
    const { kind, deps, reads, artist, refreshCard } = refreshing()
    artist.mockResolvedValue({ photoUrl, degraded })

    await kind.refresh(deps, item)

    expect(artist).toHaveBeenCalledWith(ALBUM, expect.any(String))
    expect(refreshCard).toHaveBeenCalledWith(item.key, { details: { posterPath: photoUrl } })
    expect(reads.musicAlbum).not.toHaveBeenCalled()
  })

  it('keeps existing artwork when AirMeta has no portrait', async () => {
    const { kind, deps, artist, refreshCard } = refreshing()
    artist.mockResolvedValue({ photoUrl: null, degraded: false })

    await kind.refresh(deps, item)

    expect(refreshCard).toHaveBeenCalledWith(item.key, {})
  })

  it('leaves a temporary gap for the refresh job to retry', async () => {
    const { kind, deps, artist, refreshCard } = refreshing()
    artist.mockResolvedValue({ photoUrl: null, degraded: true })

    await expect(kind.refresh(deps, item)).rejects.toThrow(
      new MetadataIncompleteError('The artist portrait is temporarily unavailable.'),
    )
    expect(refreshCard).not.toHaveBeenCalled()
  })
})

describe('refreshing a held album', () => {
  const albumItem = { key: { type: 'MusicAlbum', provider: 'airmeta-album', externalId: ALBUM } }
  const details = (degraded: boolean) => ({
    ...album,
    title: 'OK Computer',
    artist: 'Radiohead',
    artists: [],
    releaseYear: '1997',
    genres: [],
    preferredRelease: { mbid: GROUP },
    coverArt: {},
    degraded,
    media: [
      {
        position: 1,
        tracks: [
          { position: 1, title: 'Airbag', songKey: 'airmeta:song:mb-airbag', lengthMs: 1000 },
          { position: 2, title: 'Paranoid Android', songKey: SONG_KEY, lengthMs: 2000 },
        ],
      },
    ],
  })

  function refreshing(items: unknown[] | null) {
    const { kind, deps, reads, describe } = setup({})
    const albumTrackItems = vi.fn(async () => (items ? { albumItemId: 'album-item', items } : null))
    const alignAlbumTracks = vi.fn(async () => {})
    const refreshCard = vi.fn(async () => true)
    Object.assign(deps.musicLibraryRepo, { albumTrackItems, alignAlbumTracks })
    Object.assign(deps.libraryCatalog, { refreshCard })
    return { kind, deps, reads, describe, alignAlbumTracks, refreshCard }
  }

  it('moves its track items onto the listed edition and adds the tracks no item takes', async () => {
    const held = {
      id: 'held',
      discNumber: 1,
      trackNumber: 1,
      title: 'Paranoid Android',
      songKey: SONG_KEY,
      held: true,
    }
    const { kind, deps, reads, describe, alignAlbumTracks, refreshCard } = refreshing([held])
    reads.musicAlbum.mockResolvedValue(details(false))

    await kind.refresh(deps, { ...albumItem, itemId: 'album-item', mediaKey: ALBUM_KEY, refreshedAt: 1 } as never)

    expect(alignAlbumTracks).toHaveBeenCalledWith('album-item', ALBUM, [
      expect.objectContaining({ id: 'held', trackNumber: 2, changed: true }),
    ])
    expect(describe).toHaveBeenCalledWith(
      expect.objectContaining({
        collection: 'music',
        items: expect.arrayContaining([
          expect.objectContaining({ indexNumber: 1, card: expect.objectContaining({ title: 'Airbag' }) }),
        ]),
        siblings: [],
      }),
    )
    expect(refreshCard).toHaveBeenCalledWith(albumItem.key, {})
  })

  it('saves a replacement even without new tracks [spec: music/library/refresh-unchanged-artwork]', async () => {
    const { kind, deps, reads, refreshCard } = refreshing([])
    const frontUrl = 'https://images.example/replacement.jpg'
    reads.musicAlbum.mockResolvedValue({ ...details(false), media: [], coverArt: { frontUrl } })
    await kind.refresh(deps, { ...albumItem, itemId: 'album-item', mediaKey: ALBUM_KEY, refreshedAt: 1 } as never)
    expect(refreshCard).toHaveBeenCalledWith(albumItem.key, { details: { posterPath: frontUrl } })
  })

  it('adds nothing when every listed track has its item', async () => {
    const items = [
      {
        id: 'a',
        discNumber: 1,
        trackNumber: 1,
        title: 'Airbag',
        songKey: 'airmeta:song:mb-airbag',
        held: true,
      },
      { id: 'b', discNumber: 1, trackNumber: 2, title: 'Paranoid Android', songKey: SONG_KEY, held: true },
    ]
    const { kind, deps, reads, describe, alignAlbumTracks } = refreshing(items)
    reads.musicAlbum.mockResolvedValue(details(false))

    await kind.refresh(deps, { ...albumItem, itemId: 'album-item', mediaKey: ALBUM_KEY, refreshedAt: 1 } as never)

    expect(alignAlbumTracks).toHaveBeenCalledOnce()
    expect(describe).not.toHaveBeenCalled()
  })

  it('leaves the album as it is when the answer is incomplete or the catalog no longer holds it', async () => {
    const degraded = refreshing([])
    degraded.reads.musicAlbum.mockResolvedValue(details(true))
    await expect(
      degraded.kind.refresh(degraded.deps, {
        ...albumItem,
        itemId: 'album-item',
        mediaKey: ALBUM_KEY,
        refreshedAt: 1,
      } as never),
    ).rejects.toBeInstanceOf(MetadataIncompleteError)
    expect(degraded.alignAlbumTracks).not.toHaveBeenCalled()
    expect(degraded.refreshCard).not.toHaveBeenCalled()

    const gone = refreshing(null)
    gone.reads.musicAlbum.mockResolvedValue(details(false))
    await gone.kind.refresh(gone.deps, {
      ...albumItem,
      itemId: 'album-item',
      mediaKey: ALBUM_KEY,
      refreshedAt: 1,
    } as never)
    expect(gone.alignAlbumTracks).not.toHaveBeenCalled()
    expect(gone.refreshCard).toHaveBeenCalledOnce()
  })
})
