import type { MusicAlbumSearchItem } from '@shared/types/metadata'
import { describe, expect, it } from 'vitest'
import { rankScanAlbums } from './named-scan-candidates'

// [spec: library/scan-music-and-books]

const album = (mbid: string, title: string, artist: string, year: string | null) =>
  ({
    mediaKey: `airmeta:album:mb-${mbid}`,
    albumId: `mb-${mbid}`,
    title,
    names: [],
    artist,
    artists: [{ id: artist, name: artist, joinPhrase: '' }],
    firstReleaseDate: year,
    releaseYear: year,
    releaseDate: year,
    country: null,
    primaryType: 'album',
    secondaryTypes: [],
    disambiguation: null,
    coverArt: { frontUrl: null, frontThumbnailUrl: null, backUrl: null, backThumbnailUrl: null },
  }) as MusicAlbumSearchItem

const guess = (title: string, creator: string | null, year: number | null = null) => ({
  title,
  creator,
  year,
  seasonNumber: null,
  episodeNumber: null,
})

describe('a folder written in the other Chinese writing', () => {
  it('takes the album the catalog titles in Traditional Chinese', () => {
    const results = [
      album('other', '神的孩子都在跳舞', '五月天', '2004'),
      album('poetry', '後青春期的詩', '五月天', '2008'),
    ]

    expect(rankScanAlbums(guess('后青春期的诗', '五月天', 2008), results)[0]).toEqual({
      kind: 'album',
      album: results[1],
      reason: 'title_and_creator',
      best: true,
    })
  })

  it('takes the album whose artist is written in the other script too', () => {
    const results = [album('soft', '心太軟', '任賢齊', '1996')]

    expect(rankScanAlbums(guess('心太软', '任贤齐', 1996), results)[0]).toEqual({
      kind: 'album',
      album: results[0],
      reason: 'title_and_creator',
      best: true,
    })
  })

  it('does not take an album whose title only shares the other album of that artist', () => {
    const results = [album('other', '神的孩子都在跳舞', '五月天', '2004')]

    expect(rankScanAlbums(guess('后青春期的诗', '五月天', 2004), results)[0]).toEqual({
      kind: 'album',
      album: results[0],
      reason: 'year',
      best: false,
    })
  })
})
