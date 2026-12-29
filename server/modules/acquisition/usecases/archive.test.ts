import { describe, expect, it } from 'vitest'
import { type ArchiveWork, containsPhrase, type DownloadedFile, nameKey, planArchive } from './archive'
import { albumWork } from './kinds/album-archive'
import { bookWork } from './kinds/book-archive'
import { folderWork } from './kinds/folder-archive'
import { episodesWork, filmWork } from './kinds/video-archive'

const file = (path: string, sizeBytes = 100, fileIdx: number | null = null): DownloadedFile => ({
  path,
  sizeBytes,
  fileIdx,
})

const sintel = filmWork({ title: 'Sintel', year: 2010, tmdbId: 45745, titles: ['Sintel', '辛特尔'] })

function place(files: DownloadedFile[], work: ArchiveWork, directories?: Record<string, string>) {
  return planArchive(files, work, directories).placements
}

describe('containsPhrase', () => {
  it('finds Chinese, Japanese and Korean titles inside the words around them', () => {
    const contains = (text: string, title: string) => containsPhrase(nameKey(text), nameKey(title))
    expect(contains('ファンタジー初回盤', 'ファンタジー')).toBe(true)
    expect(contains('周杰伦范特西2001', '范特西')).toBe(true)
    expect(contains('ひらがなのうた限定', 'ひらがなのうた')).toBe(true)
    expect(contains('아이유꽃갈피', '꽃갈피')).toBe(true)
    expect(contains('Abbey Roadside', 'Abbey Road')).toBe(false)
  })
})

describe('planArchive', () => {
  it('lays a film out by its title and year, leaving samples and extras behind', () => {
    const placements = place(
      [
        file('Sintel.2010.1080p/Sintel.2010.1080p.mkv', 900, 0),
        file('Sintel.2010.1080p/Sample/sample.mkv', 10, 1),
        file('Sintel.2010.1080p/Sintel.2010.1080p.nfo', 1, 2),
        file('Sintel.2010.1080p/.DS_Store', 1, 3),
      ],
      sintel,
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

  it('names each part of a film by its part, and leaves a video with no part out', () => {
    const plan = planArchive(
      [file('CD2/film.avi', 400), file('CD1/film.avi', 500), file('Film.Part.3.avi', 300), file('making-of.avi', 50)],
      filmWork({ title: 'Film', year: null, tmdbId: 7, titles: ['Film'] }),
    )

    expect(plan.placements.map((placement) => [placement.sourcePath, placement.path])).toEqual([
      ['CD1/film.avi', 'Movies/Film [tmdbid-7]/Film - pt1.avi'],
      ['CD2/film.avi', 'Movies/Film [tmdbid-7]/Film - pt2.avi'],
      ['Film.Part.3.avi', 'Movies/Film [tmdbid-7]/Film - pt3.avi'],
    ])
    expect(plan.leftOut).toEqual([{ path: 'making-of.avi', reason: 'extra-video' }])
  })

  it('reads a part marker anywhere in a film file name, but not a disc format such as DVD9', () => {
    const fightClub = filmWork({ title: 'Fight Club', year: 1999, tmdbId: 550, titles: ['Fight Club'] })
    for (const [first, second] of [
      ['Fight.Club.1999.DVDRip.XviD.CD1-GRP.avi', 'Fight.Club.1999.DVDRip.XviD.CD2-GRP.avi'],
      ['Fight.Club.1999.CD1.x264.mkv', 'Fight.Club.1999.CD2.x264.mkv'],
    ]) {
      const extension = first.slice(first.lastIndexOf('.'))
      const plan = planArchive([file(`Fight.Club/${first}`, 700), file(`Fight.Club/${second}`, 690)], fightClub)
      expect(plan.placements.map((placement) => placement.path)).toEqual([
        `Movies/Fight Club (1999) [tmdbid-550]/Fight Club (1999) - pt1${extension}`,
        `Movies/Fight Club (1999) [tmdbid-550]/Fight Club (1999) - pt2${extension}`,
      ])
      expect(plan.leftOut).toEqual([])
    }

    const formats = planArchive(
      [file('Fight.Club.1999.DVD9.mkv', 900), file('Fight.Club.1999.DVD5.mkv', 500)],
      fightClub,
    )
    expect(formats.placements.map((placement) => placement.path)).toEqual([
      'Movies/Fight Club (1999) [tmdbid-550]/Fight Club (1999).mkv',
    ])
    expect(formats.leftOut).toEqual([{ path: 'Fight.Club.1999.DVD5.mkv', reason: 'extra-video' }])
  })

  describe('[spec: downloads/tasks/archive/fake-film-refused]', () => {
    const minutes = (count: number) => count * 60_000
    const film = (runtimeMinutes: number | null) =>
      filmWork({ title: 'Dune', year: 2026, tmdbId: 9, titles: ['Dune'], runtimeMinutes })
    const video = (path: string, length?: number) => ({
      ...file(path),
      ...(length === undefined ? {} : { durationMs: minutes(length) }),
    })

    it('refuses a film file that runs less than half as long as the film', () => {
      expect(planArchive([video('Dune.2026.WEB-DL.mkv', 24.2)], film(151))).toEqual({
        placements: [],
        leftOut: [{ path: 'Dune.2026.WEB-DL.mkv', reason: 'far-shorter-than-film', fileMinutes: 24, filmMinutes: 151 }],
      })
    })

    it.each([
      ['a file half as long', [video('Dune.mkv', 75.5)], 151],
      ['parts that make up the film together', [video('Dune.CD1.mkv', 60), video('Dune.CD2.mkv', 60)], 151],
      ['a file whose length is not known', [video('Dune.mkv')], 151],
      ['parts of which one length is not known', [video('Dune.CD1.mkv', 10), video('Dune.CD2.mkv')], 151],
      ['a film whose length is not known', [video('Dune.mkv', 1)], null],
      ['a short film', [video('Dune.mkv', 1)], 39],
    ])('stores %s', (_name, files, runtime) => {
      expect(planArchive(files, film(runtime)).placements).toHaveLength(files.length)
    })
  })

  it('stores a film whose title names one part as the film when no other part is there', () => {
    const plan = planArchive(
      [file('Film.Part.1.2010.mkv', 900), file('Film.Part.1.Featurette.mkv', 100)],
      filmWork({ title: 'Film Part 1', year: 2010, tmdbId: 8, titles: ['Film Part 1'] }),
    )
    expect(plan.placements.map((placement) => placement.path)).toEqual([
      'Movies/Film Part 1 (2010) [tmdbid-8]/Film Part 1 (2010).mkv',
    ])
  })

  it('lays a season pack out by episode, in episode order', () => {
    const placements = place(
      [file('Show.S01/Show.S01E02.mkv', 100, 1), file('Show.S01/Show.S01E01.mkv', 200, 0)],
      episodesWork({ title: 'Show: Reborn', year: 2020, tmdbId: 1399, releaseTitle: 'Show.S01.1080p' }),
    )

    expect(placements.map((placement) => placement.path)).toEqual([
      'Series/Show Reborn (2020) [tmdbid-1399]/Season 01/Show Reborn (2020) - S01E01.mkv',
      'Series/Show Reborn (2020) [tmdbid-1399]/Season 01/Show Reborn (2020) - S01E02.mkv',
    ])
  })

  it('keeps an episode numbered only by its absolute number in the season its release names', () => {
    const plan = planArchive(
      [file('[Group] Show - 05 (1080p).mkv'), file('Show.S02/Finale.mkv')],
      episodesWork({ title: 'Show', year: null, tmdbId: 1, releaseTitle: 'Show S02 1080p' }),
    )

    expect(plan.placements.map((placement) => placement.path)).toEqual([
      'Series/Show [tmdbid-1]/Season 02/[Group] Show - 05 (1080p).mkv',
    ])
    expect(plan.leftOut).toEqual([{ path: 'Show.S02/Finale.mkv', reason: 'no-episode-number' }])
  })

  it('reads the season and episode from the folder path when the file name alone has none', () => {
    const plan = planArchive(
      [file('Show/Season 1/Episode 1.mkv', 300), file('Show/Season 1/Episode 2.mkv', 200), file('Show/Bonus.mkv', 50)],
      episodesWork({ title: 'Show', year: 2020, tmdbId: 1399, releaseTitle: 'Show' }),
    )
    expect(plan.placements.map((placement) => placement.path)).toEqual([
      'Series/Show (2020) [tmdbid-1399]/Season 01/Show (2020) - S01E01.mkv',
      'Series/Show (2020) [tmdbid-1399]/Season 01/Show (2020) - S01E02.mkv',
    ])
    expect(plan.leftOut).toEqual([{ path: 'Show/Bonus.mkv', reason: 'no-episode-number' }])
  })

  it('keeps the files of other downloads under their folder by their paths inside the release', () => {
    const placements = place(
      [file('Album/02 - Two.flac'), file('Album/01 - One.flac'), file('Album/cover.jpg')],
      folderWork('Downloads/Artist/Album'),
    )

    expect(placements.map((placement) => placement.path)).toEqual([
      'Downloads/Artist/Album/01 - One.flac',
      'Downloads/Artist/Album/02 - Two.flac',
    ])
  })

  it('keeps unverified generic files out of default and configured media shelves', () => {
    for (const folder of ['music/Artist', 'BOOKS/Audio/Author', 'Ebooks/Author']) {
      expect(place([file('stray.flac'), file('stray.epub')], folderWork(folder), { audiobook: 'Books/Audio' })).toEqual(
        [],
      )
    }
  })

  it('ignores a path that climbs out of the download', () => {
    expect(planArchive([file('../escape.mkv')], sintel)).toEqual({
      placements: [],
      leftOut: [{ path: '../escape.mkv', reason: 'unsafe-path' }],
    })
  })

  it('places films and series under custom storage directories, including shared folders', () => {
    const dirs = { movie: 'Video/Library', tv: 'Video/Library' }
    const movie = place([file('Sintel.2010.mkv', 500, 0)], sintel, dirs)
    const series = place(
      [file('Show.S01E01.mkv', 500, 0)],
      episodesWork({ title: 'Show', year: 2020, tmdbId: 1399, releaseTitle: 'Show.S01' }),
      dirs,
    )
    expect(movie[0].path).toBe('Video/Library/Sintel (2010) [tmdbid-45745]/Sintel (2010).mkv')
    expect(series[0].path).toBe('Video/Library/Show (2020) [tmdbid-1399]/Season 01/Show (2020) - S01E01.mkv')
  })

  it('refuses a film release whose film names another film of another year, and keeps one named by an alias', () => {
    const other = file('Big.Buck.Bunny.2008.1080p/Big.Buck.Bunny.2008.1080p.mkv', 900)
    expect(planArchive([other, file('readme.txt', 1)], sintel)).toEqual({
      placements: [],
      leftOut: [
        { path: 'readme.txt', reason: 'not-media' },
        { path: other.path, reason: 'names-another-work' },
      ],
    })
    expect(place([file('辛特尔.2008.mkv', 900)], sintel)).toHaveLength(1)
    expect(place([file('Sintel.10th.Anniversary.Edition.2020.1080p.mkv', 900)], sintel)).toHaveLength(1)
    expect(place([file('Release/Movie.2003.mkv', 900)], sintel)).toEqual([])
    expect(place([file('辛特尔.2003/Movie.2003.mkv', 900)], sintel)).toHaveLength(1)
    const released = filmWork({
      title: 'Sintel',
      year: 2010,
      tmdbId: 45745,
      titles: ['Sintel'],
      releaseTitle: 'Sintel 2003 1080p',
    })
    expect(place([file('Movie.2003.mkv', 900)], released)).toHaveLength(1)
    expect(place([file('Big.Buck.Bunny.2011.mkv', 900)], sintel)).toHaveLength(1)
  })
})

describe('one archive pipeline [spec: downloads/tasks/archive/archive-one-pipeline]', () => {
  const track = { title: 'Airbag', discNumber: 1, trackNumber: 1, durationMs: null, songKey: null }
  const works = {
    film: sintel,
    season: episodesWork({ title: 'Show', year: 2020, tmdbId: 1399, releaseTitle: 'Show S01' }),
    album: albumWork({
      title: 'OK Computer',
      artist: 'Radiohead',
      year: 1997,
      titles: ['OK Computer'],
      creators: ['Radiohead'],
      releaseTitle: 'Radiohead - OK Computer (1997) [FLAC]',
      tracks: [track, { ...track, title: 'Paranoid Android', trackNumber: 2 }],
      songKey: null,
    }),
    book: bookWork({
      format: 'ebook',
      author: 'Jane Austen',
      title: 'Pride and Prejudice',
      year: 1813,
      titles: ['Pride and Prejudice'],
      creators: ['Jane Austen'],
      releaseTitle: 'Jane Austen - Pride and Prejudice',
    }),
  }
  const downloads: Record<keyof typeof works, DownloadedFile[]> = {
    film: [
      file('Sintel.2010/Sintel.2010.mkv', 900),
      file('Sintel.2010/Behind.The.Scenes.mkv', 90),
      file('Sintel.2010/Show.S01E01.mkv', 300),
      file('Sintel.2010/Sintel.2010.nfo', 1),
    ],
    season: [
      file('Show.S01/Show.S01E01.mkv', 500),
      file('Show.S01/Show.S01E02.mkv', 500),
      file('Show.S01/Show.S01E02.REPACK.mkv', 400),
      file('Show.S01/Bloopers.mkv', 50),
    ],
    album: [
      file('Radiohead - OK Computer (1997) [FLAC]/01 - Airbag.flac'),
      file('Radiohead - OK Computer (1997) [FLAC]/02 - Paranoid Android.flac'),
      file('Radiohead - OK Computer (1997) [FLAC]/03 - Polyethylene.flac'),
      file('Radiohead - OK Computer (1997) [FLAC]/cover.jpg'),
    ],
    book: [file('Jane Austen - Pride and Prejudice.epub'), file('Jane Austen - Emma.epub')],
  }

  it.each(
    Object.keys(works) as Array<keyof typeof works>,
  )('places or leaves out every file of a %s, each with its reason', (kind) => {
    const plan = planArchive(downloads[kind], works[kind])

    expect(plan.placements.length).toBeGreaterThan(0)
    expect(plan.leftOut.length).toBeGreaterThan(0)
    expect(
      [...plan.placements.map((placed) => placed.sourcePath), ...plan.leftOut.map(({ path }) => path)].sort(),
    ).toEqual(downloads[kind].map(({ path }) => path).sort())
  })

  it('says why each file was left out', () => {
    expect(planArchive(downloads.film, works.film).leftOut).toEqual([
      { path: 'Sintel.2010/Sintel.2010.nfo', reason: 'not-media' },
      { path: 'Sintel.2010/Show.S01E01.mkv', reason: 'episode-in-film' },
      { path: 'Sintel.2010/Behind.The.Scenes.mkv', reason: 'extra-video' },
    ])
    expect(planArchive(downloads.season, works.season).leftOut).toEqual([
      { path: 'Show.S01/Show.S01E02.REPACK.mkv', reason: 'duplicate-position' },
      { path: 'Show.S01/Bloopers.mkv', reason: 'no-episode-number' },
    ])
    expect(planArchive(downloads.album, works.album).leftOut).toEqual([
      { path: 'Radiohead - OK Computer (1997) [FLAC]/cover.jpg', reason: 'not-media' },
      { path: 'Radiohead - OK Computer (1997) [FLAC]/03 - Polyethylene.flac', reason: 'no-track-match' },
    ])
    expect(planArchive(downloads.book, works.book).leftOut).toEqual([
      { path: 'Jane Austen - Emma.epub', reason: 'not-this-book' },
    ])
  })

  it('refuses a download with no file placed, naming each file and why', () => {
    const plan = planArchive([file('Extras.mkv'), file('notes.txt')], works.season)
    expect(plan).toEqual({
      placements: [],
      leftOut: [
        { path: 'notes.txt', reason: 'not-media' },
        { path: 'Extras.mkv', reason: 'no-episode-number' },
      ],
    })
    expect(
      planArchive(
        [file('Radiohead - OK Computer/01 - Airbag.flac'), file('Radiohead - OK Computer/01 - Airbag.mp3')],
        works.album,
      ),
    ).toEqual({
      placements: [],
      leftOut: [
        { path: 'Radiohead - OK Computer/01 - Airbag.flac', reason: 'duplicate-position' },
        { path: 'Radiohead - OK Computer/01 - Airbag.mp3', reason: 'duplicate-position' },
      ],
    })
  })
})

describe('an album filed by its tags [spec: music/get/filing/album-filed-by-tags]', () => {
  const tracks = [
    { title: 'Come Together', discNumber: 1, trackNumber: 1, durationMs: 259_000, songKey: 'rec-1' },
    { title: 'Something', discNumber: 1, trackNumber: 2, durationMs: 182_000, songKey: 'rec-2' },
    { title: "Maxwell's Silver Hammer", discNumber: 1, trackNumber: 3, durationMs: 207_000, songKey: 'rec-3' },
    { title: 'Oh! Darling', discNumber: 1, trackNumber: 4, durationMs: 206_000, songKey: 'rec-4' },
    { title: 'Octopus’s Garden', discNumber: 1, trackNumber: 5, durationMs: 170_000, songKey: 'rec-5' },
  ]
  const abbeyRoad = {
    title: 'Abbey Road',
    artist: 'The Beatles',
    year: 1969,
    titles: ['Abbey Road'],
    creators: ['The Beatles'],
    releaseTitle: 'Release 1969 [FLAC]',
    tracks,
    songKey: null,
  }
  const tagged = (path: string, title: string, trackNumber: number, durationMs?: number, album = 'Abbey Road') => ({
    ...file(path),
    tags: { album, albumArtist: 'The Beatles', artist: 'The Beatles', title, discNumber: 1, trackNumber },
    durationMs,
  })
  const files: DownloadedFile[] = [
    tagged('Release 1969 [FLAC]/a/track_a.flac', 'Come Together', 1, 259_400),
    tagged("Release 1969 [FLAC]/a/03 - Maxwell's Silver Hammer.flac", 'Something', 2, 181_000),
    tagged('Release 1969 [FLAC]/a/b.flac', "Maxwell's Silver Hammer", 3, 30_000),
    tagged('Release 1969 [FLAC]/a/live.flac', 'Come Together', 1, undefined, 'Abbey Road (Live)'),
    tagged('Release 1969 [FLAC]/a/other.flac', 'Get Back', 1, undefined, 'Let It Be'),
    file('Release 1969 [FLAC]/a/04 - Oh! Darling.flac'),
    file('The Beatles - Abbey Road (1969)/05 - Octopus’s Garden.flac'),
    file('Release 1969 [FLAC]/a/cover.jpg'),
  ]

  it('places each file on the track its tags name, whatever its folders and names say', () => {
    const plan = planArchive(files, albumWork(abbeyRoad))
    expect(plan.placements.map((p) => [p.sourcePath, p.path])).toEqual([
      ['Release 1969 [FLAC]/a/track_a.flac', 'Music/The Beatles/Abbey Road (1969)/01 - Come Together.flac'],
      [
        "Release 1969 [FLAC]/a/03 - Maxwell's Silver Hammer.flac",
        'Music/The Beatles/Abbey Road (1969)/02 - Something.flac',
      ],
      [
        'The Beatles - Abbey Road (1969)/05 - Octopus’s Garden.flac',
        'Music/The Beatles/Abbey Road (1969)/05 - Octopus’s Garden.flac',
      ],
    ])
    expect(plan.leftOut).toEqual(
      expect.arrayContaining([
        { path: 'Release 1969 [FLAC]/a/b.flac', reason: 'duration-mismatch' },
        { path: 'Release 1969 [FLAC]/a/live.flac', reason: 'performance-mismatch' },
        { path: 'Release 1969 [FLAC]/a/other.flac', reason: 'tags-not-album' },
        { path: 'Release 1969 [FLAC]/a/04 - Oh! Darling.flac', reason: 'folder-not-album' },
        { path: 'Release 1969 [FLAC]/a/cover.jpg', reason: 'not-media' },
      ]),
    )
    expect(plan.leftOut).toHaveLength(5)
  })

  it('keeps a file within ten seconds or five percent of its track, and leaves out one beyond both', () => {
    const at = (durationMs: number) =>
      planArchive([tagged('x/1.flac', 'Come Together', 1, durationMs)], albumWork(abbeyRoad)).leftOut
    expect(at(259_000 + 12_950)).toEqual([])
    expect(at(259_000 - 12_950)).toEqual([])
    expect(at(259_000 + 13_000)).toEqual([{ path: 'x/1.flac', reason: 'duration-mismatch' }])
    const short = { ...abbeyRoad, tracks: [{ ...tracks[0]!, durationMs: 60_000 }] }
    expect(planArchive([tagged('x/1.flac', 'Come Together', 1, 70_000)], albumWork(short)).leftOut).toEqual([])
    expect(planArchive([tagged('x/1.flac', 'Come Together', 1, 70_001)], albumWork(short)).leftOut).toEqual([
      { path: 'x/1.flac', reason: 'duration-mismatch' },
    ])
    expect(
      planArchive([file('The Beatles - Abbey Road/01 - Come Together.flac')], albumWork(abbeyRoad)).placements,
    ).toHaveLength(1)
  })

  it('checks the duration of an MP3 as it does a FLAC', () => {
    const mp3At = (durationMs: number) =>
      planArchive([tagged('x/1.mp3', 'Come Together', 1, durationMs)], albumWork(abbeyRoad))
    expect(mp3At(259_000 + 12_950).placements.map((p) => p.path)).toEqual([
      'Music/The Beatles/Abbey Road (1969)/01 - Come Together.mp3',
    ])
    expect(mp3At(259_000 - 60_000).leftOut).toEqual([{ path: 'x/1.mp3', reason: 'duration-mismatch' }])
  })

  it('takes the artist from the track artist when the album artist is missing, and a tag position on the right disc', () => {
    const twoDiscs = {
      ...abbeyRoad,
      tracks: [...tracks, { ...tracks[0]!, title: 'Come Together', discNumber: 2, songKey: 'rec-6' }],
    }
    const plan = planArchive(
      [
        {
          ...file('x/1.flac'),
          tags: {
            album: 'Abbey Road (Super Deluxe)',
            artist: 'The Beatles',
            title: 'Come Together',
            discNumber: 2,
            trackNumber: 1,
          },
        },
      ],
      albumWork(twoDiscs),
    )
    expect(plan.placements.map((p) => p.path)).toEqual([
      'Music/The Beatles/Abbey Road (1969)/CD 2/01 - Come Together.flac',
    ])
  })

  it('falls back to the names when the tags are missing, partial or placeholders', () => {
    const named = 'The Beatles - Abbey Road (1969)/02 - Something.flac'
    const withTags = (tags: DownloadedFile['tags']) => ({ ...file(named), tags })
    const cases: DownloadedFile['tags'][] = [
      { album: 'Abbey Road', title: 'Something', trackNumber: 2 },
      { album: 'Abbey Road', albumArtist: 'Various Artists', artist: 'George Harrison', title: 'Something' },
      { album: 'Abbey Road', artist: 'George Harrison', title: 'Something', trackNumber: 2 },
      { album: 'Unknown Album', albumArtist: 'Unknown Artist', artist: 'Unknown Artist', title: 'Something' },
      { album: 'Abbey Road', albumArtist: 'The Beatles', title: 'Track 01' },
      { album: 'Abbey Road', albumArtist: 'The Beetles', artist: 'The Beetles', title: 'Something' },
    ]
    for (const tags of cases) {
      const plan = planArchive([withTags(tags)], albumWork(abbeyRoad))
      expect(plan.leftOut, JSON.stringify(tags)).toEqual([])
      expect(plan.placements.map((p) => p.path)).toEqual(['Music/The Beatles/Abbey Road (1969)/02 - Something.flac'])
    }
    expect(planArchive([{ ...file('Release/a/x.flac'), tags: cases[3] }], albumWork(abbeyRoad)).leftOut).toEqual([
      { path: 'Release/a/x.flac', reason: 'tags-not-album' },
    ])
    expect(
      planArchive([{ ...file('Release/a/02 - Something.flac'), tags: cases[3] }], albumWork(abbeyRoad)).leftOut,
    ).toEqual([{ path: 'Release/a/02 - Something.flac', reason: 'folder-not-album' }])
  })

  it('files a compilation by its album tag and track artists when the catalog names no single artist', () => {
    const compilation = {
      ...abbeyRoad,
      title: 'Now 100',
      artist: 'Various Artists',
      titles: ['Now 100'],
      creators: ['Various Artists'],
      tracks: [{ title: 'Flowers', discNumber: 1, trackNumber: 1, durationMs: 200_000, songKey: 'rec-1' }],
    }
    const plan = planArchive(
      [{ ...file('x/a.flac'), tags: { album: 'Now 100', artist: 'Miley Cyrus', title: 'Flowers', trackNumber: 1 } }],
      albumWork(compilation),
    )
    expect(plan.placements.map((p) => p.path)).toEqual(['Music/Various Artists/Now 100 (1969)/01 - Flowers.flac'])
  })

  it('files a single song from a tagged album release by its tags', () => {
    const plan = planArchive(
      files,
      albumWork({ ...abbeyRoad, songKey: 'rec-2', sourceSong: { title: 'Something', artists: ['The Beatles'] } }),
    )
    expect(plan.placements.map((p) => p.sourcePath)).toEqual([
      "Release 1969 [FLAC]/a/03 - Maxwell's Silver Hammer.flac",
    ])
  })
})

describe('an album track named with credits or a version suffix [spec: music/get/filing/album-filed-with-title-credits]', () => {
  const track = (title: string, trackNumber: number, durationMs: number) => ({
    title,
    discNumber: 1,
    trackNumber,
    durationMs,
    songKey: null,
  })
  const watchTheThrone = albumWork({
    title: 'Watch the Throne',
    artist: 'JAY-Z & Kanye West',
    year: 2011,
    titles: ['Watch the Throne'],
    creators: ['JAY-Z', 'Kanye West'],
    releaseTitle: 'JAY-Z & Kanye West - Watch the Throne (2011) [FLAC]',
    tracks: [track('No Church in the Wild', 1, 272_000), track('Lift Off', 2, 266_000)],
    songKey: null,
  })
  const okComputer = albumWork({
    title: 'OK Computer',
    artist: 'Radiohead',
    year: 1997,
    titles: ['OK Computer'],
    creators: ['Radiohead'],
    releaseTitle: 'Radiohead - OK Computer OKNOTOK 1997 2017 [FLAC]',
    tracks: [track('Airbag', 1, 284_000), track('Paranoid Android', 2, 383_000)],
    songKey: null,
  })
  const tagged = (path: string, album: string, albumArtist: string, title: string, trackNumber: number) => ({
    ...file(path),
    tags: { album, albumArtist, artist: albumArtist, title, discNumber: 1, trackNumber },
  })

  it('files a track whose file name carries a feat. credit or a dash remaster suffix', () => {
    const throne = planArchive(
      [
        file(
          'JAY-Z & Kanye West - Watch the Throne (2011) [FLAC]/01 - No Church In The Wild (feat. Frank Ocean & The-Dream).flac',
        ),
      ],
      watchTheThrone,
    )
    expect(throne.leftOut).toEqual([])
    expect(throne.placements.map((p) => p.path)).toEqual([
      'Music/JAY-Z & Kanye West/Watch the Throne (2011)/01 - No Church in the Wild.flac',
    ])
    const airbag = planArchive(
      [file('Radiohead - OK Computer (1997) [FLAC]/01 - Airbag - 2017 Remaster.flac')],
      okComputer,
    )
    expect(airbag.leftOut).toEqual([])
    expect(airbag.placements.map((p) => p.path)).toEqual(['Music/Radiohead/OK Computer (1997)/01 - Airbag.flac'])
  })

  it('files a track whose title tag carries a feat. credit or a dash remaster suffix', () => {
    const throne = planArchive(
      [
        tagged(
          'x/a.flac',
          'Watch the Throne',
          'JAY-Z & Kanye West',
          'No Church In The Wild (feat. Frank Ocean & The-Dream)',
          1,
        ),
      ],
      watchTheThrone,
    )
    expect(throne.leftOut).toEqual([])
    expect(throne.placements.map((p) => p.path)).toEqual([
      'Music/JAY-Z & Kanye West/Watch the Throne (2011)/01 - No Church in the Wild.flac',
    ])
    const airbag = planArchive(
      [tagged('x/a.flac', 'OK Computer OKNOTOK 1997 2017', 'Radiohead', 'Airbag - 2017 Remaster', 1)],
      okComputer,
    )
    expect(airbag.leftOut).toEqual([])
    expect(airbag.placements.map((p) => p.path)).toEqual(['Music/Radiohead/OK Computer (1997)/01 - Airbag.flac'])
  })

  it('still leaves out a live take or a remix of the track', () => {
    const plan = planArchive(
      [
        file('Radiohead - OK Computer (1997) [FLAC]/01 - Airbag (Live).flac'),
        file('Radiohead - OK Computer (1997) [FLAC]/02 - Paranoid Android - Remix.flac'),
      ],
      okComputer,
    )
    expect(plan).toEqual({
      placements: [],
      leftOut: [
        { path: 'Radiohead - OK Computer (1997) [FLAC]/01 - Airbag (Live).flac', reason: 'no-track-match' },
        { path: 'Radiohead - OK Computer (1997) [FLAC]/02 - Paranoid Android - Remix.flac', reason: 'no-track-match' },
      ],
    })
  })
})

describe('one track claimed by two files [spec: music/get/filing/album-track-claimed-twice]', () => {
  const catalog: Array<[string, number]> = [
    ['No Church in the Wild', 272_000],
    ['Lift Off', 266_000],
    ['Niggas in Paris', 219_000],
    ['Otis', 178_000],
    ['Gotta Have It', 140_000],
    ['New Day', 272_000],
    ['That’s My Bitch', 202_000],
    ['Welcome to the Jungle', 174_000],
    ['Who Gon Stop Me', 256_000],
    ['Murder to Excellence', 300_000],
    ['Made in America', 292_000],
    ['Why I Love You', 201_000],
  ]
  const album = (durations: boolean) =>
    albumWork({
      title: 'Watch the Throne',
      artist: 'Jay‐Z & Kanye West',
      year: 2011,
      titles: ['Watch the Throne'],
      creators: ['Jay‐Z', 'Kanye West'],
      releaseTitle: 'Jay-Z and Kanye West - Watch The Throne [Deluxe] [2011 - MP3 - 3 ...',
      tracks: catalog.map(([title, durationMs], i) => ({
        title,
        discNumber: 1,
        trackNumber: i + 1,
        durationMs: durations ? durationMs : null,
        songKey: null,
      })),
      songKey: null,
    })
  const folder = 'Jay-Z and Kanye West - Watch The Throne [Deluxe] [2011 - MP3 - 320 kbps] [vigoni]'
  const releaseTags: Array<[string, string, number, number]> = [
    ['01 No Church in the Wild (featuring Frank Ocean).mp3', 'No Church in the Wild (featuring Frank Ocean)', 1, 273],
    ['02 Lift Off (featuring Beyonce).mp3', 'Lift Off (featuring Beyonce)', 2, 266],
    ['03 Niggas in Paris.mp3', 'Niggas in Paris', 3, 219],
    ['04 Otis (featuring Otis Redding).mp3', 'Otis (featuring Otis Redding)', 4, 178],
    ['05 Gotta Have It.mp3', 'Gotta Have It', 5, 141],
    ['06 New Day.mp3', 'New Day', 6, 273],
    ['07 That’s My Bitch.mp3', 'Thats My Bitch', 7, 203],
    ['08 Welcome to the Jungle.mp3', 'Welcome to the Jungle', 8, 174],
    ['09 Who Gon Stop Me.mp3', 'Who Gon Stop Me', 9, 257],
    ['10 Murder to Excellence.mp3', 'Welcome To The Jungle', 10, 301],
    ['11 Made in America (featuring Frank Ocean).mp3', 'Made in America (featuring Frank Ocean)', 11, 292],
    ['12 Why I Love You (featuring Mr Hudson).mp3', 'Why I Love You (featuring Mr Hudson)', 12, 201],
    ['13 Illest Motherfucker Alive.mp3', 'Illest Motherfucker Alive', 13, 503],
    ['14 H•A•M.mp3', 'HAM', 14, 276],
    ['15 Primetime.mp3', 'Primetime', 15, 199],
    ['16 The Joy (featuring Curtis Mayfield).mp3', 'The Joy (featuring Curtis Mayfield)', 16, 318],
  ]
  const downloaded = (durations: boolean): DownloadedFile[] =>
    releaseTags.map(([name, title, trackNumber, seconds]) => ({
      ...file(`${folder}/${name}`),
      tags: {
        album: 'Watch The Throne',
        albumArtist: 'Jay-Z & Kanye West',
        artist: 'Jay-Z and Kanye West',
        title,
        discNumber: 1,
        trackNumber,
      },
      ...(durations ? { durationMs: seconds * 1000 } : {}),
    }))
  const filed = (plan: ReturnType<typeof planArchive>) =>
    plan.placements.map((p) => p.sourcePath.slice(folder.length + 1))
  const leftOut = (plan: ReturnType<typeof planArchive>) =>
    plan.leftOut.map(({ path, reason }) => [path.slice(folder.length + 1), reason])
  const bonus = [
    ['13 Illest Motherfucker Alive.mp3', 'no-track-match'],
    ['14 H•A•M.mp3', 'no-track-match'],
    ['15 Primetime.mp3', 'no-track-match'],
    ['16 The Joy (featuring Curtis Mayfield).mp3', 'no-track-match'],
  ]
  const correct = releaseTags
    .slice(0, 12)
    .map(([name]) => name)
    .filter((name) => !name.startsWith('10 '))

  it('leaves out a file whose duration is far from the track its title tag names, and files the rest', () => {
    const plan = planArchive(downloaded(true), album(true))
    expect(filed(plan)).toEqual(correct)
    expect(leftOut(plan)).toEqual(
      expect.arrayContaining([['10 Murder to Excellence.mp3', 'duration-mismatch'], ...bonus]),
    )
    expect(plan.leftOut).toHaveLength(5)
  })

  it('without durations, leaves out the file whose own track number names another track, and files the rest', () => {
    const plan = planArchive(downloaded(false), album(false))
    expect(filed(plan)).toEqual(correct)
    expect(leftOut(plan)).toEqual(
      expect.arrayContaining([['10 Murder to Excellence.mp3', 'duplicate-position'], ...bonus]),
    )
    expect(plan.leftOut).toHaveLength(5)
  })

  it('leaves out both files that cannot be told apart, and still files every other track', () => {
    const twins = downloaded(false).map((f) =>
      f.path.endsWith('/10 Murder to Excellence.mp3') ? { ...f, tags: { ...f.tags, trackNumber: 8 } } : f,
    )
    const plan = planArchive(twins, album(false))
    expect(filed(plan)).toEqual(correct.filter((name) => !name.startsWith('08 ')))
    expect(leftOut(plan)).toEqual(
      expect.arrayContaining([
        ['08 Welcome to the Jungle.mp3', 'duplicate-position'],
        ['10 Murder to Excellence.mp3', 'duplicate-position'],
        ...bonus,
      ]),
    )
    expect(plan.leftOut).toHaveLength(6)
  })

  it('leaves out both copies of one track when they carry no tags, and files the other track', () => {
    const plan = planArchive(
      [
        file(`${folder}/08 Welcome to the Jungle.mp3`),
        file(`${folder}/08 Welcome to the Jungle.flac`),
        file(`${folder}/09 Who Gon Stop Me.mp3`),
      ],
      album(false),
    )
    expect(filed(plan)).toEqual(['09 Who Gon Stop Me.mp3'])
    expect(leftOut(plan)).toEqual([
      ['08 Welcome to the Jungle.mp3', 'duplicate-position'],
      ['08 Welcome to the Jungle.flac', 'duplicate-position'],
    ])
  })
})

describe('release group names [spec: downloads/tasks/archive/release-group-name-filed]', () => {
  const newHope = filmWork({
    title: 'Star Wars',
    year: 1977,
    tmdbId: 11,
    titles: ['Star Wars', 'Star Wars Episode IV A New Hope'],
  })

  it.each([
    'RARBG',
    'ETRG',
  ])('files a film whose video file ends with -%s, and still leaves samples and trailers out', (group) => {
    const root = `Star.Wars.Episode.IV.A.New.Hope.1977.REMASTERED.1080p.BluRay.x265-${group}`
    const plan = planArchive(
      [
        file(`${root}/${root}.mp4`, 900, 0),
        file(`${root}/${root}.sample.mp4`, 10, 1),
        file(`${root}/Star.Wars.1977.Trailer.mp4`, 10, 2),
        file(`${root}/${group}.txt`, 1, 3),
      ],
      newHope,
    )

    expect(plan.placements.map((placement) => [placement.sourcePath, placement.path])).toEqual([
      [`${root}/${root}.mp4`, 'Movies/Star Wars (1977) [tmdbid-11]/Star Wars (1977).mp4'],
    ])
    expect(plan.leftOut).toEqual(
      expect.arrayContaining([
        { path: `${root}/${root}.sample.mp4`, reason: 'junk' },
        { path: `${root}/Star.Wars.1977.Trailer.mp4`, reason: 'junk' },
        { path: `${root}/${group}.txt`, reason: 'not-media' },
      ]),
    )
  })
})
