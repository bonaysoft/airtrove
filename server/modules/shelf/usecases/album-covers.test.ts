import { MetadataBusyError } from '@server/kernel/errors'
import { createMemorySiteSettings } from '@server/modules/platform'
import type { MusicAlbumDetails } from '@shared/types/metadata'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ARTWORK_BACKFILL_ALBUM_LIMIT, backfillMusicArtwork } from './album-covers'
import type { ShelfDeps as Deps } from './deps'

afterEach(() => vi.restoreAllMocks())

const GROUP = 'b1392450-e666-3926-a536-22c65f834433'
const ALBUM_ID = `mb-${GROUP}`
const ALBUM_KEY = `airmeta:album:${ALBUM_ID}`

function album(overrides: Partial<MusicAlbumDetails> = {}): MusicAlbumDetails {
  return {
    mediaKey: ALBUM_KEY,
    albumId: ALBUM_ID,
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

describe('held album cover refresh', () => {
  function fixture() {
    const deps = { musicLibraryRepo: {}, albumCoversRepo: {} } as unknown as Deps
    const existing = { itemId: 'held', albumKey: ALBUM_KEY }
    const listAlbumsDueForCover = vi.fn(async () => [existing])
    const updateAlbumCover = vi.fn(async () => {})
    const read = vi.fn(async () => ({ ...album(), degraded: false }))
    const siteSettings = createMemorySiteSettings()
    const raise = vi.spyOn(siteSettings, 'raise')
    const acquire = vi.fn(async () => true)
    const release = vi.fn(async () => {})
    Object.assign(deps, {
      musicDetail: { album: read },
      metadataCloud: { baseUrl: () => 'mb', providers: async () => ['deezer'] },
      siteSettings,
      leases: { acquire, release },
    })
    Object.assign(deps.musicLibraryRepo, { updateAlbumCover })
    Object.assign(deps.albumCoversRepo, { listDue: listAlbumsDueForCover })
    return { deps, read, acquire, release, listAlbumsDueForCover, updateAlbumCover, raise }
  }

  it('reads due albums under a lease and writes a complete cover to the album itself', async () => {
    const { deps, read, release, listAlbumsDueForCover, updateAlbumCover } = fixture()
    await backfillMusicArtwork(deps, 100)
    expect(listAlbumsDueForCover).toHaveBeenCalledWith(
      { retryBefore: 100 - 86_400_000, refreshBefore: 100 - 30 * 86_400_000 },
      ARTWORK_BACKFILL_ALBUM_LIMIT,
    )
    expect(read).toHaveBeenCalledWith(ALBUM_ID)
    expect(updateAlbumCover).toHaveBeenCalledWith('held', 'https://cover/250')
    expect(release).toHaveBeenCalledOnce()
  })

  it('refreshes the cover of a saved album no file holds, on its own catalog item', async () => {
    const { deps, listAlbumsDueForCover, updateAlbumCover } = fixture()
    listAlbumsDueForCover.mockResolvedValueOnce([{ itemId: 'saved', albumKey: ALBUM_KEY }])
    await backfillMusicArtwork(deps, 100)
    expect(updateAlbumCover).toHaveBeenCalledExactlyOnceWith('saved', 'https://cover/250')
  })

  it('keeps the previous cover on degraded responses and failures [spec: music/library/held-cover-follows-airmeta]', async () => {
    const { deps, read, updateAlbumCover } = fixture()
    read.mockResolvedValueOnce({ ...album(), degraded: true })
    read.mockRejectedValueOnce(new Error('upstream unavailable'))
    for (let i = 0; i < 2; i++) await backfillMusicArtwork(deps, 100)
    expect(updateAlbumCover.mock.calls).toEqual(Array.from({ length: 2 }, () => ['held', null]))
  })

  it('keeps the cover AirMeta shows for an album it has no edition of yet [spec: music/library/held-cover-follows-airmeta]', async () => {
    const { deps, read, updateAlbumCover } = fixture()
    read.mockResolvedValueOnce({ ...album({ preferredRelease: null }), degraded: false })
    await backfillMusicArtwork(deps, 100)
    expect(updateAlbumCover).toHaveBeenCalledExactlyOnceWith('held', 'https://cover/250')
  })

  it('stops when the lease is held or AirMeta asks for a cooldown', async () => {
    const { deps, read, listAlbumsDueForCover, updateAlbumCover, acquire, raise } = fixture()
    acquire.mockResolvedValueOnce(false)
    await backfillMusicArtwork(deps, 100)
    expect(listAlbumsDueForCover).not.toHaveBeenCalled()
    listAlbumsDueForCover.mockResolvedValueOnce([
      { itemId: 'held', albumKey: ALBUM_KEY },
      { itemId: 'later', albumKey: ALBUM_KEY },
    ])
    read.mockRejectedValueOnce(new MetadataBusyError(30))
    await backfillMusicArtwork(deps, 100)
    expect(raise).toHaveBeenCalledWith('metadata_busy_until', 30_100, 100)
    expect(updateAlbumCover).not.toHaveBeenCalled()
    expect(read).toHaveBeenCalledOnce()
  })
})
