import { expect, it } from 'vitest'
import { musicBrainzId, withMusicBrainzId } from './music-external-ids'

it('selects a MusicBrainz id by both source and type, without borrowing a different id', () => {
  const ids = [
    { source: 'deezer', type: 'artist', id: '123' },
    { source: 'musicbrainz', type: 'recording', id: 'recording-id' },
    { source: 'musicbrainz', type: 'artist', id: 'artist-id' },
  ]
  expect(musicBrainzId(ids, 'artist')).toBe('artist-id')
  expect(musicBrainzId(ids, 'recording')).toBe('recording-id')
  expect(musicBrainzId(ids, 'release-group')).toBeNull()
  expect(musicBrainzId([], 'artist')).toBeNull()
  expect(musicBrainzId(undefined, 'artist')).toBeNull()
})

it('keeps the linked recording first without repeating it or dropping other sources', () => {
  const linked = { source: 'musicbrainz', type: 'recording', id: 'a' }
  const another = { ...linked, id: 'b' }
  const album = { ...linked, type: 'release-group' }
  const platform = { ...linked, source: 'spotify' }
  const ids = [another, album, platform, linked]
  expect(withMusicBrainzId('recording', 'a', ids)).toEqual([linked, another, album, platform])
  expect(withMusicBrainzId('recording', null, ids)).toEqual(ids)
  expect(withMusicBrainzId('artist', undefined)).toEqual([])
})
