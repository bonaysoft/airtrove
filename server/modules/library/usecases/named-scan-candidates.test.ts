import type { BookSearchItem, MusicAlbumSearchItem } from '@shared/types/metadata'
import { rankAlbumCandidates, rankBookCandidates } from '@tftt/airfin-core'
import { describe, expect, it, vi } from 'vitest'
import { rankScanAlbums, rankScanBooks, unambiguousMatch } from './named-scan-candidates'

vi.mock(import('@tftt/airfin-core'), { spy: true })

const guess = (title: string, creator: string | null, year: number | null = null) => ({
  title,
  creator,
  year,
  seasonNumber: null,
  episodeNumber: null,
})

describe('scan candidate projection [spec: library/scan-music-and-books]', () => {
  it('requires a unique official album and explicit evidence about every competing edition', () => {
    const album = {
      title: '無限',
      artist: 'F.I.R.',
      artists: [{ id: 'fir', name: 'F.I.R.' }],
      releaseYear: '2005',
      albumId: 'mb-a',
      releaseStatuses: ['Official'],
    } as unknown as MusicAlbumSearchItem
    const parsed = guess('无限', 'F.I.R.')
    const choose = (releaseStatuses: string[]) =>
      unambiguousMatch(
        parsed,
        rankScanAlbums(parsed, [{ ...album, albumId: 'mb-b', title: '无限', releaseStatuses }, album]),
      )
    const other = {
      ...album,
      albumId: 'mb-b',
      artists: [{ ...album.artists[0]!, id: 'different' }],
      releaseStatuses: ['Promotion'],
    }
    expect(unambiguousMatch(parsed, rankScanAlbums(parsed, [album, other]))).toBeNull()
    expect(choose(['Promotion'])).toMatchObject({ album })
    expect(choose(['Bootleg'])).toMatchObject({ album })
    for (const status of [[], ['Official'], ['Withdrawn'], ['Official', 'Bootleg']]) expect(choose(status)).toBeNull()
  })

  it('projects only the named album spellings, with their locale and primary flag, and projects the artist credits', () => {
    const coreRank = vi.mocked(rankAlbumCandidates).mockClear()
    const album = {
      albumId: 'mb-mayday',
      title: ' Display title ',
      names: [
        { value: '後青春期的詩', primary: false },
        { value: '後青春期的詩', primary: true, locale: null, source: 'musicbrainz' },
        { value: '後青春期的詩', primary: true, locale: 'zh-TW' },
        { value: ' 后青春期的诗 ', locale: 'zh-CN', primary: false, source: 'airmeta' },
        { value: '后青春期的诗' },
        { value: ' Display title ', primary: true },
        { value: ' ', primary: true },
      ],
      artist: '五月天 feat. Guest',
      artists: [{ name: '五月天' }, { name: 'Guest' }, { name: ' ' }],
      releaseYear: '2008',
    } as MusicAlbumSearchItem
    const parsed = guess('后青春期的诗', '五月天', 2008)

    expect(rankScanAlbums(parsed, [album])).toEqual([{ kind: 'album', album, reason: 'title_and_creator', best: true }])
    expect(coreRank).toHaveBeenCalledExactlyOnceWith(parsed, [
      {
        id: 'mb-mayday',
        title: ' Display title ',
        names: [
          { value: '後青春期的詩', primary: false },
          { value: '後青春期的詩', primary: true },
          { value: '後青春期的詩', primary: true, locale: 'zh-TW' },
          { value: '后青春期的诗', locale: 'zh-CN', primary: false },
          { value: '后青春期的诗' },
          { value: 'Display title', primary: true },
        ],
        artist: '五月天 feat. Guest',
        artists: ['五月天', 'Guest', ' '],
        releaseYear: 2008,
      },
    ])
  })

  it('uses the catalog title and aliases without stripping a title suffix', () => {
    const album: MusicAlbumSearchItem = {
      mediaKey: 'airmeta:album:mb-ok',
      albumId: 'mb-ok',
      title: 'OK Computer (Collector’s Edition)',
      names: [],
      artist: null,
      artists: [],
      releaseYear: '1997',
      firstReleaseDate: null,
      releaseDate: null,
      country: null,
      primaryType: null,
      secondaryTypes: [],
      disambiguation: null,
      coverArt: { frontUrl: null, frontThumbnailUrl: null, backUrl: null, backThumbnailUrl: null },
    }
    expect(rankScanAlbums(guess('OK Computer', null, 1997), [album])).toEqual([
      { kind: 'album', album, reason: 'year', best: false },
    ])
    const unnamed = { ...album, names: undefined }
    expect(rankScanAlbums(guess('OK Computer', null), [unnamed])).toEqual([
      { kind: 'album', album: unnamed, reason: 'search', best: false },
    ])
    const titled = { ...album, title: 'OK Computer' }
    const albums = Array.from({ length: 5 }, (_, index) => ({ ...titled, albumId: `mb-album-${index}` }))
    expect(rankScanAlbums(guess('OK Computer', null), albums)).toEqual(
      albums.slice(0, 4).map((item) => ({ kind: 'album', album: item, reason: 'title', best: false })),
    )
  })

  it('chooses the credited artist between two albums with the same title', () => {
    const queen = {
      albumId: 'mb-queen',
      title: 'Greatest Hits',
      artist: 'Queen',
      artists: [{ name: 'Queen' }],
      releaseYear: '1981',
    } as MusicAlbumSearchItem
    const abba = { ...queen, albumId: 'mb-abba', artist: 'ABBA', artists: [], releaseYear: '1975' }
    const parsed = guess('Greatest Hits', 'Queen', 1975)

    expect(rankScanAlbums(parsed, [abba, queen])).toEqual([
      { kind: 'album', album: queen, reason: 'title_and_creator', best: true },
      { kind: 'album', album: abba, reason: 'search', best: false },
    ])
    expect(rankScanAlbums(parsed, [abba])).toEqual([{ kind: 'album', album: abba, reason: 'search', best: false }])
  })

  it('takes an album with no artist named only when its year matches too', () => {
    const queen = {
      albumId: 'mb-queen',
      title: 'Greatest Hits',
      artist: 'Queen',
      artists: [{ name: 'Queen' }],
      releaseYear: '1981',
    } as MusicAlbumSearchItem
    const abba = { ...queen, albumId: 'mb-abba', artist: 'ABBA', artists: [], releaseYear: '1975' }

    expect(rankScanAlbums(guess('Greatest Hits', null), [queen, abba])).toEqual([
      { kind: 'album', album: queen, reason: 'title', best: false },
      { kind: 'album', album: abba, reason: 'title', best: false },
    ])
    expect(rankScanAlbums(guess('Greatest Hits', null, 1975), [queen, abba])).toEqual([
      { kind: 'album', album: abba, reason: 'title_and_year', best: true },
      { kind: 'album', album: queen, reason: 'title', best: false },
    ])
  })

  it('projects both book spellings once and passes the authors through', () => {
    const coreRank = vi.mocked(rankBookCandidates).mockClear()
    const book = {
      mediaKey: 'openlibrary:work:OL893415W',
      title: '沙丘',
      aliases: ['Dune'],
      authors: ['Frank Herbert', 'Brian Herbert'],
      firstPublishYear: 1965,
    } as BookSearchItem
    const parsed = guess('沙丘', 'Frank Herbert', 1965)

    expect(rankScanBooks(parsed, [book])).toEqual([{ kind: 'book', book, reason: 'title_and_creator', best: true }])
    expect(coreRank).toHaveBeenCalledExactlyOnceWith(parsed, [
      {
        id: book.mediaKey,
        title: '沙丘',
        names: [{ value: 'Dune' }],
        authors: ['Frank Herbert', 'Brian Herbert'],
        firstPublishYear: 1965,
      },
    ])
    expect(rankScanBooks(guess('Dune', null), [book])).toEqual([{ kind: 'book', book, reason: 'title', best: true }])
    expect(rankScanBooks(guess('Dune', 'Another author'), [book])).toEqual([
      { kind: 'book', book, reason: 'search', best: false },
    ])
    const books = Array.from({ length: 5 }, (_, index) => ({ ...book, mediaKey: `openlibrary:work:OL${index}W` }))
    expect(rankScanBooks(parsed, books)).toEqual(
      books
        .slice(0, 4)
        .map((item, index) => ({ kind: 'book', book: item, reason: 'title_and_creator', best: index === 0 })),
    )
  })
})

describe('book scan candidates', () => {
  it('matches a book author written with a nationality mark by the name alone [spec: books/filing/author-nationality-mark]', () => {
    const book = {
      mediaKey: 'airmeta:book:01a27b62-3357-7afc-a8f4-40381b5ded59',
      title: '1984',
      aliases: ['Nineteen Eighty-Four'],
      authors: ['[英] 乔治·奥威尔'],
      authorRefs: [{ id: 'orwell', name: '[英] 乔治·奥威尔', names: [{ value: 'George Orwell' }] }],
      firstPublishYear: 1949,
    } as BookSearchItem
    expect(rankScanBooks(guess('1984', '乔治·奥威尔'), [book])).toEqual([
      { kind: 'book', book, reason: 'title_and_creator', best: true },
    ])
    expect(rankScanBooks(guess('Nineteen Eighty-Four', 'George Orwell'), [book])).toEqual([
      { kind: 'book', book, reason: 'title_and_creator', best: true },
    ])
  })
})
