import { expect, it } from 'vitest'
import { createGenreGroups, musicGenreArtwork } from './music-genres'

it('stops at C-Pop and follows each fusion branch to a browsing genre [spec: music/library/genre-groups]', () => {
  const { group, matchingTags } = createGenreGroups(
    new Map([
      ['mandopop', ['c-pop']],
      ['cantopop', ['c-pop']],
      ['c-pop', ['pop']],
      ['blues rock', ['blues', 'rock']],
      ['post-britpop', ['alternative rock']],
      ['alternative rock', ['rock']],
      ['rock and roll', ['rock']],
      ['alternative hip hop', ['hip hop']],
      ['chipmunk soul', ['hip hop']],
      ['space rock revival', ['neo-psychedelia', 'space rock']],
      ['neo-psychedelia', ['psychedelic']],
      ['space rock', ['psychedelic rock']],
      ['psychedelic rock', ['rock']],
      ['industrial', []],
    ]),
  )
  expect(group(['mandopop', 'CANTOpop', 'C-Pop'])).toEqual(['C-Pop'])
  expect(group(['alternative hip hop', 'chipmunk soul'])).toEqual(['Hip Hop'])
  expect(group(['post-britpop', 'rock and roll', 'space rock revival'])).toEqual(['Rock'])
  expect(group(['blues rock', 'industrial', 'new style'])).toEqual(['Blues', 'Rock', 'Other'])
  const tags = ['  Mandopop ', 'blues rock', 'industrial', 'new style', 'POP']
  expect(matchingTags(tags, ' Pop ')).toEqual(['POP'])
  expect(matchingTags(tags, 'C-Pop')).toEqual(['  Mandopop '])
  for (const genre of ['Blues', 'Rock']) expect(matchingTags(tags, genre)).toEqual(['blues rock'])
  expect(matchingTags(tags, 'Other')).toEqual(['industrial', 'new style'])
  expect(matchingTags(tags, 'absent')).toEqual([])
})

it('ignores blank tags and terminates a cycle with or without a known ancestor', () => {
  const { group } = createGenreGroups(
    new Map([
      ['a', ['b']],
      ['b', ['a', 'jazz', 'folk']],
      ['c', ['c']],
    ]),
  )
  expect(group([])).toEqual([])
  expect(group(['   '])).toEqual([])
  expect(group(['a', 'b'])).toEqual(['Folk'])
  expect(group(['c'])).toEqual(['Other'])
})

it('provides a distinct artwork key for every browsing category', () => {
  const labels = [
    'Ambient',
    'Americana',
    'Ballad',
    'Blues',
    'C-Pop',
    'Country',
    'Electronic',
    'Folk',
    'Hip Hop',
    'Pop',
    'Punk',
    'R&B',
    'Rock',
    'Singer-Songwriter',
    'Soul',
    'Other',
  ]
  const images = labels.map((name) => musicGenreArtwork(name.toLowerCase()))
  expect(images).not.toContain(undefined)
  expect(new Set(images).size).toBe(labels.length)
  expect(musicGenreArtwork('new style')).toBeUndefined()
})
