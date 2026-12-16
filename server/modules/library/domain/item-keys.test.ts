import { describe, expect, it } from 'vitest'
import {
  bookKey,
  catalogKeyOf,
  LEGACY_BOOK_ITEM_PROVIDERS,
  legacyBookOfExternalId,
  mediaKeyOfIds,
  PROVIDERS,
  platformAlbumKey,
  platformOfProvider,
  platformSongKey,
  sourceSongKeyOf,
  workMediaKey,
} from './item-keys'

describe('the keys of songs and of marked works', () => {
  it("keys a music service's song and its album by the service", () => {
    expect(platformSongKey('netease', '186016')).toEqual({
      type: 'Audio',
      provider: 'netease-track',
      externalId: '186016',
    })
    expect(platformAlbumKey('netease', '18905')).toEqual({
      type: 'MusicAlbum',
      provider: 'netease-album',
      externalId: '18905',
    })
    expect(platformOfProvider('netease-track')).toBe('netease')
    expect(platformOfProvider('netease-album')).toBe('netease')
    expect(platformOfProvider(PROVIDERS.airmetaAlbumTrack)).toBeNull()
    expect(platformOfProvider('musicbrainz-release-group-track')).toBeNull()
    expect(platformOfProvider('tmdb-movie')).toBeNull()
  })

  it("reads a marked work's media key from its own id, and no other", () => {
    expect(workMediaKey('Movie', { provider: PROVIDERS.tmdbMovie, externalId: '550' })).toBe('tmdb:movie:550')
    expect(workMediaKey('Series', { provider: PROVIDERS.tmdbTv, externalId: '1399' })).toBe('tmdb:tv:1399')
    expect(workMediaKey('Movie', { provider: PROVIDERS.tmdbMovie, externalId: 'x' })).toBeNull()
    expect(workMediaKey('Movie', { provider: PROVIDERS.imdb, externalId: 'tt0137523' })).toBeNull()
    expect(workMediaKey('MusicAlbum', { provider: PROVIDERS.airmetaAlbum, externalId: 'mb-rg' })).toBe(
      'airmeta:album:mb-rg',
    )
    expect(workMediaKey('MusicAlbum', { provider: PROVIDERS.musicbrainzReleaseGroup, externalId: 'rg' })).toBeNull()
    expect(workMediaKey('Book', { provider: PROVIDERS.airmetaBook, externalId: 'ol-OL1W' })).toBe(
      'airmeta:book:ol-OL1W',
    )
    expect(workMediaKey('Book', { provider: 'douban-book', externalId: '1' })).toBeNull()
  })
})

const MB = 'mb-b1392450-e666-3926-a536-22c65f834433'
const AM = 'am-01a27b62-3357-7afc-a8f4-40381b5ded59'

describe('the catalog key of a work, and the work of an item', () => {
  it('names the item each kind of media key is, by its AirMeta id alone', () => {
    expect(catalogKeyOf('tmdb:movie:603')).toEqual({ type: 'Movie', provider: PROVIDERS.tmdbMovie, externalId: '603' })
    expect(catalogKeyOf('tmdb:tv:95396')).toEqual({ type: 'Series', provider: PROVIDERS.tmdbTv, externalId: '95396' })
    expect(catalogKeyOf(`airmeta:album:${MB}`)).toEqual({
      type: 'MusicAlbum',
      provider: PROVIDERS.airmetaAlbum,
      externalId: MB,
    })
    expect(catalogKeyOf(`airmeta:song:${AM}`)).toEqual({
      type: 'Audio',
      provider: PROVIDERS.airmetaSong,
      externalId: AM,
    })
    expect(catalogKeyOf(`airmeta:artist:${MB}`)).toMatchObject({ type: 'MusicArtist', externalId: MB })
    expect(catalogKeyOf(`airmeta:author:${AM}`)).toMatchObject({ type: 'Person', externalId: AM })
    expect(catalogKeyOf('airmeta:book:ol-OL893415W')).toEqual({
      type: 'Book',
      provider: PROVIDERS.airmetaBook,
      externalId: 'ol-OL893415W',
    })
    expect(catalogKeyOf('musicbrainz:recording:b1392450-e666-3926-a536-22c65f834433')).toBeNull()
    expect(catalogKeyOf('openlibrary:work:OL893415W')).toBeNull()
    expect(catalogKeyOf('spotify:track:1')).toBeNull()
    expect(sourceSongKeyOf('netease:track:501')).toEqual({
      type: 'Audio',
      provider: 'netease-track',
      externalId: '501',
    })
    expect(sourceSongKeyOf('netease:album:1')).toBeNull()
    expect(sourceSongKeyOf('airmeta:track:1')).toBeNull()
    expect(mediaKeyOfIds('Audio', [{ provider: 'netease-track', externalId: '501' }])).toBe('netease:track:501')
    expect(mediaKeyOfIds('Audio', [{ provider: 'netease-album', externalId: '500' }])).toBeNull()
  })

  it('reads the media key back from an item’s ids, and none from ids no key names', () => {
    const ids = (provider: string, externalId: string) => [{ provider, externalId }]
    expect(mediaKeyOfIds('Movie', ids(PROVIDERS.tmdbMovie, '603'))).toBe('tmdb:movie:603')
    expect(mediaKeyOfIds('Series', ids(PROVIDERS.tmdbTv, '95396'))).toBe('tmdb:tv:95396')
    expect(mediaKeyOfIds('MusicArtist', ids(PROVIDERS.airmetaArtist, MB))).toBe(`airmeta:artist:${MB}`)
    expect(mediaKeyOfIds('MusicAlbum', ids(PROVIDERS.airmetaAlbum, MB))).toBe(`airmeta:album:${MB}`)
    expect(mediaKeyOfIds('Audio', ids(PROVIDERS.airmetaSong, AM))).toBe(`airmeta:song:${AM}`)
    expect(mediaKeyOfIds('Audio', ids(PROVIDERS.airmetaStandaloneSong, MB))).toBe(`airmeta:song:${MB}`)
    expect(mediaKeyOfIds('MusicArtist', ids(PROVIDERS.musicbrainzArtist, 'b1392450'))).toBeNull()
    expect(mediaKeyOfIds('AudioBook', ids(`${PROVIDERS.airmetaBook}-audiobook`, 'ol-OL893415W'))).toBe(
      'airmeta:book:ol-OL893415W',
    )
    expect(mediaKeyOfIds('Book', ids('douban-book', '4820710'))).toBe('doubanbook:book:4820710')
    expect(mediaKeyOfIds('AudioBook', ids('isbn-audiobook', '9780141036144'))).toBe('isbn:book:9780141036144')
    expect(
      mediaKeyOfIds('Book', [
        { provider: 'douban-book', externalId: '4820710' },
        { provider: PROVIDERS.airmetaBook, externalId: AM },
      ]),
    ).toBe(`airmeta:book:${AM}`)
    expect(mediaKeyOfIds('Book', ids('elsewhere', '1'))).toBeNull()
    expect(mediaKeyOfIds('Audio', [])).toBeNull()
    expect(mediaKeyOfIds('Season', [])).toBeNull()
  })

  it('keys an ebook and an audiobook of one AirMeta book apart', () => {
    expect(bookKey(`airmeta:book:${AM}`, 'ebook')).toEqual({ type: 'Book', provider: 'airmeta-book', externalId: AM })
    expect(bookKey(`airmeta:book:${AM}`, 'audiobook')).toEqual({
      type: 'AudioBook',
      provider: 'airmeta-book-audiobook',
      externalId: AM,
    })
    expect(bookKey('doubanbook:book:4820710', 'ebook')).toBeNull()
  })

  it('reads a book filed under a Douban book or an ISBN only as the old key to ask AirMeta by', () => {
    expect(LEGACY_BOOK_ITEM_PROVIDERS).toEqual(['douban-book', 'douban-book-audiobook', 'isbn', 'isbn-audiobook'])
    expect(legacyBookOfExternalId({ provider: 'douban-book', externalId: '4820710' })).toEqual({
      mediaKey: 'doubanbook:book:4820710',
      format: 'ebook',
    })
    expect(legacyBookOfExternalId({ provider: 'isbn-audiobook', externalId: '9780141036144' })).toEqual({
      mediaKey: 'isbn:book:9780141036144',
      format: 'audiobook',
    })
    expect(legacyBookOfExternalId({ provider: PROVIDERS.airmetaBook, externalId: AM })).toBeNull()
  })
})
