import { describe, expect, it } from 'vitest'
import { releaseCoversSeason, releaseSeasons, seasonSearchToken } from './release-season'

describe('release seasons', () => {
  it.each([
    ['Fake.Series.1399.S01.1080p', [1]],
    ['Fake.Series.S02E05.720p.WEB', [2]],
    ['Fake.Series.S02E05E06.720p', [2]],
    ['Fake Series S01-S03 Complete', [1, 2, 3]],
    ['Fake.Series.S01-03.BluRay', [1, 2, 3]],
    ['Fake Series Season 2 1080p', [2]],
    ['Fake Series Seasons 1-3', [1, 2, 3]],
    ['Fake_Series_Season_4_to_5', [4, 5]],
    ['假剧 第2季 1080p', [2]],
    ['假剧 第1-3季', [1, 2, 3]],
    ['Fake Series Complete Series 1080p', []],
    ['Fake.Movie.2024.1080p.x265', []],
    ['Fake.Series.S01.S03.Pack', [1, 3]],
  ])('reads %s', (title, seasons) => {
    expect(releaseSeasons(title)).toEqual(seasons)
  })

  it.each([
    '[SubsPlease] Jujutsu Kaisen S2 - 05 (1080p).mkv',
    '[SubsPlease] Jujutsu Kaisen S2 - 5 (1080p).mkv',
    '[SubsPlease] Jujutsu Kaisen S02 - 05 (1080p).mkv',
  ])('reads %s as season 2, not a range', (title) => {
    expect(releaseSeasons(title)).toEqual([2])
    expect(releaseCoversSeason(title, 3)).toBe(false)
  })

  it('does not read season tokens inside words or codecs', () => {
    expect(releaseSeasons('Fake.Series.2024.1080p.WEBRip.DDPS5.1')).toEqual([])
    expect(releaseCoversSeason('Fake.Series.S01-S03', 2)).toBe(true)
    expect(releaseCoversSeason('Fake.Series.S01', 2)).toBe(false)
  })

  it('formats a search token', () => {
    expect(seasonSearchToken(2)).toBe('S02')
    expect(seasonSearchToken(12)).toBe('S12')
  })
})
