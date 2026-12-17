import { expect, it, vi } from 'vitest'
import { createAirMetaBooks } from './airmeta-books'

const origin = 'https://airmeta.test'
const summary = { key: 'OL1M', title: 'Edition', year: 2000, isbn13: '9780140328721', language: 'eng' }
const mediaKey = 'openlibrary:edition:OL1M'
const workKey = 'airmeta:book:ol-OL1W'

it.each([true, false])('maps an edition, with a related work and cover when available (%s)', async (hasWork) => {
  const fetch = vi.fn(async () =>
    Response.json({
      edition: 'OL1M',
      airmetaId: hasWork ? 'ol-OL1W' : null,
      work: hasWork ? 'OL1W' : null,
      title: 'Edition',
      subtitle: null,
      description: 'Description',
      authors: [{ airmetaId: 'ol-OL1A', id: 'OL1A', name: 'Author' }],
      subjects: ['Fiction'],
      firstPublishYear: 1990,
      coverUrl: hasWork ? 'https://covers.test/1.jpg' : null,
      publisher: 'Publisher',
      pages: 300,
      languages: ['eng'],
      isbns13: [summary.isbn13],
      editions: [summary, { key: 'OL2M', title: 'Another edition', year: null, isbn13: null, language: null }],
    }),
  )
  const books = createAirMetaBooks(origin, fetch)
  await expect(books.details(mediaKey)).resolves.toMatchObject({
    workKey: hasWork ? workKey : null,
    editionKey: mediaKey,
    authors: ['Author'],
    authorIds: ['ol-OL1A'],
    editions: [
      { mediaKey, languages: ['eng'], isbnCandidates: [summary.isbn13] },
      { languages: [], isbnCandidates: [] },
    ],
    covers: hasWork ? [{ source: 'openlibrary', url: 'https://covers.test/1.jpg' }] : [],
  })
  expect(fetch).toHaveBeenCalledExactlyOnceWith(new URL('/api/book/editions/OL1M', origin), expect.any(Object))
  await expect(books.details(workKey)).rejects.toMatchObject({ status: 400 })
})

it('reads a page of editions with all ISBNs and languages for each edition', async () => {
  const fetch = vi.fn(async () =>
    Response.json({
      items: [{ ...summary, isbns13: [summary.isbn13], languages: ['eng', 'fre'] }],
      pagination: { page: 2, totalPages: 2, total: 21 },
    }),
  )
  const books = createAirMetaBooks(origin, fetch)
  await expect(books.editions(workKey, 2, 20)).resolves.toMatchObject({
    results: [{ mediaKey, languages: ['eng', 'fre'], isbnCandidates: [summary.isbn13] }],
    page: 2,
    totalPages: 2,
    totalResults: 21,
  })
  expect(fetch).toHaveBeenCalledExactlyOnceWith(
    new URL('/api/book/works/ol-OL1W/editions?page=2&pageSize=20', origin),
    expect.any(Object),
  )
  await expect(books.editions(mediaKey, 1, 20)).rejects.toMatchObject({ status: 400 })
  await expect(books.editions('openlibrary:work:OL1W', 1, 20)).rejects.toMatchObject({ status: 400 })
})

it('keeps the source’s own message and names its problem on a 404', async () => {
  const message = 'Nothing is served at this path, or the entity does not exist.'
  const fetch = vi.fn(async () =>
    Response.json({ type: 'https://airmeta.test/problems/not-found', detail: message }, { status: 404 }),
  )
  const books = createAirMetaBooks(origin, fetch)
  await expect(books.read('work', 'works/ol-OL1W', new URLSearchParams())).rejects.toMatchObject({
    status: 404,
    code: 'not-found',
    message,
  })
})

it('names a provider that is turned off', async () => {
  const fetch = vi.fn(async () =>
    Response.json(
      { type: 'https://airmeta.test/problems/provider-unavailable', detail: 'doubanbook is not configured' },
      { status: 503 },
    ),
  )
  const books = createAirMetaBooks(origin, fetch)
  await expect(books.read('work', 'works/douban:1000000', new URLSearchParams())).rejects.toMatchObject({
    status: 503,
    code: 'provider-unavailable',
    message: 'doubanbook is not configured',
  })
})
