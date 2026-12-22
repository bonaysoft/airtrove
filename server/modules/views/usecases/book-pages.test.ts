import { getBook } from '@server/modules/metadata'
import { createAirMetaBooks } from '@server/modules/metadata/gateways/airmeta-books'
import { bookWork } from '@server/test-support/composed-books'
import { describe, expect, it, vi } from 'vitest'
import { discoverBooks, getBookEdition, readDoubanBookChart, readDoubanCover, searchBooks } from './book-pages'
import type { Deps } from './deps'

function fixture(body: unknown) {
  const fetcher = vi.fn<typeof fetch>(async () => (body instanceof Response ? body : Response.json(body)))
  const doubanCover = vi.fn(async () => new Response('cover'))
  const deps = {
    composedBooks: createAirMetaBooks('https://airmeta.test', fetcher),
    metadataCloud: {
      providers: async () => ['openlibrary', 'doubanbook', 'googlebooks'],
      baseUrl: (id: string) => `https://airmeta.test/api/mirrors/${id}`,
    },
    doubanCover,
  } as unknown as Deps
  return { deps, fetcher, url: () => new URL(String(fetcher.mock.calls[0][0])) }
}

const douban = 'am-01a27b53-b461-7116-80c0-6fa0d937f9f4'

describe('composed books', () => {
  it('renders composed search cards in one read [spec: books/discovery/search-in-chinese]', async () => {
    const coverUrl = 'https://img1.doubanio.com/view/subject/l/public/a.jpg'
    const { deps, fetcher, url } = fixture({
      items: [
        bookWork({ localizedTitle: '沙丘', coverUrl }),
        bookWork({ airmetaId: douban, work: null, doubanId: '123' }),
        bookWork({ airmetaId: null, work: null }),
      ],
      pagination: { page: 1, pageSize: 40, total: null, totalPages: null },
    })
    expect(
      (await searchBooks(deps, '沙丘', 1, 60, { signal: new AbortController().signal }, 'zh')).results,
    ).toMatchObject([
      {
        title: '沙丘',
        mediaKey: 'airmeta:book:ol-OL1W',
        coverUrl: `/api/book-covers/douban?url=${encodeURIComponent(coverUrl)}`,
      },
      { mediaKey: `airmeta:book:${douban}` },
    ])
    expect(fetcher).toHaveBeenCalledTimes(1)
    expect(url().pathname).toBe('/api/book/works')
    expect(url().searchParams.get('q')).toBe('沙丘')
    expect(url().searchParams.get('lang')).toBe('zh')
    expect(url().searchParams.get('pageSize')).toBe('40')
  })

  it.each([
    ['trending', 'charts/trending'],
    ['subject', 'works'],
    ['author', 'works'],
  ] as const)('reads the %s list once', async (mode, path) => {
    const { deps, fetcher, url } = fixture({
      items: [],
      pagination: { page: 2, pageSize: 20, total: 21, totalPages: 2 },
    })
    const filter = mode === 'subject' ? { subject: 'science fiction' } : mode === 'author' ? { author: 'Le Guin' } : {}
    expect(
      await discoverBooks(deps, { mode, period: 'weekly', page: 2, pageSize: 20, ...filter, language: 'zh-CN' }),
    ).toMatchObject({
      page: 2,
      totalResults: 21,
    })
    expect(fetcher).toHaveBeenCalledTimes(1)
    expect(url().pathname).toBe(`/api/book/${path}`)
    if (mode === 'trending') expect(url().searchParams.get('period')).toBe('weekly')
    if (mode === 'subject') expect(url().searchParams.get('subject')).toBe('science fiction')
    if (mode === 'author') expect(url().searchParams.get('authorName')).toBe('Le Guin')
    expect(url().searchParams.get('lang')).toBe(mode === 'author' ? null : 'zh-CN')
  })

  it.each([
    'top250',
    'latest',
  ] as const)('reads the composed Douban %s chart [spec: books/discovery/douban-charts]', async (list) => {
    const { deps, url } = fixture({ items: [], pagination: { page: 1, pageSize: 20, total: 0, totalPages: 0 } })
    await readDoubanBookChart(deps, { list, page: 1, pageSize: 20 })
    expect(url().pathname).toBe(`/api/book/charts/douban-${list === 'latest' ? 'new' : list}`)
  })

  it('reads Douban charts, details and covers with no switch to consult [spec: metadata/source-listed-before-use]', async () => {
    const { deps, fetcher } = fixture({ items: [], pagination: { page: 1, pageSize: 20, total: 0, totalPages: 0 } })
    await expect(readDoubanBookChart(deps, { list: 'top250', page: 1, pageSize: 20 })).resolves.toMatchObject({
      results: [],
    })
    expect(fetcher).toHaveBeenCalledTimes(1)
    expect(await readDoubanCover(fixture(null).deps, 'https://cover.test')).toBeInstanceOf(Response)
  })

  it('keeps Douban rows and the composed Google Books rating in one read', async () => {
    const { deps, url, fetcher } = fixture({
      items: [bookWork(), bookWork({ airmetaId: douban, work: null, doubanId: '123' })],
      pagination: { page: 1, pageSize: 20, total: 1, totalPages: 1 },
    })
    expect((await searchBooks(deps, '沙丘', 1, 20)).results.map(({ mediaKey }) => mediaKey)).toEqual([
      'airmeta:book:ol-OL1W',
      `airmeta:book:${douban}`,
    ])
    expect(url().searchParams.has('exclude')).toBe(false)
    fetcher.mockResolvedValueOnce(Response.json(bookWork({ rating: { value: 4, count: 5, source: 'googlebooks' } })))
    expect((await getBook(deps, 'airmeta:book:ol-OL1W')).rating).toEqual({
      value: 4,
      votes: 5,
      scale: 5,
      url: null,
      source: 'googlebooks',
    })
    expect(new URL(String(fetcher.mock.calls[1][0])).searchParams.has('exclude')).toBe(false)
  })

  it('answers an old Douban address with its AirMeta book, aliases and source', async () => {
    const { deps, url } = fixture(
      bookWork({
        airmetaId: douban,
        work: null,
        doubanId: '123',
        requestedId: 'douban:123',
        identity: { aliases: ['douban:123'] },
        isbns13: ['9780140328721'],
      }),
    )
    expect(await getBook(deps, 'doubanbook:book:123')).toMatchObject({
      mediaKey: `airmeta:book:${douban}`,
      workKey: `airmeta:book:${douban}`,
      idAliases: ['douban:123'],
      source: { provider: 'doubanbook', url: 'https://book.douban.com/subject/123/' },
      isbnCandidates: ['9780140328721'],
    })
    expect(url().pathname).toBe('/api/book/works/douban%3A123')
    expect(url().searchParams.has('exclude')).toBe(false)
  })

  it('uses the composed canonical address and edition facts [spec: books/pages/edition-facts]', async () => {
    const isbn = '9780140328721'
    const { deps, fetcher, url } = fixture(
      bookWork({
        requestedId: `isbn:${isbn}`,
        localizedTitle: '沙丘',
        originalTitle: 'Dune',
        coverUrl: 'https://covers.test/1.jpg',
        authors: [
          { airmetaId: 'ol-OL1A', id: 'OL1A', name: 'Frank Herbert', doubanId: '42' },
          { airmetaId: 'ol-OL2A', id: 'OL2A', name: null },
          { airmetaId: null, id: null, name: 'Unknown' },
        ],
        isbns13: [isbn],
        isbnCount: 12,
        rating: { value: 9, count: 87, source: 'doubanbook' },
        editions: [{ key: 'OL2M', title: 'Dune', year: 1965, isbn13: isbn, language: 'eng' }],
      }),
    )
    expect(await getBook(deps, `isbn:book:${isbn}`, 'zh')).toMatchObject({
      mediaKey: 'airmeta:book:ol-OL1W',
      title: '沙丘',
      isbnCandidates: [isbn],
      isbnCount: 12,
      authorIds: ['ol-OL1A', 'ol-OL2A'],
      rating: { value: 9, votes: 87, scale: 10 },
    })
    expect(fetcher).toHaveBeenCalledTimes(1)
    expect(url().pathname).toBe(`/api/book/works/isbn%3A${isbn}`)
    expect(url().searchParams.get('lang')).toBe('zh')
    expect(await getBookEdition(deps, isbn)).toMatchObject({ editionKey: 'openlibrary:edition:OL2M' })
  })

  it('opens a Douban-only book by its ISBN when AirMeta answers degraded', async () => {
    const isbn = '9787530210291'
    const { deps, url } = fixture(
      bookWork({
        airmetaId: '01a27b62-3357-7afc-a8f4-40381b5ded59',
        work: null,
        requestedId: `isbn:${isbn}`,
        degraded: true,
        title: '1984',
        originalTitle: 'Nineteen Eighty-Four',
        authors: [{ airmetaId: '01a27d5f-3a1d-7d8d-8dc8-c31638179336', id: null, name: '[英] 乔治·奥威尔' }],
        isbns13: [isbn],
      }),
    )
    expect(await getBook(deps, `isbn:book:${isbn}`)).toMatchObject({
      mediaKey: 'airmeta:book:01a27b62-3357-7afc-a8f4-40381b5ded59',
      title: '1984',
      degraded: true,
      isbnCandidates: [isbn],
    })
    expect(url().pathname).toBe(`/api/book/works/isbn%3A${isbn}`)
  })

  it('names the source of a degraded book from its Douban ids', async () => {
    const { deps } = fixture(
      bookWork({
        airmetaId: '01a27b62-3357-7afc-a8f4-40381b5ded59',
        work: null,
        doubanId: null,
        doubanIds: ['4820710'],
        degraded: true,
        title: '1984',
      }),
    )
    expect((await getBook(deps, 'airmeta:book:01a27b62-3357-7afc-a8f4-40381b5ded59')).source).toEqual({
      provider: 'doubanbook',
      url: 'https://book.douban.com/subject/4820710/',
    })
    const openLibrary = fixture(bookWork({ work: 'OL1W', doubanIds: ['4820710'], degraded: true }))
    expect((await getBook(openLibrary.deps, 'airmeta:book:ol-OL1W')).source).toMatchObject({ provider: 'openlibrary' })
    const none = fixture(bookWork({ work: null, doubanId: null, doubanIds: [], degraded: true }))
    expect((await getBook(none.deps, 'airmeta:book:ol-OL1W')).source).toBeNull()
  })

  it('passes on the sources that left a degraded book incomplete', async () => {
    const { deps, fetcher } = fixture(bookWork({ degraded: true, degradedSources: ['doubanbook'] }))
    expect((await getBook(deps, 'airmeta:book:ol-OL1W')).degradedSources).toEqual(['doubanbook'])
    fetcher.mockResolvedValueOnce(
      Response.json(bookWork({ degraded: true, degradedSources: ['doubanbook', 'somefuture'] })),
    )
    expect((await getBook(deps, 'airmeta:book:ol-OL1W')).degradedSources).toEqual(['doubanbook', 'somefuture'])
    fetcher.mockResolvedValueOnce(Response.json(bookWork({ degraded: true })))
    expect((await getBook(deps, 'airmeta:book:ol-OL1W')).degradedSources).toBeUndefined()
  })

  it('reads an old Open Library address as its AirMeta book, and refuses a book AirMeta has not identified', async () => {
    const { deps, fetcher, url } = fixture(bookWork({ identity: { aliases: ['OL1W'] } }))
    expect(await getBook(deps, 'openlibrary:work:OL1W')).toMatchObject({
      mediaKey: 'airmeta:book:ol-OL1W',
      idAliases: ['OL1W'],
      source: { provider: 'openlibrary', url: 'https://openlibrary.org/works/OL1W' },
    })
    expect(url().pathname).toBe('/api/book/works/OL1W')
    fetcher.mockResolvedValueOnce(Response.json(bookWork({ airmetaId: null, work: null, requestedId: 'douban:9' })))
    await expect(getBook(deps, 'doubanbook:book:9')).rejects.toMatchObject({ status: 404 })
    await expect(getBook(deps, 'tmdb:movie:1')).rejects.toMatchObject({ status: 400 })
    await expect(getBook(deps, 'airmeta:album:ol-OL1W')).rejects.toMatchObject({ status: 400 })
  })

  it.each([
    [404, 404],
    [422, 400],
    [502, 502],
  ])('preserves book errors (%s)', async (status, mapped) => {
    const { deps, fetcher } = fixture(new Response('error', { status }))
    await expect(getBook(deps, 'airmeta:book:ol-OL1W')).rejects.toMatchObject({ status: mapped })
    expect(fetcher).toHaveBeenCalledTimes(1)
  })

  it('reports transport failures as book provider errors', async () => {
    const { deps, fetcher } = fixture(null)
    fetcher.mockRejectedValueOnce(new Error('connection lost'))
    await expect(getBook(deps, 'airmeta:book:ol-OL1W')).rejects.toMatchObject({ status: 502 })
    expect(fetcher).toHaveBeenCalledTimes(1)
  })

  it('propagates AirMeta busy and malformed responses', async () => {
    const { deps, fetcher } = fixture(new Response(null, { status: 429, headers: { 'Retry-After': '90' } }))
    await expect(getBook(deps, 'airmeta:book:ol-OL1W')).rejects.toMatchObject({ retryAfterSeconds: 90 })
    expect(fetcher).toHaveBeenCalledTimes(1)
    await expect(getBook(fixture({}).deps, 'airmeta:book:ol-OL1W')).rejects.toMatchObject({ status: 502 })
  })
})
