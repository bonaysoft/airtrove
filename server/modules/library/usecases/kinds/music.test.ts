import { MetadataIncompleteError, ResourceUpstreamError } from '@server/kernel/errors'
import { describe, expect, it, vi } from 'vitest'
import { artistKey } from '../../domain/item-keys'
import type { LibraryKindDeps } from './kind'
import { createMusicLibraryKind } from './music'

const GROUP = 'b1392450-e666-3926-a536-22c65f834433'
const RECORDING = 'a3e1b7a9-0c1b-4f3c-9c0e-2d2b9b0f6a12'
const ALBUM_KEY = `musicbrainz:release-group:${GROUP}`
const SONG_KEY = `musicbrainz:recording:${RECORDING}`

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
    const details = { releaseGroupMbid: GROUP, preferredRelease: null, media: [] }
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
    const details = { releaseGroupMbid: GROUP, preferredRelease: { mbid: GROUP }, degraded: true, artists: [] }
    reads.musicAlbum.mockResolvedValueOnce({ ...details, media: [emptyDisc] })
    reads.musicAlbum.mockResolvedValueOnce({
      ...details,
      media: [emptyDisc, { position: 2, tracks: [{ position: 1, title: 'Airbag' }] }],
    })

    await expect(kind.album(deps, ALBUM_KEY)).rejects.toBeInstanceOf(MetadataIncompleteError)
    await expect(kind.album(deps, ALBUM_KEY)).resolves.toMatchObject({ tracks: [{ title: 'Airbag', discNumber: 2 }] })
  })
})

describe('the item of an album or a song', () => {
  it('is the one the catalog already holds, read and described no further', async () => {
    const { kind, deps, reads, describe, find } = setup({ [GROUP]: 'album-item', [RECORDING]: 'track-item' })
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
    const { kind, deps, find, describe } = setup({ [RECORDING]: 'track-item' })
    const song = { title: 'Paranoid Android', durationMs: 2000, artists: [], album: null }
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

describe('refreshing a held artist', () => {
  const item = { key: artistKey(GROUP), itemId: 'artist', mediaKey: `musicbrainz:artist:${GROUP}`, refreshedAt: null }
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

    expect(artist).toHaveBeenCalledWith(GROUP, expect.any(String))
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
  const albumItem = { key: { type: 'MusicAlbum', provider: 'musicbrainz-release-group', externalId: GROUP } }
  const details = (degraded: boolean) => ({
    releaseGroupMbid: GROUP,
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
          { position: 1, title: 'Airbag', recordingMediaKey: 'musicbrainz:recording:airbag', lengthMs: 1000 },
          { position: 2, title: 'Paranoid Android', recordingMediaKey: SONG_KEY, lengthMs: 2000 },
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
      recordingKey: SONG_KEY,
      held: true,
    }
    const { kind, deps, reads, describe, alignAlbumTracks, refreshCard } = refreshing([held])
    reads.musicAlbum.mockResolvedValue(details(false))

    await kind.refresh(deps, { ...albumItem, itemId: 'album-item', mediaKey: ALBUM_KEY, refreshedAt: 1 } as never)

    expect(alignAlbumTracks).toHaveBeenCalledWith('album-item', GROUP, [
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

  it('adds nothing when every listed track has its item', async () => {
    const items = [
      {
        id: 'a',
        discNumber: 1,
        trackNumber: 1,
        title: 'Airbag',
        recordingKey: 'musicbrainz:recording:airbag',
        held: true,
      },
      { id: 'b', discNumber: 1, trackNumber: 2, title: 'Paranoid Android', recordingKey: SONG_KEY, held: true },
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
