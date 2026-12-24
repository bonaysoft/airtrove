import type { BookDetails, MediaDetails } from '@shared/types/metadata'
import { describe, expect, it } from 'vitest'
import { getBookReleaseSearchContext, getMediaReleaseSearchContext } from '@/shared/lib/release-search-context'

describe('a release search names its work', () => {
  it('names a film by its key and searches its shares', () => {
    const context = getMediaReleaseSearchContext(movieFixture)

    expect(context.search).toEqual({ mediaKey: 'tmdb:movie:603' })
    expect(context.shares).toBe(true)
    expect(context.fulfilmentTarget).toMatchObject({ kind: 'movie' })
  })

  it('names a series season by its key and number', () => {
    const context = getMediaReleaseSearchContext(seriesFixture, 2)

    expect(context.search).toEqual({ mediaKey: 'tmdb:tv:1399', season: 2 })
    expect(context.shares).toBe(true)
    expect(context.fulfilmentTarget).toMatchObject({ kind: 'tv', seasonNumber: 2 })
  })

  it('names a book by its key and format, leaving its queries to the server', () => {
    const ebook = getBookReleaseSearchContext(bookFixture, 'ebook')
    const audiobook = getBookReleaseSearchContext(bookFixture, 'audiobook')

    expect(ebook.search).toEqual({ mediaKey: 'isbn:book:9780140328721', target: 'ebook' })
    expect(audiobook.search).toEqual({ mediaKey: 'isbn:book:9780140328721', target: 'audiobook' })
    expect(ebook.shares).toBe(false)
    expect(ebook.media).toMatchObject({ title: 'Matilda', downloadCategory: 'media:ebook' })
    expect(audiobook.media).toMatchObject({ title: 'Matilda', downloadCategory: 'media:audiobook' })
    expect(ebook.work).toEqual({ title: 'Matilda', creators: ['Roald Dahl'], imageUrl: null })
  })
})

const movieFixture: MediaDetails = {
  id: 603,
  kind: 'movie',
  title: 'The Matrix',
  originalTitle: 'Matrix',
  overview: 'A hacker discovers the nature of reality.',
  posterUrl: null,
  backdropUrl: null,
  releaseYear: '1999',
  rating: 8.2,
  genres: ['Action', 'Science Fiction'],
  aliases: ['Matrix'],
  englishTitle: 'The Matrix',
  tagline: null,
  status: 'Released',
  homepage: null,
  runtime: '136 min',
  language: 'en',
  country: 'US',
  director: 'The Wachowskis',
  directorId: 9339,
  writers: ['Lana Wachowski', 'Lilly Wachowski'],
  cast: [],
  watch: null,
  videos: [],
  images: [],
  logoUrl: null,
  collection: null,
  directorFilms: [],
  recommendations: [],
  similar: [],
  seasons: [],
  releaseInfo: null,
  ids: {
    tmdb: '603',
    imdb: 'tt0133093',
    tvdb: null,
  },
}

const seriesFixture: MediaDetails = {
  ...movieFixture,
  id: 1399,
  kind: 'tv',
  title: 'Game of Thrones',
  originalTitle: 'Game of Thrones',
  overview: 'Noble families fight for control of Westeros.',
  releaseYear: '2011',
  rating: 8.4,
  aliases: ['A Song of Ice and Fire'],
  director: null,
  writers: [],
  ids: {
    tmdb: '1399',
    imdb: 'tt0944947',
    tvdb: '121361',
  },
}

const bookFixture: BookDetails = {
  mediaKey: 'isbn:book:9780140328721',
  title: 'Matilda',
  authors: ['Roald Dahl'],
  languages: ['eng'],
  firstPublishYear: 1988,
  coverUrl: null,
  isbnCandidates: ['9780140328721'],
  editionKeys: ['OL7353617M'],
  aliases: ['Matilda, or, The Child Genius'],
  description: 'A clever child loves books.',
  subjects: [],
  covers: [],
  workKey: 'openlibrary:work:OL45883W',
  editionKey: 'openlibrary:edition:OL7353617M',
  editions: [],
}
