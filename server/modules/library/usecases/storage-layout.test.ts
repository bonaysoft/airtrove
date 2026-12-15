import { resolveStorageDirectories } from '@shared/download-metadata'
import { normalizeMatchName } from '@tftt/airfin-core'
import { describe, expect, it } from 'vitest'
import {
  type AlbumTrackWork,
  albumTrackPath,
  audiobookChapterGroup,
  audiobookChapterPath,
  audiobookPath,
  type BookWork,
  ebookPath,
  episodePath,
  filmPath,
  readAlbumPath,
  readAlbumTrackPosition,
  readBookPath,
  readsBackAsAlbumTrack,
  readsBackAsBook,
  readVideoPath,
  type TitledWork,
} from './storage-layout'

const defaults = resolveStorageDirectories(null)
const custom = resolveStorageDirectories({
  movie: '电影',
  tv: 'Shows/TV',
  music: 'Audio/Music',
  ebook: '图书',
  audiobook: 'Audio/Books',
})
const shelves = [
  ['default directories', defaults],
  ['custom directories', custom],
] as const

const name = (value: string | null | undefined) => normalizeMatchName(value ?? '')

const films: TitledWork[] = [
  { title: 'Sintel', year: 2010, tmdbId: 45745 },
  { title: '千と千尋の神隠し', year: 2001, tmdbId: 129 },
  { title: '기생충', year: 2019, tmdbId: 496243 },
  { title: '让子弹飞', year: 2010, tmdbId: 51533 },
  { title: 'Mission: Impossible <Dead/Reckoning>?', year: 2023, tmdbId: 575264 },
  { title: 'What "Is" a|b\\c*', year: 2021, tmdbId: 7 },
  { title: 'Untitled Project', year: null, tmdbId: 8 },
]

const episodes: [TitledWork, number, number][] = [
  [{ title: 'Show: Reborn', year: 2020, tmdbId: 1399 }, 1, 2],
  [{ title: '進撃の巨人', year: 2013, tmdbId: 1429 }, 4, 28],
  [{ title: '甄嬛传', year: 2011, tmdbId: 45247 }, 1, 76],
  [{ title: '오징어 게임', year: 2021, tmdbId: 93405 }, 2, 7],
  [{ title: 'Who? What* When|', year: 2015, tmdbId: 9 }, 3, 1],
  [{ title: 'Yearless Show', year: null, tmdbId: 10 }, 0, 12],
]

const tracks: AlbumTrackWork[] = [
  { artist: 'Radiohead', album: 'OK Computer', year: 1997, discNumber: null, trackNumber: 1, title: 'Airbag' },
  { artist: '周杰伦', album: '范特西', year: 2001, discNumber: null, trackNumber: 3, title: '双截棍' },
  {
    artist: '宇多田ヒカル',
    album: 'First Love',
    year: 1999,
    discNumber: null,
    trackNumber: 4,
    title: 'Movin’ on without you',
  },
  { artist: '아이유', album: 'Palette', year: 2017, discNumber: null, trackNumber: 2, title: '팔레트' },
  { artist: 'AC/DC', album: 'Back in Black', year: 1980, discNumber: null, trackNumber: 6, title: 'Back in Black' },
  {
    artist: 'The Who',
    album: 'Who’s Next?',
    year: 1971,
    discNumber: null,
    trackNumber: 9,
    title: 'Won’t Get Fooled Again',
  },
  { artist: 'Pink Floyd', album: 'The Wall', year: 1979, discNumber: 2, trackNumber: 1, title: 'Hey You' },
  { artist: 'Pink Floyd', album: 'The Wall', year: 1979, discNumber: 1, trackNumber: 13, title: 'Goodbye Cruel World' },
  { artist: 'Burial', album: 'Untrue', year: null, discNumber: null, trackNumber: 11, title: 'Raver' },
]

const books: BookWork[] = [
  { author: 'Ursula K. Le Guin', title: 'A Wizard of Earthsea', year: 1968 },
  { author: '刘慈欣', title: '三体', year: 2008 },
  { author: '村上春樹', title: 'ノルウェイの森', year: 1987 },
  { author: '한강', title: '채식주의자', year: 2007 },
  { author: 'Douglas Hofstadter', title: 'Gödel, Escher, Bach: An Eternal Golden Braid', year: 1979 },
  { author: 'Neil Gaiman', title: 'What "Is" Real?', year: 2020 },
  { author: 'Anonymous', title: 'Beowulf', year: null },
]

describe.each(shelves)('storage layout with %s', (_, directories) => {
  it.each(films)('reads a film back from where it is written: $title', (film) => {
    const path = filmPath(film, 'mkv', directories)
    const read = readVideoPath(path, '', directories, 'movies')

    expect([name(read.title), read.year, read.seasonNumber]).toEqual([name(film.title), film.year, null])
  })

  it.each(episodes)('reads an episode back from where it is written: %o S%iE%i', (series, season, episode) => {
    const path = episodePath(series, { seasonNumber: season, episodeNumber: episode }, 'mkv', directories)

    for (const hint of ['tvshows', 'movies'] as const) {
      const read = readVideoPath(path, '', directories, hint)
      expect([name(read.title), read.year, read.seasonNumber, read.episodeNumber]).toEqual([
        name(series.title),
        series.year,
        season,
        episode,
      ])
    }
  })

  it.each(tracks)('reads an album track back from where it is written: $artist – $album $trackNumber', (track) => {
    const path = albumTrackPath(track, 'flac', directories)
    const album = readAlbumPath(path, '', directories)
    const position = readAlbumTrackPosition(path)

    expect([name(album.title), name(album.creator), album.year]).toEqual([
      name(track.album),
      name(track.artist),
      track.year,
    ])
    expect([position?.discNumber, position?.trackNumber, name(position?.title)]).toEqual([
      track.discNumber ?? 1,
      track.trackNumber,
      name(track.title),
    ])
    expect(readsBackAsAlbumTrack(path, track, directories)).toBe(true)
  })

  it.each(books)('reads an ebook back from where it is written: $title', (book) => {
    const path = ebookPath(book, 'epub', directories)
    const read = readBookPath(path, '', directories)

    expect([name(read.title), name(read.creator), read.year]).toEqual([name(book.title), name(book.author), book.year])
    expect(readsBackAsBook(path, book, false, directories)).toBe(true)
  })

  it.each(books)('reads an audiobook back from where it is written: $title', (book) => {
    const path = audiobookPath(book, 'm4b', directories)
    const read = readBookPath(path, '', directories)

    expect(audiobookChapterGroup(path, '', directories)).toBeNull()
    expect([name(read.title), name(read.creator), read.year]).toEqual([name(book.title), name(book.author), book.year])
    expect(readsBackAsBook(path, book, false, directories)).toBe(true)
  })

  it.each(
    books.flatMap((book) => [1, 12].map((chapter) => [book, chapter] as const)),
  )('reads an audiobook chapter back from where it is written: %o chapter %i', (book, chapter) => {
    const path = audiobookChapterPath(book, chapter, 'mp3', directories)
    const read = readBookPath(path, '', directories)

    expect(audiobookChapterGroup(path, '', directories)).not.toBeNull()
    expect([name(read.title), name(read.creator), read.year]).toEqual([name(book.title), name(book.author), book.year])
    expect(readsBackAsBook(path, book, true, directories)).toBe(true)
  })
})

describe('storage layout paths', () => {
  it('keeps every name within one path segment', () => {
    expect(filmPath(films[4]!, 'mkv', defaults)).toBe(
      'Movies/Mission Impossible Dead Reckoning (2023) [tmdbid-575264]/Mission Impossible Dead Reckoning (2023).mkv',
    )
    expect(albumTrackPath(tracks[4]!, 'flac', defaults)).toBe(
      'Music/AC DC/Back in Black (1980)/06 - Back in Black.flac',
    )
    expect(ebookPath(books[5]!, 'epub', custom)).toBe('图书/Neil Gaiman/What Is Real - Neil Gaiman (2020).epub')
  })

  it('puts a disc folder only on a track that names its disc', () => {
    expect(albumTrackPath(tracks[6]!, 'flac', defaults)).toBe('Music/Pink Floyd/The Wall (1979)/CD 2/01 - Hey You.flac')
    expect(albumTrackPath(tracks[8]!, 'flac', defaults)).toBe('Music/Burial/Untrue/11 - Raver.flac')
  })

  it('writes an audiobook chapter inside the book folder', () => {
    expect(audiobookChapterPath(books[1]!, 3, 'mp3', custom)).toBe('Audio/Books/刘慈欣/三体 (2008)/Chapter 03.mp3')
  })
})
