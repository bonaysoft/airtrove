import { describe, expect, it } from 'vitest'
import { type DownloadedFile, planArchive } from './archive-layout'

const file = (path: string, sizeBytes = 100, fileIdx: number | null = null): DownloadedFile => ({
  path,
  sizeBytes,
  fileIdx,
})

describe('planArchive', () => {
  it('lays a film out by its title and year, leaving samples and extras behind', () => {
    const placements = planArchive(
      [
        file('Sintel.2010.1080p/Sintel.2010.1080p.mkv', 900, 0),
        file('Sintel.2010.1080p/Sample/sample.mkv', 10, 1),
        file('Sintel.2010.1080p/Sintel.2010.1080p.nfo', 1, 2),
        file('Sintel.2010.1080p/.DS_Store', 1, 3),
      ],
      { kind: 'movie', title: 'Sintel', year: 2010, tmdbId: 45745 },
    )

    expect(placements).toEqual([
      {
        sourcePath: 'Sintel.2010.1080p/Sintel.2010.1080p.mkv',
        path: 'Movies/Sintel (2010) [tmdbid-45745]/Sintel (2010).mkv',
        fileName: 'Sintel (2010).mkv',
        contentType: 'video/x-matroska',
        sizeBytes: 900,
        fileIdx: 0,
      },
    ])
  })

  it('gives the parts of a film distinct names, the largest first', () => {
    const placements = planArchive([file('CD2/film.avi', 400), file('CD1/film.avi', 500)], {
      kind: 'movie',
      title: 'Film',
      year: null,
      tmdbId: 7,
    })

    expect(placements.map((placement) => [placement.sourcePath, placement.path])).toEqual([
      ['CD1/film.avi', 'Movies/Film [tmdbid-7]/Film.avi'],
      ['CD2/film.avi', 'Movies/Film [tmdbid-7]/Film - pt2.avi'],
    ])
  })

  it('lays a season pack out by episode, in episode order', () => {
    const placements = planArchive(
      [file('Show.S01/Show.S01E02.mkv', 100, 1), file('Show.S01/Show.S01E01.mkv', 200, 0)],
      { kind: 'series', title: 'Show: Reborn', year: 2020, tmdbId: 1399, releaseTitle: 'Show.S01.1080p' },
    )

    expect(placements.map((placement) => placement.path)).toEqual([
      'Series/Show Reborn (2020) [tmdbid-1399]/Season 01/Show Reborn (2020) - S01E01.mkv',
      'Series/Show Reborn (2020) [tmdbid-1399]/Season 01/Show Reborn (2020) - S01E02.mkv',
    ])
  })

  it('keeps an episode without a number in the season its release names', () => {
    const placements = planArchive([file('Show.S02/Finale.mkv')], {
      kind: 'series',
      title: 'Show',
      year: null,
      tmdbId: 1,
      releaseTitle: 'Show S02 1080p',
    })

    expect(placements[0].path).toBe('Series/Show [tmdbid-1]/Season 02/Finale.mkv')
  })

  it('keeps the files of other downloads under their folder by their paths inside the release', () => {
    const placements = planArchive(
      [file('Album/02 - Two.flac'), file('Album/01 - One.flac'), file('Album/cover.jpg')],
      {
        kind: 'files',
        folder: 'Downloads/Artist/Album',
        accept: ['audio'],
      },
    )

    expect(placements.map((placement) => placement.path)).toEqual([
      'Downloads/Artist/Album/01 - One.flac',
      'Downloads/Artist/Album/02 - Two.flac',
    ])
  })

  it('keeps unverified generic files out of default and configured media shelves', () => {
    for (const folder of ['music/Artist', 'BOOKS/Audio/Author', 'Ebooks/Author']) {
      expect(
        planArchive(
          [file('stray.flac'), file('stray.epub')],
          { kind: 'files', folder, accept: ['audio', 'book'] },
          { audiobook: 'Books/Audio' },
        ),
      ).toEqual([])
    }
  })

  it('ignores a path that climbs out of the download', () => {
    expect(planArchive([file('../escape.mkv')], { kind: 'movie', title: 'Film', year: null, tmdbId: 1 })).toEqual([])
  })

  it('places films and series under custom storage directories, including shared folders', () => {
    const dirs = { movie: 'Video/Library', tv: 'Video/Library' }
    const movie = planArchive(
      [file('Sintel.2010.mkv', 500, 0)],
      { kind: 'movie', title: 'Sintel', year: 2010, tmdbId: 45745 },
      dirs,
    )
    const series = planArchive(
      [file('Show.S01E01.mkv', 500, 0)],
      { kind: 'series', title: 'Show', year: 2020, tmdbId: 1399, releaseTitle: 'Show.S01' },
      dirs,
    )
    expect(movie[0].path).toBe('Video/Library/Sintel (2010) [tmdbid-45745]/Sintel (2010).mkv')
    expect(series[0].path).toBe('Video/Library/Show (2020) [tmdbid-1399]/Season 01/Show (2020) - S01E01.mkv')
  })
})
