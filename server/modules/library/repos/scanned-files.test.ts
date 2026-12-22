import { describe, expect, it } from 'vitest'
import { scannedFiles } from './scanned-files'

describe('scannedFiles with custom storage directories', () => {
  it('classifies audio files under a custom audiobook folder as books and music folder as music', () => {
    const directories = { music: 'Tunes', audiobook: 'Spoken/Audio' }
    expect(scannedFiles.classify('vault/Spoken/Audio/Author/Book (2020)/01.mp3', 'vault', directories)).toBe('books')
    expect(scannedFiles.classify('vault/Tunes/Artist/Album (2021)/01.mp3', 'vault', directories)).toBe('music')
  })

  it('strips custom multi-segment video and book directories when reading guesses', () => {
    const directories = {
      movie: 'Video/Cinema',
      tv: 'Video/Cinema',
      ebook: 'Library/Reading',
      audiobook: 'Library/Listening',
      music: 'Audio/Tracks',
    }
    expect(
      scannedFiles.read('movies', 'root/Video/Cinema/Sintel (2010)/Sintel (2010).mkv', 'root', directories),
    ).toMatchObject({
      title: 'Sintel',
      year: 2010,
    })
    expect(
      scannedFiles.read('books', 'root/Library/Listening/Frank Herbert/Dune (1965)/01.mp3', 'root', directories),
    ).toMatchObject({
      title: 'Dune',
      creator: 'Frank Herbert',
      year: 1965,
    })
    expect(
      scannedFiles.read('music', 'root/Audio/Tracks/Daft Punk/Discovery (2001)/01.flac', 'root', directories),
    ).toMatchObject({
      title: 'Discovery',
      creator: 'Daft Punk',
      year: 2001,
    })
  })
})

describe('scannedFiles with anime numbered from the start of the series', () => {
  const read = (path: string, kind: 'movies' | 'tvshows' = 'tvshows') => ({
    kind: scannedFiles.classify(path),
    guess: scannedFiles.read(kind, path, ''),
  })

  it('reads an absolute episode number from a grouped file name', () => {
    const path = '[SubsPlease] One Piece - 1100 (1080p) [A1B2C3D4].mkv'
    const { kind, guess } = read(path)
    expect(kind).toBe('tvshows')
    expect(guess).toMatchObject({ title: 'One Piece', year: null, seasonNumber: null, episodeNumber: 1100 })
  })

  it('reads an absolute episode number with the year from the file name or its folder', () => {
    for (const path of ['TV/One Piece (1999)/One Piece - 1100.mkv', 'One Piece (1999) - 1100.mkv']) {
      const { kind, guess } = read(path)
      expect(kind).toBe('tvshows')
      expect(guess).toMatchObject({ title: 'One Piece', year: 1999, seasonNumber: null, episodeNumber: 1100 })
    }
  })

  it('reads an absolute episode number from an episode-only file name, using its folder for the title', () => {
    const tmdb = read('One Piece [tmdbid-37854]/EP1100.mkv')
    expect(tmdb.kind).toBe('tvshows')
    expect(tmdb.guess).toMatchObject({ title: 'One Piece', year: null, seasonNumber: null, episodeNumber: 1100 })

    const underscored = read('Bocchi_the_Rock_EP12_1080p.mkv')
    expect(underscored.kind).toBe('tvshows')
    expect(underscored.guess).toMatchObject({
      title: 'Bocchi the Rock',
      year: null,
      seasonNumber: null,
      episodeNumber: 12,
    })

    const chinese = read('葬送的芙莉莲 第28话.mkv')
    expect(chinese.kind).toBe('tvshows')
    expect(chinese.guess).toMatchObject({
      title: '葬送的芙莉莲',
      year: null,
      seasonNumber: null,
      episodeNumber: 28,
    })
  })

  it('does not read a resolution as a season and episode in an absolute-numbered file name', () => {
    const path = '[Group] One Piece - 1100 (1920x1080 x264).mkv'
    const { kind, guess } = read(path)
    expect(kind).toBe('tvshows')
    expect(guess).toMatchObject({ title: 'One Piece', year: null, seasonNumber: null, episodeNumber: 1100 })
  })

  it('keeps season and episode file names reading as before', () => {
    expect(read('One Piece - S22E03.mkv')).toMatchObject({
      kind: 'tvshows',
      guess: { title: 'One Piece', seasonNumber: 22, episodeNumber: 3 },
    })
    expect(read('One Piece/Season 22/[Group] One Piece - S22E03 - 1090 [1080p].mkv')).toMatchObject({
      kind: 'tvshows',
      guess: { title: 'One Piece', seasonNumber: 22, episodeNumber: 3 },
    })
    expect(read('Severance/Season 1/E04.mkv')).toMatchObject({
      kind: 'tvshows',
      guess: { title: 'Severance', seasonNumber: 1, episodeNumber: 4 },
    })
  })

  it('keeps films whose title ends in a number reading as films', () => {
    const apollo = read('Apollo - 13 (1995).mkv', 'movies')
    expect(apollo.kind).toBe('movies')
    expect(apollo.guess).toMatchObject({ title: 'Apollo - 13', year: 1995, seasonNumber: null, episodeNumber: null })

    const blade = read('Blade Runner - 2049 (2017).mkv', 'movies')
    expect(blade.kind).toBe('movies')
    expect(blade.guess).toMatchObject({
      title: 'Blade Runner - 2049',
      year: 2017,
      seasonNumber: null,
      episodeNumber: null,
    })

    const kimi = read('Kimi no Na wa - 2016.mkv', 'movies')
    expect(kimi.kind).toBe('movies')
    expect(kimi.guess).toMatchObject({ title: 'Kimi no Na wa', year: 2016, seasonNumber: null, episodeNumber: null })

    const jujutsu = read('Jujutsu Kaisen S2 - 05.mkv', 'movies')
    expect(jujutsu.kind).toBe('movies')
    expect(jujutsu.guess).toMatchObject({
      title: 'Jujutsu Kaisen S2 - 05',
      year: null,
      seasonNumber: null,
      episodeNumber: null,
    })
  })
  it('reads dots as spaces in the title of an absolute-numbered file name', () => {
    const { kind, guess } = read('One.Piece.EP1100.1080p.WEB.mkv')
    expect(kind).toBe('tvshows')
    expect(guess).toMatchObject({ title: 'One Piece', year: null, seasonNumber: null, episodeNumber: 1100 })
  })
})

describe('scannedFiles for names fixed in airfin-core 1.13.1', () => {
  it('reads a season and episode numbered 1000 or more', () => {
    const path = 'One Piece/Season 21/One Piece - S21E1100.mkv'
    expect(scannedFiles.classify(path)).toBe('tvshows')
    expect(scannedFiles.read('tvshows', path, '')).toMatchObject({
      title: 'One Piece',
      year: null,
      seasonNumber: 21,
      episodeNumber: 1100,
    })
  })

  it('reads a film resolution in a series library as part of the film, not an episode', () => {
    const path = 'Movies/Inception (2010) (1920x1080).mkv'
    expect(scannedFiles.classify(path)).toBe('movies')
    expect(scannedFiles.read('tvshows', path, '')).toMatchObject({
      title: 'Inception',
      year: 2010,
      seasonNumber: null,
      episodeNumber: null,
    })
  })
})
