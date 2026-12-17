import { expect, it } from 'vitest'
import { musicGenreArtwork, musicGenres, musicGenreTags } from './music-genres'

it('keeps C-Pop distinct and makes every fusion parent browsable [spec: music/library/genre-groups]', () => {
  expect(musicGenres(['mandopop', 'CANTOpop', 'zhongguo feng'])).toEqual(['C-Pop'])
  expect(musicGenres([' pop rock ', 'POP', 'Post-Grunge', 'new style', 'New Style', ''])).toEqual([
    'Pop',
    'Rock',
    'new style',
  ])
  expect(musicGenres(['brostep', 'deep house', 'chillwave'])).toEqual(['Electronic'])
  expect(musicGenreTags('Pop')).not.toContain('mandopop')
  expect(musicGenreTags('C-Pop')).toContain('mandopop')
  for (const genre of ['Pop', 'Rock']) expect(musicGenreTags(genre)).toContain('pop rock')
  expect(musicGenreArtwork('new style')).toBeUndefined()
})

it('groups the 44 catalog styles into 15 genres with distinct artwork', () => {
  const styles = [
    'acoustic rock',
    'alternative pop',
    'alternative rock',
    'ambient',
    'americana',
    'art pop',
    'ballad',
    'blue-eyed soul',
    'blues',
    'brostep',
    'chamber pop',
    'chillwave',
    'contemporary country',
    'contemporary r&b',
    'country',
    'country pop',
    'country rock',
    'dance-pop',
    'deep house',
    'downtempo',
    'electroclash',
    'electronic',
    'electropop',
    'folk',
    'folk pop',
    'french house',
    'future bass',
    'hip hop',
    'house',
    'indie folk',
    'mandopop',
    'neo soul',
    'pop',
    'pop punk',
    'pop rap',
    'pop rock',
    'pop soul',
    'post-grunge',
    'rock',
    'singer-songwriter',
    'soft rock',
    'soul',
    'synth-pop',
    'zhongguo feng',
  ]
  const genres = musicGenres(styles)
  expect(genres).toHaveLength(15)
  const images = genres.map((name) => musicGenreArtwork(name.toLowerCase()))
  expect(images).not.toContain(undefined)
  expect(new Set(images).size).toBe(15)
  for (const style of styles) {
    for (const group of musicGenres([style])) expect(musicGenreTags(group)).toContain(style)
  }
})
