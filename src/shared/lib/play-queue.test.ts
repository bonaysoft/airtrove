import type { PlaylistOtherEntry, PlaylistVideoEntry } from '@shared/types/shelf'
import { afterEach, describe, expect, it } from 'vitest'
import { entryWatchPath, nextInQueue, queueItems, startQueue } from './play-queue'

function entry(overrides: Partial<PlaylistVideoEntry> & Pick<PlaylistVideoEntry, 'entryId'>): PlaylistVideoEntry {
  return {
    kind: 'movie',
    tmdbId: 550,
    seasonNumber: null,
    episodeNumber: null,
    title: 'Fight Club',
    episodeTitle: null,
    releaseYear: '1999',
    overview: null,
    rating: null,
    posterUrl: null,
    backdropUrl: 'https://img/fc.jpg',
    durationSeconds: null,
    ...overrides,
  }
}

const OTHER: PlaylistOtherEntry = { entryId: 'c', kind: 'other', title: 'Severance' }

const ENTRIES = [
  entry({ entryId: 'a' }),
  entry({ entryId: 'b', kind: 'episode', tmdbId: 95396, seasonNumber: 1, episodeNumber: 2, title: 'Severance' }),
  OTHER,
  entry({ entryId: 'd', tmdbId: 27205, title: 'Inception' }),
]

afterEach(() => sessionStorage.clear())

describe('play queue', () => {
  it('opens films and episodes in the web player, and skips what it cannot open', () => {
    expect(ENTRIES.map(entryWatchPath)).toEqual(['/watch/movie/550', '/watch/tv/95396/1/2', null, '/watch/movie/27205'])
    expect(entryWatchPath(entry({ entryId: 'x', kind: 'episode', tmdbId: 1 }))).toBeNull()
  })

  it('plays a playlist in order, one entry after another [spec: playlists/play-reorder-remove]', () => {
    const items = queueItems(ENTRIES, (item) => item.title)
    expect(startQueue('pl-1', items)).toBe('/watch/movie/550?queue=pl-1')
    expect(nextInQueue('pl-1', '/watch/movie/550')).toEqual({
      path: '/watch/tv/95396/1/2?queue=pl-1',
      label: 'Severance',
      stillUrl: 'https://img/fc.jpg',
    })
    expect(nextInQueue('pl-1', '/watch/tv/95396/1/2')?.path).toBe('/watch/movie/27205?queue=pl-1')
    expect(nextInQueue('pl-1', '/watch/movie/27205')).toBeNull()
    expect(nextInQueue('other', '/watch/movie/550')).toBeNull()
    expect(nextInQueue(null, '/watch/movie/550')).toBeNull()
    expect(startQueue('empty', [])).toBeNull()
  })

  it('shuffles every playable entry', () => {
    const shuffled = queueItems(
      ENTRIES,
      (item) => item.title,
      true,
      () => 0,
    )
    expect(shuffled.map((item) => item.path)).toEqual(['/watch/tv/95396/1/2', '/watch/movie/27205', '/watch/movie/550'])
  })
})
