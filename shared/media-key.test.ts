import { describe, expect, it } from 'vitest'
import {
  airMetaIdOf,
  airMetaKey,
  buildMediaKey,
  buildTmdbMediaKey,
  editionKey,
  getMediaKeyLibraryKind,
  isAirMetaId,
  isCanonicalAirMetaId,
  isMusicBrainzId,
  musicRequestTarget,
  parseAirMetaKey,
  parseEditionKey,
  parseMediaKey,
  parseTmdbMediaKey,
} from './media-key'

describe('media key helpers', () => {
  it('tells a MusicBrainz id from a key or any other value', () => {
    expect(isMusicBrainzId('b1392450-e666-3926-a536-22c65f834433')).toBe(true)
    expect(isMusicBrainzId('musicbrainz:release-group:b1392450-e666-3926-a536-22c65f834433')).toBe(false)
    expect(isMusicBrainzId('deezer-3135556')).toBe(false)
  })

  it('recognizes only bare lowercase UUIDv7 as permanent AirMeta ids', () => {
    const id = '01a27b53-b461-7caa-a89c-92572d2c3d23'
    expect(isCanonicalAirMetaId(id)).toBe(true)
    for (const kind of ['album', 'artist', 'song', 'book', 'author'] as const) {
      expect(parseAirMetaKey(airMetaKey(kind, id))).toEqual({ kind, id })
    }
    for (const alias of [`am-${id}`, 'mb-b1392450-e666-3926-a536-22c65f834433', 'ol-OL45883W']) {
      expect(isAirMetaId(alias)).toBe(true)
      expect(isCanonicalAirMetaId(alias)).toBe(false)
    }
    for (const invalid of [id.toUpperCase(), id.replace('-7caa', '-4caa'), id.replace('-a89c', '-c89c'), id.slice(1)]) {
      expect(isAirMetaId(invalid)).toBe(false)
    }
  })

  it('builds provider-prefixed media keys', () => {
    expect(buildTmdbMediaKey('movie', 550)).toBe('tmdb:movie:550')
    expect(buildTmdbMediaKey('tv', 1399)).toBe('tmdb:tv:1399')
    expect(
      buildMediaKey({
        provider: 'musicbrainz',
        resourceType: 'release-group',
        id: 'f5093c06-23e3-404f-aeaa-40f72885ee3a',
      }),
    ).toBe('musicbrainz:release-group:f5093c06-23e3-404f-aeaa-40f72885ee3a')
    expect(
      buildMediaKey({
        provider: 'musicbrainz',
        resourceType: 'release',
        id: '59211ea4-fb59-49dd-a69e-83d1666a1aa5',
      }),
    ).toBe('musicbrainz:release:59211ea4-fb59-49dd-a69e-83d1666a1aa5')
    expect(airMetaKey('song', 'am-01a27b53-b461-7caa-a89c-92572d2c3d23')).toBe(
      'airmeta:song:am-01a27b53-b461-7caa-a89c-92572d2c3d23',
    )
    expect(buildMediaKey({ provider: 'isbn', resourceType: 'book', id: '9780140328721' })).toBe(
      'isbn:book:9780140328721',
    )
    expect(buildMediaKey({ provider: 'openlibrary', resourceType: 'work', id: 'OL45883W' })).toBe(
      'openlibrary:work:OL45883W',
    )
    expect(buildMediaKey({ provider: 'openlibrary', resourceType: 'edition', id: 'OL7353617M' })).toBe(
      'openlibrary:edition:OL7353617M',
    )
  })

  it('parses provider-prefixed media keys', () => {
    expect(parseMediaKey('tmdb:movie:550')).toEqual({ provider: 'tmdb', resourceType: 'movie', id: '550' })
    expect(parseMediaKey('musicbrainz:release-group:f5093c06-23e3-404f-aeaa-40f72885ee3a')).toEqual({
      provider: 'musicbrainz',
      resourceType: 'release-group',
      id: 'f5093c06-23e3-404f-aeaa-40f72885ee3a',
    })
    expect(parseMediaKey('musicbrainz:release:59211ea4-fb59-49dd-a69e-83d1666a1aa5')).toEqual({
      provider: 'musicbrainz',
      resourceType: 'release',
      id: '59211ea4-fb59-49dd-a69e-83d1666a1aa5',
    })
    expect(parseMediaKey('isbn:book:9780140328721')).toEqual({
      provider: 'isbn',
      resourceType: 'book',
      id: '9780140328721',
    })
    expect(parseMediaKey('openlibrary:work:OL45883W')).toEqual({
      provider: 'openlibrary',
      resourceType: 'work',
      id: 'OL45883W',
    })
    expect(parseMediaKey('openlibrary:edition:OL7353617M')).toEqual({
      provider: 'openlibrary',
      resourceType: 'edition',
      id: 'OL7353617M',
    })
  })

  it('rejects malformed media keys', () => {
    expect(parseMediaKey('movie:550')).toBeNull()
    expect(parseMediaKey('tmdb::550')).toBeNull()
    expect(parseMediaKey('tmdb:movie:')).toBeNull()
    expect(parseMediaKey('tmdb:movie:550:extra')).toBeNull()
  })

  it('parses only valid tmdb movie and tv keys', () => {
    expect(parseTmdbMediaKey('tmdb:movie:550')).toEqual({ kind: 'movie', tmdbId: 550 })
    expect(parseTmdbMediaKey('tmdb:tv:1399')).toEqual({ kind: 'tv', tmdbId: 1399 })
    expect(parseTmdbMediaKey('tmdb:person:1')).toBeNull()
    expect(parseTmdbMediaKey('tmdb:movie:abc')).toBeNull()
    expect(parseTmdbMediaKey('tmdb:movie:001')).toBeNull()
  })

  it('parses AirMeta keys of every kind, and treats their ids as opaque', () => {
    expect(parseAirMetaKey('airmeta:album:mb-f5093c06-23e3-404f-aeaa-40f72885ee3a')).toEqual({
      kind: 'album',
      id: 'mb-f5093c06-23e3-404f-aeaa-40f72885ee3a',
    })
    expect(parseAirMetaKey('airmeta:book:ol-OL45883W')).toEqual({ kind: 'book', id: 'ol-OL45883W' })
    expect(parseAirMetaKey('airmeta:song:am-01a27b53-b461-7caa-a89c-92572d2c3d23')?.kind).toBe('song')
    expect(parseAirMetaKey('airmeta:release:mb-x')).toBeNull()
    expect(parseAirMetaKey('airmeta:album:not an id')).toBeNull()
    expect(parseAirMetaKey('musicbrainz:release-group:f5093c06-23e3-404f-aeaa-40f72885ee3a')).toBeNull()
    expect(airMetaIdOf('airmeta:artist:mb-5441c29d-3602-4898-b1a1-b77fa23b8e50', 'artist')).toBe(
      'mb-5441c29d-3602-4898-b1a1-b77fa23b8e50',
    )
    expect(airMetaIdOf('airmeta:artist:mb-5441c29d-3602-4898-b1a1-b77fa23b8e50', 'album')).toBeNull()
    expect(isAirMetaId('ol-OL45883W')).toBe(true)
    expect(isAirMetaId('douban-1234567')).toBe(false)
    expect(isAirMetaId('f5093c06-23e3-404f-aeaa-40f72885ee3a')).toBe(false)
  })

  it('names an album edition by its MusicBrainz release, never as an identity', () => {
    expect(editionKey('59211ea4-fb59-49dd-a69e-83d1666a1aa5')).toBe(
      'musicbrainz:release:59211ea4-fb59-49dd-a69e-83d1666a1aa5',
    )
    expect(parseEditionKey('musicbrainz:release:59211ea4-fb59-49dd-a69e-83d1666a1aa5')).toBe(
      '59211ea4-fb59-49dd-a69e-83d1666a1aa5',
    )
    expect(parseEditionKey('musicbrainz:release:not-a-uuid')).toBeNull()
    expect(parseEditionKey('musicbrainz:release-group:f5093c06-23e3-404f-aeaa-40f72885ee3a')).toBeNull()
    expect(parseEditionKey('airmeta:album:mb-f5093c06-23e3-404f-aeaa-40f72885ee3a')).toBeNull()
  })

  it('tells which AirMeta keys a music request asks for', () => {
    expect(musicRequestTarget('airmeta:album:am-1')).toBe('album')
    expect(musicRequestTarget('airmeta:song:am-1')).toBe('song')
    expect(musicRequestTarget('airmeta:artist:am-1')).toBe('artist')
    expect(musicRequestTarget('airmeta:book:am-1')).toBeNull()
    expect(musicRequestTarget('musicbrainz:recording:8f88cc68-4fe2-4f4d-9b0f-ff3d06dba042')).toBeNull()
  })

  it('maps supported media keys to library kinds', () => {
    expect(getMediaKeyLibraryKind('tmdb:movie:550')).toBe('movie')
    expect(getMediaKeyLibraryKind('tmdb:tv:1399')).toBe('tv')
    expect(getMediaKeyLibraryKind('airmeta:album:mb-f5093c06-23e3-404f-aeaa-40f72885ee3a')).toBe('music')
    expect(getMediaKeyLibraryKind('airmeta:book:ol-OL45883W')).toBe('book')
    expect(getMediaKeyLibraryKind('airmeta:book:am-01a27b62-3357-7afc-a8f4-40381b5ded59')).toBe('book')
    expect(getMediaKeyLibraryKind('tmdb:person:1')).toBeNull()
    expect(getMediaKeyLibraryKind('airmeta:song:am-1')).toBeNull()
    expect(getMediaKeyLibraryKind('musicbrainz:release-group:f5093c06-23e3-404f-aeaa-40f72885ee3a')).toBeNull()
    expect(getMediaKeyLibraryKind('openlibrary:work:OL45883W')).toBeNull()
    expect(getMediaKeyLibraryKind('not-a-key')).toBeNull()
  })
})
