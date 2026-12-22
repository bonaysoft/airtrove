import { bookWork } from '@server/test-support/composed-books'
import { describe, expect, it, vi } from 'vitest'
import { createAirMetaBooks } from '../gateways/airmeta-books'
import { getBookAuthor, listBookAuthorWorks } from './book-authors'
import type { Deps } from './deps'

function fixture(body: unknown) {
  const fetcher = vi.fn<typeof fetch>(async () => Response.json(body))
  const deps = {
    composedBooks: createAirMetaBooks('https://airmeta.test', fetcher),
    metadataCloud: {
      providers: async () => ['doubanbook'],
      baseUrl: () => 'https://airmeta.test/api/mirrors/doubanbook',
    },
  } as unknown as Deps
  return { deps, fetcher }
}

describe('composed authors', () => {
  it.each([
    ['wikipedia', 'https://en.wikipedia.org/wiki/Example'],
    ['doubanbook', 'https://www.douban.com/personage/1'],
    ['openlibrary', 'https://openlibrary.org/authors/OL1A'],
  ])('maps a composed profile with a %s biography [spec: books/authors/author-page]', async (source, url) => {
    const { deps, fetcher } = fixture({
      airmetaId: 'am-01a27b53-b461-7116-80c0-6fa0d937f9f4',
      id: 'douban:123',
      name: 'Author',
      alternateNames: [],
      photoUrl: null,
      birthYear: null,
      deathYear: null,
      biography: { summary: 'Biography', url },
    })
    expect(await getBookAuthor(deps, 'douban-123', 'zh')).toMatchObject({
      id: 'am-01a27b53-b461-7116-80c0-6fa0d937f9f4',
      biography: { text: 'Biography', url, source },
    })
    expect(fetcher).toHaveBeenCalledTimes(1)
    expect(String(fetcher.mock.calls[0][0])).toBe('https://airmeta.test/api/book/authors/douban%3A123?lang=zh')
  })

  it('reads author works in one page [spec: books/authors/author-by-id, books/authors/airmeta-author-works]', async () => {
    const { deps, fetcher } = fixture({
      items: [
        bookWork({
          airmetaId: 'am-01a27b53-b461-7116-80c0-6fa0d937f9f5',
          work: null,
          doubanIds: ['123'],
          isbnCount: 10,
        }),
        bookWork({ airmetaId: null, work: null, doubanIds: ['456'] }),
      ],
      pagination: { page: 2, pageSize: 10, total: 20, totalPages: 2 },
    })
    expect(await listBookAuthorWorks(deps, 'douban-123', 2, 60)).toMatchObject({
      pageSize: 10,
      results: [{ mediaKey: 'airmeta:book:am-01a27b53-b461-7116-80c0-6fa0d937f9f5', isbnCount: 10 }],
    })
    expect(fetcher).toHaveBeenCalledTimes(1)
    expect(String(fetcher.mock.calls[0][0])).toContain(
      '/api/book/authors/douban%3A123/works?page=2&pageSize=50&orderBy=popularity+desc',
    )
    expect(() => listBookAuthorWorks(deps, 'bad', 1, 20)).toThrow('Unsupported book author')
    await listBookAuthorWorks(deps, 'ol-OL1A', 1, 20)
    expect(String(fetcher.mock.calls[1][0])).toContain('/api/book/authors/ol-OL1A/works?')
  })
})
