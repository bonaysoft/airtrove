import { normalizeTitle } from '@shared/media-names'
import type { StorageScanFileCandidate } from '@shared/types/library'
import type { MediaSearchItem } from '@shared/types/metadata'
import { rankCandidates } from '@tftt/airfin-core'
import { describe, expect, it, vi } from 'vitest'
import { rankScanCandidates } from '../usecases/video-scan-candidates'
import { wholeSeriesTitles } from './scan-match'

vi.mock(import('@tftt/airfin-core'), { spy: true })

const item = (id: number, kind: MediaSearchItem['kind'], title: string, year: string | null, originalTitle = title) =>
  ({
    id,
    kind,
    title,
    originalTitle,
    overview: '',
    posterUrl: null,
    backdropUrl: null,
    releaseYear: year,
    rating: null,
    genres: [],
  }) as MediaSearchItem

const videoId = (candidate: StorageScanFileCandidate) => (candidate.kind === 'video' ? candidate.media.id : null)

describe('rankScanCandidates', () => {
  it('ranks a title and year match first, then the title, then the year, keeping the search order otherwise', () => {
    const ranked = rankScanCandidates(
      { title: 'The.Zone of Interest', creator: null, year: 2023, seasonNumber: null, episodeNumber: null },
      'movies',
      [
        item(1, 'movie', 'Something Else', '2023'),
        item(2, 'movie', 'Unrelated', '1999'),
        item(3, 'tv', 'The Zone of Interest', '2020'),
        item(4, 'movie', '利益区域', '2023', 'The Zone of Interest'),
        item(5, 'person' as MediaSearchItem['kind'], 'The Zone of Interest', '2023'),
        item(6, 'movie', 'Also Unrelated', null),
      ],
    )
    expect(ranked.map((candidate) => [videoId(candidate), candidate.reason, candidate.best])).toEqual([
      [4, 'title_and_year', true],
      [3, 'title', false],
      [1, 'year', false],
      [2, 'search', false],
    ])
  })

  it('prefers the expected kind on a tie and offers no best guess when nothing matches', () => {
    const ranked = rankScanCandidates(
      { title: 'Severance', creator: null, year: null, seasonNumber: 1, episodeNumber: 3 },
      'tvshows',
      [item(1, 'movie', 'Severance', '2011'), item(2, 'tv', 'Severance', '2022')],
    )
    expect(ranked.map((candidate) => [videoId(candidate), candidate.best])).toEqual([
      [2, true],
      [1, false],
    ])
    expect(
      rankScanCandidates({ title: '', creator: null, year: null, seasonNumber: null, episodeNumber: null }, 'movies', [
        item(1, 'movie', 'Anything', null),
      ]),
    ).toEqual([expect.objectContaining({ reason: 'search', best: false })])
  })

  it('projects nonblank titles and distinguishes a movie and a series with the same TMDB ID', () => {
    const coreRank = vi.mocked(rankCandidates).mockClear()
    const series = item(1, 'tv', 'The Thing', '1982', ' ')
    const alias = item(2, 'movie', ' ', '1982', 'The Thing')
    const movie = item(1, 'movie', 'The Thing', '1982')
    const movieGuess = guess('The Thing', null, 1982)

    expect(rankScanCandidates(movieGuess, 'movies', [series, alias, movie])).toEqual([
      { kind: 'video', media: movie, reason: 'title_and_year', best: true },
      { kind: 'video', media: series, reason: 'title_and_year', best: false },
      { kind: 'video', media: alias, reason: 'title_and_year', best: false },
    ])
    expect(coreRank).toHaveBeenCalledExactlyOnceWith(
      movieGuess,
      [
        { id: 1, names: [{ value: 'The Thing', primary: true }], year: 1982, type: 'series' },
        { id: 2, names: [{ value: 'The Thing' }], year: 1982, type: 'movie' },
        {
          id: 1,
          names: [{ value: 'The Thing', primary: true }, { value: 'The Thing' }],
          year: 1982,
          type: 'movie',
        },
      ],
      { type: 'movie' },
    )
  })

  it('matches a series by its extra names without giving them to a film of the same TMDB ID', () => {
    const film = item(1, 'movie', 'Film Title', '1982', 'Film Original')
    const series = item(1, 'tv', 'Series Title', '1982', 'Series Original')
    const ranked = rankScanCandidates(
      guess('Romaji Title', null),
      'tvshows',
      [film, series],
      new Map([[1, ['Romaji Title']]]),
    )
    expect(ranked.map((candidate) => [videoId(candidate), candidate.reason, candidate.best])).toEqual([
      [1, 'title', true],
      [1, 'search', false],
    ])
    expect(ranked[0]?.kind === 'video' ? ranked[0].media : null).toBe(series)
    expect(ranked[1]?.kind === 'video' ? ranked[1].media : null).toBe(film)
  })

  it('compares titles by their letters and digits only', () => {
    expect(normalizeTitle('Spider-Man: No Way Home!')).toBe('spider man no way home')
    expect(normalizeTitle('千与千寻')).toBe('千与千寻')
  })

  it('compares downloaded book names in either Chinese writing', () => {
    expect(normalizeTitle('心太软')).toBe(normalizeTitle('心太軟'))
    expect(normalizeTitle('任贤齐')).toBe(normalizeTitle('任賢齊'))
  })
})

const guess = (title: string, creator: string | null, year: number | null = null) => ({
  title,
  creator,
  year,
  seasonNumber: null,
  episodeNumber: null,
})

describe('wholeSeriesTitles', () => {
  it('keeps a title that adds words to another title in the list from identifying a file', () => {
    for (const [titles, kept] of [
      [['Shingeki no Kyojin', 'Shingeki no Kyojin The Final Season'], ['Shingeki no Kyojin']],
      [['Shingeki no Kyojin The Final Season', 'Shingeki no Kyojin'], ['Shingeki no Kyojin']],
      [['Shingeki no Kyojin', 'Shingeki no Kyojin:The Final Season'], ['Shingeki no Kyojin']],
      [['Sousou no Frieren～2nd Season', 'Sousou no Frieren'], ['Sousou no Frieren']],
      [
        ['Mushoku Tensei: Isekai Ittara Honki Dasu', 'Mushoku Tensei III: Isekai Ittara Honki Dasu'],
        ['Mushoku Tensei: Isekai Ittara Honki Dasu'],
      ],
      [
        ['Mushoku Tensei III: Isekai Ittara Honki Dasu', 'Mushoku Tensei: Isekai Ittara Honki Dasu'],
        ['Mushoku Tensei: Isekai Ittara Honki Dasu'],
      ],
    ] as const) {
      expect(wholeSeriesTitles(titles)).toEqual(kept)
    }
  })

  it('keeps spellings with the same words, a lone title, and other titles beside an empty one', () => {
    expect(wholeSeriesTitles(['Shokugeki no Soma', 'Shokugeki No Souma'])).toEqual([
      'Shokugeki no Soma',
      'Shokugeki No Souma',
    ])
    expect(wholeSeriesTitles(['Shokugeki No Souma', 'Shokugeki no Soma'])).toEqual([
      'Shokugeki No Souma',
      'Shokugeki no Soma',
    ])
    expect(wholeSeriesTitles(['Shokugeki no Soma'])).toEqual(['Shokugeki no Soma'])
    expect(wholeSeriesTitles(['『』', 'Shingeki no Kyojin', 'Shingeki no Kyojin The Final Season'])).toEqual([
      'Shingeki no Kyojin',
    ])
    expect(wholeSeriesTitles(['Shingeki no Kyojin The Final Season', 'Shingeki no Kyojin', '『』'])).toEqual([
      'Shingeki no Kyojin',
    ])
  })
})
