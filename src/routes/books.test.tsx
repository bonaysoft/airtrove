import { type BookLibraryFormat, bookLibraryFacets, filterBookLibrary } from '@shared/book-library'
import type { BookProgress, LibraryBook, LibraryBookDetails, LibraryBookFile } from '@shared/types/library'
import type { BookDetails } from '@shared/types/metadata'
import type { BookAnnotation } from '@shared/types/shelf'
import type { Subscription } from '@shared/types/subscriptions'
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { HttpResponse, http } from 'msw'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { server } from '@/test/msw'
import { paged } from '@/test/paged'
import { pageOf, withPage } from '@/test/pages'
import { renderApp } from '@/test/render-app'

const BOOK_ID = '01a27b53-b461-7caa-a89c-92572d2c3d24'
const AUTHOR_ID = '01a27b53-b461-7caa-a89c-92572d2c3d25'
const KEY = `airmeta:book:${BOOK_ID}`
const path = `/books/${BOOK_ID}`

const foliate = vi.hoisted(() => ({
  opened: [] as Array<string | null | undefined>,
  missing: null as string | null,
  view: null as HTMLElement | null,
  goRight: vi.fn(async () => undefined),
  goTo: vi.fn(async (_target: string | number) => undefined),
  goToFraction: vi.fn(async (_fraction: number) => undefined),
  styles: [] as string[],
  attributes: new Map<string, string>(),
  addAnnotation: vi.fn(async (_annotation: { value: string; color?: string }) => undefined),
  deleteAnnotation: vi.fn(async (_annotation: { value: string }) => undefined),
  deselect: vi.fn(),
}))
vi.mock('foliate-js/view.js', () => {
  class FakeView extends HTMLElement {
    renderer = Object.assign(document.createElement('div'), {
      setStyles: (styles: string) => foliate.styles.push(styles),
      setAttribute: (name: string, value: string) => foliate.attributes.set(name, value),
    })
    async open() {
      foliate.view = this
    }
    resolveNavigation(target: string) {
      return target === foliate.missing ? undefined : { index: 0 }
    }
    async init({ lastLocation }: { lastLocation?: string | null }) {
      foliate.opened.push(lastLocation)
    }
    getSectionFractions() {
      return [0, 0.5]
    }
    async *search({ query }: { query: string }) {
      yield { progress: 0.5 }
      yield {
        label: 'Chapter 17 ',
        subitems: [{ cfi: 'epubcfi(/6/16!/4/8:3)', excerpt: { pre: 'the ', match: query, post: ' answers' } }],
      }
      yield 'done'
    }
    clearSearch() {}
    addAnnotation = foliate.addAnnotation
    deleteAnnotation = foliate.deleteAnnotation
    deselect = foliate.deselect
    tts?: { start: () => string; resume: () => string; next: () => undefined; setMark: (mark: string) => void }
    async initTTS() {
      const speak =
        '<speak xmlns="http://www.w3.org/2001/10/synthesis" xml:lang="en"><mark name="0"/>Wall-facer.</speak>'
      this.tts = { start: () => speak, resume: () => speak, next: () => undefined, setMark: () => undefined }
    }
    getCFI(index: number, range?: Range) {
      return range ? `epubcfi(/6/${index * 2 + 14}!/4/2,/1:4,/1:15)` : `epubcfi(/6/${index * 2 + 14})`
    }
    goTo = foliate.goTo
    goToFraction = foliate.goToFraction
    goRight = foliate.goRight
    goLeft = vi.fn(async () => undefined)
    close() {}
  }
  if (!customElements.get('foliate-view')) customElements.define('foliate-view', FakeView)
  return {
    makeBook: async () => ({
      transformTarget: new EventTarget(),
      toc: [
        { label: 'Part One', href: 'p1.xhtml', subitems: [{ label: 'Chapter 17 ', href: 'ch17.xhtml' }] },
        { label: 'Part Two', href: 'p2.xhtml' },
      ],
    }),
  }
})
vi.mock('foliate-js/overlayer.js', () => ({ Overlayer: { highlight: () => null } }))
vi.mock('foliate-js/epubcfi.js', () => ({ compare: (a: string, b: string) => a.localeCompare(b) }))
vi.mock('foliate-js/footnotes.js', () => ({
  FootnoteHandler: class extends EventTarget {
    handle() {}
  },
}))

function catalogBook(mediaKey = KEY): BookDetails & { links: Record<string, string> } {
  return {
    mediaKey,
    title: 'The Three-Body Problem',
    authors: ['Liu Cixin'],
    authorRefs: [{ name: 'Liu Cixin', id: AUTHOR_ID }],
    languages: ['eng'],
    firstPublishYear: 2008,
    coverUrl: 'https://covers.test/tbp.jpg',
    isbnCandidates: [],
    editionKeys: [],
    aliases: [],
    description: 'An alien civilisation answers.',
    subjects: ['Science fiction'],
    covers: [],
    workKey: KEY,
    editionKey: null,
    editions: [],
    links: {},
  }
}

function file(id: string, overrides: Partial<LibraryBookFile>): LibraryBookFile {
  return {
    id,
    format: 'ebook',
    fileFormat: 'epub',
    partNumber: null,
    title: 'The Three-Body Problem',
    fileName: 'The Three-Body Problem.epub',
    sizeBytes: 2_200_000,
    contentUrl: `https://app.test/api/book-library/files/${id}/content`,
    downloadUrl: `https://app.test/api/book-library/files/${id}/content?download=1`,
    ...overrides,
  }
}

function bookPage(books: LibraryBook[], request: Request) {
  const format = (new URL(request.url).searchParams.get('format') ?? 'all') as BookLibraryFormat
  return { ...paged({ items: filterBookLibrary(books, { format, sort: 'added' }) }), ...bookLibraryFacets(books) }
}

const EPUB = '11111111-1111-4111-8111-111111111111'
const PART1 = '22222222-2222-4222-8222-222222222222'
const PART2 = '33333333-3333-4333-8333-333333333333'

function heldBook(progress: BookProgress[], formats: LibraryBook['formats'] = ['ebook', 'audiobook']): LibraryBook {
  return {
    mediaKey: KEY,
    title: 'The Three-Body Problem',
    authors: ['Liu Cixin'],
    firstPublishYear: 2008,
    coverUrl: 'https://covers.test/tbp.jpg',
    subjects: ['Science fiction'],
    formats,
    progress,
    addedAt: '2026-12-01T00:00:00.000Z',
  }
}

const reading: BookProgress = {
  format: 'ebook',
  fileId: EPUB,
  location: 'epubcfi(/6/14!/4/2:0)',
  fraction: 0.42,
  chapter: 'Chapter 17',
  updatedAt: '2026-12-02T00:00:00.000Z',
}
const listening: BookProgress = {
  format: 'audiobook',
  fileId: PART2,
  location: '760',
  fraction: 0.75,
  chapter: 'Three Body',
  updatedAt: '2026-12-01T00:00:00.000Z',
}

const darkForest: BookAnnotation = {
  id: '44444444-4444-4444-8444-444444444444',
  fileId: EPUB,
  location: 'epubcfi(/6/14!/4/2,/1:0,/1:9)',
  quote: 'Wall-facer',
  color: 'blue',
  note: 'Luo Ji',
  chapter: 'Chapter 17',
  createdAt: '2026-12-02T00:00:00.000Z',
  updatedAt: '2026-12-02T00:00:00.000Z',
}

function serveBook(progress: BookProgress[] = [reading, listening], highlights: BookAnnotation[] = []) {
  const saves: Array<{ format: string; body: Record<string, unknown> }> = []
  const annotationCalls: Array<{ method: string; id?: string; body?: Record<string, unknown> }> = []
  const annotations = [...highlights]
  const details = (): LibraryBookDetails => ({
    book: heldBook(progress),
    files: [
      file(EPUB, {}),
      file(PART1, {
        format: 'audiobook',
        fileFormat: 'mp3',
        partNumber: 1,
        title: 'The Madness Years',
        fileName: '01.mp3',
        sizeBytes: 200_000_000,
      }),
      file(PART2, {
        format: 'audiobook',
        fileFormat: 'mp3',
        partNumber: 2,
        title: 'Three Body',
        fileName: '02.mp3',
        sizeBytes: 212_000_000,
      }),
    ],
  })
  server.use(
    http.get('/api/catalog/books/:key', () => HttpResponse.json(catalogBook())),
    http.get('/api/catalog/books', () => HttpResponse.json({ items: [], pagination: { page: 1, pageSize: 12 } })),
    http.get('/api/book-library/books', ({ request }) => HttpResponse.json(bookPage([details().book], request))),
    http.get('/api/book-library/books/:key', () => HttpResponse.json(details())),
    http.put('/api/book-library/books/:key/progress/:format', async ({ params, request }) => {
      const body = (await request.json()) as Record<string, unknown>
      saves.push({ format: String(params.format), body })
      return HttpResponse.json({
        format: params.format,
        ...body,
        chapter: body.chapter ?? null,
        updatedAt: '2026-12-02T01:00:00.000Z',
      })
    }),
    http.get('/api/requests', () =>
      HttpResponse.json({ items: [], pagination: { page: 1, pageSize: 20, totalItems: 0 } }),
    ),
    http.get(/\/api\/book-library\/files\/.*\/content/, () => new HttpResponse(new ArrayBuffer(8))),
    http.get('/api/book-library/files/:fileId/annotations', () => HttpResponse.json(pageOf(annotations))),
    http.post('/api/book-library/files/:fileId/annotations', async ({ params, request }) => {
      const body = (await request.json()) as Record<string, unknown>
      annotationCalls.push({ method: 'POST', body })
      const created = {
        id: '55555555-5555-4555-8555-555555555555',
        fileId: String(params.fileId),
        note: null,
        chapter: null,
        createdAt: '2026-12-03T00:00:00.000Z',
        updatedAt: '2026-12-03T00:00:00.000Z',
        ...body,
      } as BookAnnotation
      annotations.push(created)
      return HttpResponse.json(created, { status: 201 })
    }),
    http.patch('/api/book-library/files/:fileId/annotations/:id', async ({ params, request }) => {
      const body = (await request.json()) as Record<string, unknown>
      annotationCalls.push({ method: 'PATCH', id: String(params.id), body })
      const at = annotations.findIndex((item) => item.id === params.id)
      annotations[at] = { ...annotations[at], ...body }
      return HttpResponse.json(annotations[at])
    }),
    http.delete('/api/book-library/files/:fileId/annotations/:id', ({ params }) => {
      annotationCalls.push({ method: 'DELETE', id: String(params.id) })
      annotations.splice(
        annotations.findIndex((item) => item.id === params.id),
        1,
      )
      return new HttpResponse(null, { status: 204 })
    }),
  )
  return { saves, annotationCalls }
}

const played: string[] = []

beforeEach(() => {
  server.use(
    http.get(`/api/catalog/book-authors/${AUTHOR_ID}/works`, () => HttpResponse.json(pageOf([]))),
    http.get(`/api/catalog/book-authors/${AUTHOR_ID}`, () =>
      HttpResponse.json({ id: AUTHOR_ID, name: 'Liu Cixin', links: {} }),
    ),
  )
  played.length = 0
  foliate.opened.length = 0
  foliate.missing = null
  foliate.view = null
  foliate.styles.length = 0
  foliate.attributes.clear()
  foliate.goTo.mockClear()
  foliate.goToFraction.mockClear()
  foliate.addAnnotation.mockClear()
  foliate.deleteAnnotation.mockClear()
  foliate.deselect.mockClear()
  window.localStorage.removeItem('reader')
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(function (this: HTMLMediaElement) {
    played.push(this.src)
    this.dispatchEvent(new Event('play'))
    return Promise.resolve()
  })
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(function (this: HTMLMediaElement) {
    this.dispatchEvent(new Event('pause'))
  })
  vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => undefined)
})
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

function serveAuthorPage() {
  const work = (id: string, title: string) => ({
    mediaKey: `airmeta:book:${id}`,
    title,
    authors: ['Liu Cixin'],
    authorRefs: [{ name: 'Liu Cixin', id: AUTHOR_ID }],
    languages: ['eng'],
    firstPublishYear: 2008,
    coverUrl: null,
    isbnCandidates: [],
    editionKeys: [],
    aliases: [],
  })
  server.use(
    http.get('/api/catalog/book-authors/:id', () =>
      HttpResponse.json({
        id: AUTHOR_ID,
        name: '刘慈欣',
        alternateNames: [],
        photoUrl: null,
        birthYear: 1963,
        deathYear: null,
        biography: null,
        links: {},
      }),
    ),
    http.get('/api/catalog/book-authors/:id/works', () =>
      HttpResponse.json({
        items: [work(BOOK_ID, 'The Three-Body Problem'), work('ol-OL2W', 'Ball Lightning')],
        pagination: { page: 1, pageSize: 24, totalItems: 2 },
      }),
    ),
    http.get('/api/book-library/books', ({ request }) =>
      HttpResponse.json({ ...bookPage([heldBook([])], request), requests: [], follow: null }),
    ),
  )
}

describe('books', () => {
  it.each([
    { status: 404, problem: 'request-item-unknown', message: 'This item is not in its source — its id may be stale.' },
    {
      status: 502,
      problem: 'request-source-off',
      message: 'This item’s source is turned off. An administrator can turn it on in Settings › Metadata.',
    },
  ])('shows the localized sentence for $problem on the detail page', async ({ status, problem, message }) => {
    server.use(
      http.get('/api/catalog/books/:key', () =>
        HttpResponse.json({ type: `https://app.test/problems/${problem}`, detail: 'Upstream detail' }, { status }),
      ),
    )
    renderApp(path, { role: 'user' })
    expect(await screen.findByText(message)).toBeVisible()
  })

  it('reads the ebook and listens to the audiobook from the book page, each with its own place', async () => {
    serveBook()
    renderApp(path, { role: 'user' })
    await screen.findByRole('heading', { level: 1, name: 'The Three-Body Problem' })
    expect(await screen.findByRole('button', { name: 'Continue reading' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Continue listening' })).toBeInTheDocument()
    expect(screen.getByText('EPUB · 2.1 MB')).toBeInTheDocument()
    expect(screen.getByText('Read 42%')).toBeInTheDocument()
    expect(screen.getByText('Listened 75%')).toBeInTheDocument()
    const chapters = screen.getByRole('region', { name: 'Chapters' })
    expect(
      within(chapters)
        .getAllByRole('button')
        .map((row) => row.textContent),
    ).toEqual(['1The Madness Years', 'Three Body'])
    expect(within(chapters).getByRole('button', { current: true })).toHaveTextContent('Three Body')
  })

  it("lists the author's other works under the book by the author's id, marking the ones the drive holds", async () => {
    serveBook()
    const asked: string[] = []
    const work = (id: string, title: string, year: number) => ({
      mediaKey: `airmeta:book:${id}`,
      title,
      authors: ['Liu Cixin'],
      authorRefs: [{ name: 'Liu Cixin', id: AUTHOR_ID }],
      languages: ['eng'],
      firstPublishYear: year,
      coverUrl: null,
      isbnCandidates: [],
      editionKeys: [],
      aliases: [],
    })
    server.use(
      http.get('/api/catalog/books', () => {
        throw new Error('An author is never looked up by name.')
      }),
      http.get('/api/catalog/book-authors/:id/works', ({ params, request }) => {
        asked.push(String(params.id))
        expect(new URL(request.url).searchParams.get('includeHeld')).toBe('true')
        return HttpResponse.json({
          items: [
            work(BOOK_ID, 'The Three-Body Problem', 2008),
            { ...work('ol-OL1W', 'The Dark Forest', 2008), held: true },
            work('ol-OL2W', 'Ball Lightning', 2004),
          ],
          pagination: { page: 1, pageSize: 12, totalItems: 3 },
        })
      }),
      http.get('/api/book-library/books', ({ request }) => {
        expect(new URL(request.url).searchParams.get('author')).toBe(AUTHOR_ID)
        return HttpResponse.json(bookPage([], request))
      }),
    )
    const { router } = renderApp(path, { role: 'user' })
    const more = await screen.findByRole('region', { name: 'More by Liu Cixin' })
    expect(asked).toContain(AUTHOR_ID)
    const posters = await within(more).findAllByRole('link', { name: /Dark Forest|Ball Lightning/ })
    expect(posters.map((poster) => poster.textContent)).toEqual([
      'The Dark ForestLiu CixinIn library',
      'Ball LightningLiu Cixin2004',
    ])

    const heading = screen.getByRole('heading', { level: 1, name: 'The Three-Body Problem' })
    fireEvent.click(within(heading.parentElement as HTMLElement).getByRole('link', { name: 'Liu Cixin' }))
    await waitFor(() => expect(router.state.location.pathname).toBe(`/books/authors/${AUTHOR_ID}`))
  })

  it('opens another book on its card at once and never shows the book before it [spec: books/pages/open-another-book]', async () => {
    serveBook()
    let release = () => {}
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    server.use(
      http.get('/api/catalog/book-authors/:id/works', () =>
        HttpResponse.json({
          items: [
            {
              mediaKey: 'airmeta:book:ol-OL2W',
              title: 'Ball Lightning',
              authors: ['Liu Cixin'],
              languages: ['eng'],
              firstPublishYear: 2004,
              coverUrl: 'https://covers.test/ball.jpg',
              isbnCandidates: [],
              editionKeys: [],
              aliases: [],
            },
          ],
          pagination: { page: 1, pageSize: 12, totalItems: 1 },
        }),
      ),
      http.get('/api/catalog/books/:key', async ({ params }) => {
        if (params.key === KEY) return HttpResponse.json(catalogBook())
        await held
        return HttpResponse.json({
          ...catalogBook('airmeta:book:ol-OL2W'),
          title: 'Ball Lightning',
          description: 'A storm that remembers.',
        })
      }),
    )
    renderApp(path, { role: 'user' })
    const more = await screen.findByRole('region', { name: 'More by Liu Cixin' })
    fireEvent.click(await within(more).findByRole('link', { name: /Ball Lightning/ }))

    expect(await screen.findByRole('heading', { level: 1, name: 'Ball Lightning' })).toBeInTheDocument()
    expect(screen.getByRole('status', { name: 'Loading…' })).toBeInTheDocument()
    expect(screen.queryByText('An alien civilisation answers.')).toBeNull()
    expect(screen.queryByRole('heading', { level: 1, name: 'The Three-Body Problem' })).toBeNull()

    release()
    expect(await screen.findByText('A storm that remembers.')).toBeInTheDocument()
    expect(screen.queryByRole('status', { name: 'Loading…' })).toBeNull()
  })

  it("shows an author's photo, biography and works, narrows them to the held or missing ones, and requests the missing ones", async () => {
    const work = (id: string, title: string) => ({
      mediaKey: `airmeta:book:${id}`,
      title,
      authors: ['Liu Cixin'],
      authorRefs: [{ name: 'Liu Cixin', id: AUTHOR_ID }],
      languages: ['eng'],
      firstPublishYear: 2008,
      coverUrl: null,
      isbnCandidates: [],
      editionKeys: [],
      aliases: [],
    })
    const heldAsked: Array<string | null> = []
    const requested: unknown[] = []
    const followed: unknown[] = []
    server.use(
      http.get('/api/catalog/book-authors/:id', () =>
        HttpResponse.json({
          id: AUTHOR_ID,
          name: '刘慈欣',
          alternateNames: ['Cixin Liu'],
          photoUrl: 'https://covers.test/a.jpg',
          birthYear: 1963,
          deathYear: null,
          biography: {
            text: 'Liu Cixin is a Chinese science fiction writer.',
            source: 'wikipedia',
            url: 'https://en.wikipedia.org/wiki/Liu_Cixin',
          },
          links: {},
        }),
      ),
      http.get('/api/catalog/book-authors/:id/works', () =>
        HttpResponse.json({
          items: [work(BOOK_ID, 'The Three-Body Problem'), work('ol-OL2W', 'Ball Lightning')],
          pagination: { page: 1, pageSize: 24, totalItems: 2 },
        }),
      ),
      http.get('/api/book-library/books', ({ request }) => {
        heldAsked.push(new URL(request.url).searchParams.get('author'))
        return HttpResponse.json({ ...bookPage([heldBook([])], request), requests: [], follow: null })
      }),
      http.post('/api/requests', async ({ request }) => {
        requested.push(await request.json())
        return HttpResponse.json({ id: 'r1', status: 'approved' }, { status: 201 })
      }),
      http.put('/api/subscriptions/:key', async ({ request }) => {
        const body = (await request.json()) as Partial<Subscription>
        followed.push(body)
        return HttpResponse.json(authorFollow(`airmeta:author:${AUTHOR_ID}`, '刘慈欣', body))
      }),
    )
    const { router } = renderApp('/books/authors/douban-4561353', { role: 'user' })
    await waitFor(() => expect(router.state.location.pathname).toBe(`/books/authors/${AUTHOR_ID}`))
    await act(() => router.navigate('/books/authors/ol-OL7044246A'))
    await waitFor(() => expect(router.state.location.pathname).toBe(`/books/authors/${AUTHOR_ID}`))
    expect(await screen.findByRole('heading', { level: 1, name: '刘慈欣' })).toBeInTheDocument()
    expect(screen.getByText('1963– · Cixin Liu')).toBeInTheDocument()
    expect(screen.getByText('Liu Cixin is a Chinese science fiction writer.')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Wikipedia' })).toHaveAttribute(
      'href',
      'https://en.wikipedia.org/wiki/Liu_Cixin',
    )
    const works = await screen.findByRole('region', { name: 'Books' })
    await waitFor(() =>
      expect(
        within(works)
          .getAllByRole('link')
          .map((link) => link.textContent),
      ).toEqual(['The Three-Body ProblemIn library · 2008', 'Ball Lightning2008']),
    )
    expect(heldAsked).toContain(AUTHOR_ID)
    fireEvent.click(within(works).getByRole('button', { name: /^Missing/ }))
    expect(
      within(works)
        .getAllByRole('link')
        .map((link) => link.textContent),
    ).toEqual(['Ball Lightning2008'])

    fireEvent.click(screen.getByRole('button', { name: 'Request' }))
    const dialog = await screen.findByRole('dialog', { name: '刘慈欣' })
    fireEvent.click(await within(dialog).findByRole('button', { name: 'Request 1 book' }))
    await waitFor(() => expect(requested).toEqual([{ mediaKey: 'airmeta:book:ol-OL2W' }]))
    await waitFor(() => expect(followed).toEqual([{ mode: 'auto', bookFormats: 'both' }]))
  })

  it('opens an author page filtered to the held books when the address says show=held', async () => {
    serveAuthorPage()
    renderApp(`/books/authors/${AUTHOR_ID}?show=held`, { role: 'user' })

    const works = await screen.findByRole('region', { name: 'Books' })
    await waitFor(() =>
      expect(
        within(works)
          .getAllByRole('link')
          .map((link) => link.textContent),
      ).toEqual(['The Three-Body ProblemIn library · 2008']),
    )
  })

  it('writes the author page filter to the address and removes it for all', async () => {
    serveAuthorPage()
    const { router } = renderApp(`/books/authors/${AUTHOR_ID}`, { role: 'user' })

    const works = await screen.findByRole('region', { name: 'Books' })
    await waitFor(() => expect(within(works).getAllByRole('link')).toHaveLength(2))
    fireEvent.click(within(works).getByRole('button', { name: /^Missing/ }))
    await waitFor(() => expect(new URLSearchParams(router.state.location.search).get('show')).toBe('missing'))
    fireEvent.click(within(works).getByRole('button', { name: /^All/ }))
    await waitFor(() => expect(new URLSearchParams(router.state.location.search).has('show')).toBe(false))
  })

  it('keeps the show filter when a legacy author address moves to the canonical one', async () => {
    serveAuthorPage()
    const { router } = renderApp('/books/authors/douban-4561353?show=missing', { role: 'user' })

    await waitFor(() => expect(router.state.location.pathname).toBe(`/books/authors/${AUTHOR_ID}`))
    expect(router.state.location.search).toBe('?show=missing')
    const works = await screen.findByRole('region', { name: 'Books' })
    await waitFor(() =>
      expect(
        within(works)
          .getAllByRole('link')
          .map((link) => link.textContent),
      ).toEqual(['Ball Lightning2008']),
    )
  })

  it('follows an author from their page, told of new books by default or requesting them [spec: follows/choice, follows/saved]', async () => {
    const asked: Array<Record<string, unknown>> = []
    let follow: Subscription | null = null
    server.use(
      http.get('/api/catalog/book-authors/:id', () =>
        HttpResponse.json({
          id: 'ol-OL31353A',
          name: 'Ursula K. Le Guin',
          alternateNames: [],
          photoUrl: null,
          birthYear: 1929,
          deathYear: 2018,
          biography: null,
          links: {},
        }),
      ),
      http.get('/api/catalog/book-authors/:id/works', () =>
        HttpResponse.json({ items: [], pagination: { page: 1, pageSize: 24, totalItems: 0 } }),
      ),
      http.get('/api/book-library/books', ({ request }) => HttpResponse.json({ ...bookPage([], request), follow })),
      http.get('/api/requests', () =>
        HttpResponse.json({ items: [], pagination: { page: 1, pageSize: 30, totalItems: 0 } }),
      ),
      http.put('/api/subscriptions/:key', async ({ request, params }) => {
        const body = (await request.json()) as Partial<Subscription>
        asked.push({ followed: decodeURIComponent(String(params.key)), ...body })
        follow = authorFollow('airmeta:author:ol-OL31353A', 'Ursula K. Le Guin', {
          ...body,
          scope: body.scope ?? null,
        })
        return HttpResponse.json(follow)
      }),
      http.patch('/api/subscriptions/:key', async ({ request }) => {
        const body = (await request.json()) as Partial<Subscription>
        asked.push({ changed: true, ...body })
        follow = { ...(follow as Subscription), ...body }
        return HttpResponse.json(follow)
      }),
    )
    renderApp('/books/authors/ol-OL31353A', { role: 'user' })
    const button = await screen.findByRole('button', { name: 'Follow' })
    await waitFor(() => expect(button).toBeEnabled())
    fireEvent.click(button)
    expect(await screen.findByRole('menuitemradio', { name: 'Tell me of new books' })).toHaveAttribute(
      'aria-checked',
      'true',
    )
    fireEvent.click(screen.getByRole('menuitemradio', { name: 'Request new books' }))
    expect(screen.queryByRole('menuitemradio', { name: 'Earlier ones too' })).not.toBeInTheDocument()
    expect(screen.queryByRole('menuitemradio', { name: 'Ebook' })).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('menuitem', { name: 'Follow' }))
    await waitFor(() =>
      expect(asked).toEqual([{ followed: 'airmeta:author:ol-OL31353A', mode: 'auto', bookFormats: 'both' }]),
    )

    const following = await screen.findByRole('button', { name: 'Following' })
    expect(following).toHaveAttribute('title', 'Requests new works')
    fireEvent.click(following)
    fireEvent.click(await screen.findByRole('menuitemradio', { name: 'Tell me of new books' }))
    await waitFor(() => expect(asked.at(-1)).toEqual({ changed: true, mode: 'notify' }))
  })

  it('lists the followed authors in Books › Saved with their new books, and stops one [spec: follows/choice, follows/saved]', async () => {
    const unfollowed: string[] = []
    const subjects: Array<string | null> = []
    server.use(
      http.get('/api/subscriptions', ({ request }) => {
        subjects.push(new URL(request.url).searchParams.get('subject'))
        return HttpResponse.json(
          withPage({
            items: [
              authorFollow('airmeta:author:ol-OL31353A', 'Ursula K. Le Guin', { mode: 'notify', newCount: 2 }),
              authorFollow('airmeta:author:am-4561353', '刘慈欣', { scope: 'all' }),
            ],
          }),
        )
      }),
      http.delete('/api/subscriptions/:key', ({ params }) => {
        unfollowed.push(decodeURIComponent(String(params.key)))
        return new HttpResponse(null, { status: 204 })
      }),
    )
    renderApp('/books/saved?view=authors', { role: 'user' })
    const list = await screen.findByRole('region', { name: 'Authors' })
    expect(subjects).toContain('author')
    expect(within(list).getByRole('link', { name: 'Ursula K. Le Guin' })).toHaveAttribute(
      'href',
      '/books/authors/ol-OL31353A',
    )
    expect(within(list).getByRole('link', { name: '刘慈欣' })).toHaveAttribute('href', '/books/authors/am-4561353')
    expect(within(list).getByText('2 new works')).toBeInTheDocument()
    expect(within(list).getByText('Requests every work')).toBeInTheDocument()
    expect(screen.getByText('2 authors')).toBeInTheDocument()

    const ursula = within(list).getByRole('article', { name: 'Ursula K. Le Guin' })
    fireEvent.click(within(ursula).getByRole('button', { name: 'Following' }))
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Stop following' }))
    await waitFor(() => expect(unfollowed).toEqual(['airmeta:author:ol-OL31353A']))
  })

  it('reads the ebook in the browser from where the member stopped, and keeps the new place [spec: books/reading/read-in-browser]', async () => {
    const { saves } = serveBook()
    const { router } = renderApp(path, { role: 'user' })
    fireEvent.click(await screen.findByRole('button', { name: 'Continue reading' }))
    await waitFor(() => expect(router.state.location.pathname).toBe(`${path}/read`))
    await waitFor(() => expect(foliate.opened).toEqual(['epubcfi(/6/14!/4/2:0)']))

    await act(async () => {
      foliate.view?.dispatchEvent(
        new CustomEvent('relocate', {
          detail: {
            cfi: 'epubcfi(/6/16!/4/2:0)',
            fraction: 0.42,
            tocItem: { label: 'Chapter 17 ', href: 'ch17.xhtml' },
          },
        }),
      )
    })
    expect(await screen.findByTestId('reader-percent')).toHaveTextContent('42%')
    await waitFor(() => expect(saves).toHaveLength(1), { timeout: 3_000 })
    expect(saves[0]).toEqual({
      format: 'ebook',
      body: { fileId: EPUB, location: 'epubcfi(/6/16!/4/2:0)', fraction: 0.42, chapter: 'Chapter 17' },
    })
    fireEvent.keyDown(window, { key: 'ArrowRight' })
    expect(foliate.goRight).toHaveBeenCalled()
  })

  it('opens the ebook at its start when the saved place is no longer in the file [spec: books/reading/read-in-browser]', async () => {
    serveBook()
    foliate.missing = 'epubcfi(/6/14!/4/2:0)'
    renderApp(`${path}/read`, { role: 'user' })
    await waitFor(() => expect(foliate.opened).toEqual([null]))
    expect(screen.queryByText('This book could not open. You can download it instead.')).not.toBeInTheDocument()
  })

  it('goes to a chapter from the contents, to a match of a search, and anywhere by the progress bar [spec: books/reading/reader-navigation]', async () => {
    serveBook()
    renderApp(`${path}/read`, { role: 'user' })
    await waitFor(() => expect(foliate.opened).toHaveLength(1))

    fireEvent.click(await screen.findByRole('button', { name: 'Contents' }))
    const contents = await screen.findByRole('navigation', { name: 'Contents' })
    expect(
      within(contents)
        .getAllByRole('button')
        .map((item) => item.textContent),
    ).toEqual(['Part One', 'Chapter 17', 'Part Two'])
    fireEvent.click(within(contents).getByRole('button', { name: 'Chapter 17' }))
    expect(foliate.goTo).toHaveBeenCalledWith('ch17.xhtml')
    await waitFor(() => expect(screen.queryByRole('navigation', { name: 'Contents' })).not.toBeInTheDocument())

    fireEvent.click(screen.getByRole('button', { name: 'Search in book' }))
    const search = await screen.findByRole('searchbox', { name: 'Search in book' })
    fireEvent.change(search, { target: { value: 'Trisolaris' } })
    fireEvent.submit(search)
    expect(await screen.findByText('1 match')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /the Trisolaris answers/ }))
    expect(foliate.goTo).toHaveBeenCalledWith('epubcfi(/6/16!/4/8:3)')

    fireEvent.change(screen.getByRole('slider', { name: 'Reading progress' }), { target: { value: '0.75' } })
    expect(foliate.goToFraction).toHaveBeenCalledWith(0.75)
  })

  it('remembers the reading settings on this device and lays the book out with them [spec: books/reading/reading-settings]', async () => {
    serveBook()
    const first = renderApp(`${path}/read`, { role: 'user' })
    await waitFor(() => expect(foliate.opened).toHaveLength(1))
    expect(foliate.attributes.get('flow')).toBe('paginated')

    fireEvent.click(screen.getByRole('button', { name: 'Reading settings' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Larger text' }))
    expect(screen.getByTestId('reader-text-size')).toHaveTextContent('115%')
    fireEvent.click(screen.getByRole('button', { name: 'Loose' }))
    fireEvent.click(screen.getByRole('button', { name: 'Serif' }))
    fireEvent.click(screen.getByRole('button', { name: 'Scroll' }))
    await waitFor(() => expect(foliate.attributes.get('flow')).toBe('scrolled'))
    const styles = foliate.styles.at(-1) ?? ''
    expect(styles).toContain('font-size: 115%')
    expect(styles).toContain('line-height: 1.9')
    expect(styles).toContain('Georgia, serif')
    first.unmount()

    foliate.opened.length = 0
    foliate.attributes.clear()
    renderApp(`${path}/read`, { role: 'user' })
    await waitFor(() => expect(foliate.opened).toHaveLength(1))
    expect(foliate.attributes.get('flow')).toBe('scrolled')
    expect(foliate.styles.at(-1)).toContain('font-size: 115%')
  })

  it('highlights selected text, writes notes on highlights, and lists them to go back to [spec: books/reading/highlights-and-notes]', async () => {
    const { annotationCalls } = serveBook([reading, listening], [darkForest])
    renderApp(`${path}/read`, { role: 'user' })
    await waitFor(() => expect(foliate.opened).toHaveLength(1))
    await waitFor(() =>
      expect(foliate.addAnnotation).toHaveBeenCalledWith({ value: darkForest.location, color: 'blue' }),
    )

    const range = document.createRange()
    range.getBoundingClientRect = () => new DOMRect(100, 200, 80, 18)
    const page = Object.assign(new EventTarget(), {
      getSelection: () => ({
        isCollapsed: false,
        rangeCount: 1,
        toString: () => ' dark forest ',
        getRangeAt: () => range,
      }),
    })
    await act(async () => {
      foliate.view?.dispatchEvent(new CustomEvent('load', { detail: { doc: page, index: 0 } }))
      foliate.view?.dispatchEvent(
        new CustomEvent('relocate', {
          detail: { cfi: 'epubcfi(/6/14!/4/2:0)', fraction: 0.4, tocItem: { label: 'Chapter 17', href: 'ch17.xhtml' } },
        }),
      )
      page.dispatchEvent(new Event('pointerup'))
    })
    fireEvent.click(await screen.findByRole('button', { name: 'Highlight: green' }))
    await waitFor(() =>
      expect(annotationCalls).toContainEqual({
        method: 'POST',
        body: {
          location: 'epubcfi(/6/14!/4/2,/1:4,/1:15)',
          quote: 'dark forest',
          color: 'green',
          chapter: 'Chapter 17',
        },
      }),
    )
    expect(foliate.deselect).toHaveBeenCalled()
    await waitFor(() =>
      expect(foliate.addAnnotation).toHaveBeenCalledWith({ value: 'epubcfi(/6/14!/4/2,/1:4,/1:15)', color: 'green' }),
    )
    expect(screen.queryByRole('toolbar', { name: 'Highlights & notes' })).not.toBeInTheDocument()

    await act(async () => {
      foliate.view?.dispatchEvent(
        new CustomEvent('show-annotation', { detail: { value: darkForest.location, index: 0, range } }),
      )
    })
    const menu = await screen.findByRole('toolbar', { name: 'Highlights & notes' })
    expect(within(menu).getByRole('button', { name: 'Highlight: blue' })).toHaveAttribute('aria-pressed', 'true')
    fireEvent.click(within(menu).getByRole('button', { name: 'Remove highlight' }))
    await waitFor(() => expect(annotationCalls).toContainEqual({ method: 'DELETE', id: darkForest.id }))
    await waitFor(() => expect(foliate.deleteAnnotation).toHaveBeenCalledWith({ value: darkForest.location }))

    fireEvent.click(screen.getByRole('button', { name: 'Highlights & notes' }))
    const list = await screen.findByRole('list', { name: 'Highlights & notes' })
    expect(within(list).getAllByRole('listitem')).toHaveLength(1)
    expect(list).toHaveTextContent('dark forest')
    fireEvent.click(within(list).getByRole('button', { name: 'Add note' }))
    fireEvent.change(await screen.findByRole('textbox', { name: 'Add note' }), {
      target: { value: 'The cosmic sociology axioms' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() =>
      expect(annotationCalls).toContainEqual({
        method: 'PATCH',
        id: '55555555-5555-4555-8555-555555555555',
        body: { note: 'The cosmic sociology axioms' },
      }),
    )
    fireEvent.click(screen.getByRole('button', { name: 'Highlights & notes' }))
    const updated = await screen.findByRole('list', { name: 'Highlights & notes' })
    expect(updated).toHaveTextContent('The cosmic sociology axioms')
    fireEvent.click(within(updated).getByRole('button', { name: /dark forest/ }))
    expect(foliate.goTo).toHaveBeenCalledWith('epubcfi(/6/14!/4/2,/1:4,/1:15)')
  })

  it('reads the book aloud with a bar to pause, change the pace and stop [spec: books/reading/read-aloud]', async () => {
    serveBook()
    const spoken: Array<{ text: string; rate: number }> = []
    const cancel = vi.fn()
    class Utterance {
      rate = 1
      lang = ''
      constructor(readonly text: string) {}
    }
    vi.stubGlobal('SpeechSynthesisUtterance', Utterance)
    vi.stubGlobal('speechSynthesis', {
      speak: (utterance: Utterance) => spoken.push({ text: utterance.text, rate: utterance.rate }),
      cancel,
    })
    try {
      renderApp(`${path}/read`, { role: 'user' })
      await waitFor(() => expect(foliate.opened).toHaveLength(1))
      fireEvent.click(await screen.findByRole('button', { name: 'Read aloud' }))
      const bar = await screen.findByRole('toolbar', { name: 'Read aloud' })
      expect(spoken).toEqual([{ text: 'Wall-facer.', rate: 1 }])

      fireEvent.click(within(bar).getByRole('button', { name: 'Pause reading aloud' }))
      expect(cancel).toHaveBeenCalled()
      fireEvent.click(within(bar).getByRole('button', { name: 'Speed 1×' }))
      expect(JSON.parse(window.localStorage.getItem('reader') ?? '{}')).toMatchObject({ speechRate: 1.25 })
      fireEvent.click(await within(bar).findByRole('button', { name: 'Resume reading aloud' }))
      await waitFor(() => expect(spoken.at(-1)).toEqual({ text: 'Wall-facer.', rate: 1.25 }))

      fireEvent.click(within(bar).getByRole('button', { name: 'Stop reading aloud' }))
      await waitFor(() => expect(screen.queryByRole('toolbar', { name: 'Read aloud' })).not.toBeInTheDocument())
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('offers no reading aloud in a browser without speech', async () => {
    serveBook()
    renderApp(`${path}/read`, { role: 'user' })
    await waitFor(() => expect(foliate.opened).toHaveLength(1))
    expect(await screen.findByRole('button', { name: 'Contents' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Read aloud' })).not.toBeInTheDocument()
  })

  it('offers the ebook as a download and the browser reader as the default', async () => {
    serveBook()
    renderApp(path, { role: 'user' })
    fireEvent.click(await screen.findByRole('button', { name: 'More ways to read' }))
    const menu = await screen.findByRole('menu')
    expect(within(menu).getByRole('menuitem', { name: /Read in the browser/ })).toHaveTextContent('Default')
    expect(within(menu).getByRole('menuitem', { name: /Download EPUB/ })).toHaveTextContent('2.1 MB')
    expect(screen.getByRole('button', { name: 'More ways to listen' })).toBeInTheDocument()
  })

  it('listens to the audiobook by chapter in the mini player, with speed and a sleep timer [spec: books/reading/listen]', async () => {
    const { saves } = serveBook()
    renderApp(`${path}?f=audio`, { role: 'user' })
    fireEvent.click(await screen.findByRole('button', { name: 'Continue listening' }))
    const bar = await screen.findByRole('region', { name: 'Now listening' })
    expect(screen.getByRole('button', { name: 'Continue listening' })).toBeInTheDocument()
    await waitFor(() => expect(played.at(-1)).toContain(`/files/${PART2}/content`))
    expect(within(bar).getByText('Three Body')).toBeInTheDocument()
    expect(within(bar).getByText(/Chapter 2 of 2/)).toBeInTheDocument()

    const chapters = screen.getByRole('region', { name: 'Chapters' })
    fireEvent.click(within(chapters).getByRole('button', { name: /The Madness Years/ }))
    await waitFor(() => expect(played.at(-1)).toContain(`/files/${PART1}/content`))
    expect(within(bar).getByText('The Madness Years')).toBeInTheDocument()

    fireEvent.click(within(bar).getByRole('button', { name: 'Playback speed' }))
    fireEvent.click(await screen.findByRole('menuitemradio', { name: '1.5×' }))
    const audio = screen.getByTestId('music-audio') as HTMLAudioElement
    expect(audio.playbackRate).toBe(1.5)
    expect(within(bar).getByRole('button', { name: 'Playback speed' })).toHaveTextContent('1.5×')

    vi.useFakeTimers({ shouldAdvanceTime: true })
    fireEvent.click(within(bar).getByRole('button', { name: 'Sleep timer' }))
    fireEvent.click(await screen.findByRole('menuitemradio', { name: '15 minutes' }))
    expect(within(bar).getByRole('button', { name: 'Stops in 15 min' })).toBeInTheDocument()
    const pause = vi.mocked(HTMLMediaElement.prototype.pause)
    pause.mockClear()
    await act(async () => {
      vi.advanceTimersByTime(15 * 60_000)
    })
    expect(pause).toHaveBeenCalled()
    expect(within(bar).getByRole('button', { name: 'Sleep timer' })).toBeInTheDocument()
    await waitFor(() => expect(saves.some((save) => save.format === 'audiobook')).toBe(true))
    expect(saves.find((save) => save.format === 'audiobook')?.body).toMatchObject({
      fileId: PART1,
      chapter: 'The Madness Years',
    })
  })

  it('pauses at the end of the chapter when the timer is set to it', async () => {
    serveBook([])
    renderApp(`${path}?f=audio`, { role: 'user' })
    fireEvent.click(await screen.findByRole('button', { name: 'Start listening' }))
    const bar = await screen.findByRole('region', { name: 'Now listening' })
    await waitFor(() => expect(played.at(-1)).toContain(`/files/${PART1}/content`))
    expect(screen.getByRole('button', { name: 'Continue listening' })).toBeInTheDocument()
    fireEvent.click(within(bar).getByRole('button', { name: 'Sleep timer' }))
    fireEvent.click(await screen.findByRole('menuitemradio', { name: 'End of chapter' }))
    const pause = vi.mocked(HTMLMediaElement.prototype.pause)
    pause.mockClear()
    const audio = screen.getByTestId('music-audio') as HTMLAudioElement
    await act(async () => {
      audio.dispatchEvent(new Event('ended'))
    })
    await waitFor(() => expect(pause).toHaveBeenCalled())
    expect(within(bar).getByRole('button', { name: 'Sleep timer' })).toBeInTheDocument()
  })

  it('opens each book at the one address of its AirMeta book, and moves an older address there [spec: books/pages/one-address]', async () => {
    serveBook()
    const asked: string[] = []
    server.use(
      http.get('/api/catalog/books/:key', ({ params }) => {
        asked.push(String(params.key))
        return HttpResponse.json(catalogBook())
      }),
    )
    const { router } = renderApp('/books', { role: 'user' })
    const grid = await screen.findByRole('region', { name: 'Library' })
    expect(within(grid).getByRole('link', { name: /Three-Body/ })).toHaveAttribute('href', path)

    for (const address of ['ol-OL17267881W', 'OL17267881W', '9787536692930', 'douban-2567698']) {
      await act(async () => {
        await router.navigate('/books')
        await router.navigate(`/books/${address}?f=audio`)
      })
      await waitFor(() => expect(router.state.location.pathname).toBe(path))
      expect(router.state.location.search).toBe('?f=audio')
      expect(router.state.historyAction).toBe('REPLACE')
    }
    expect(asked).toEqual(
      expect.arrayContaining(['openlibrary:work:OL17267881W', 'isbn:book:9787536692930', 'doubanbook:book:2567698']),
    )

    for (const address of ['OL17267881W', 'ol-OL17267881W']) {
      await act(() => router.navigate(`/books/${address}/read?file=${EPUB}`))
      await waitFor(() => expect(router.state.location.pathname).toBe(`${path}/read`))
      expect(router.state.location.search).toBe(`?file=${EPUB}`)
    }

    await act(async () => {
      await router.navigate(`/books/${encodeURIComponent(KEY)}`)
    })
    expect(await screen.findByText('Media not found.')).toBeInTheDocument()
  })

  it('opens a book Open Library does not hold at its AirMeta address, from its ISBN, and gets it [spec: books/pages/one-address]', async () => {
    const airmetaKey = 'airmeta:book:01a27b62-3357-7c2e-9e51-4d8f3a2b1c0d'
    const asked: Array<Record<string, unknown>> = []
    const read: string[] = []
    server.use(
      http.get('/api/catalog/books/:key', ({ params }) => {
        read.push(String(params.key))
        return HttpResponse.json({ ...catalogBook(airmetaKey), title: '身体与命运', workKey: null, editions: [] })
      }),
      http.get('/api/catalog/books', () => HttpResponse.json({ items: [], pagination: { page: 1, pageSize: 12 } })),
      http.get('/api/book-library/books/:key', () => HttpResponse.json({ title: 'Not found' }, { status: 404 })),
      http.get('/api/requests', () =>
        HttpResponse.json({ items: [], pagination: { page: 1, pageSize: 20, totalItems: 0 } }),
      ),
      http.post('/api/requests', async ({ request }) => {
        asked.push((await request.json()) as Record<string, unknown>)
        return HttpResponse.json({ id: 'r1' }, { status: 201 })
      }),
    )
    const { router } = renderApp('/books/9787309188189', { role: 'user' })
    await waitFor(() => expect(router.state.location.pathname).toBe('/books/01a27b62-3357-7c2e-9e51-4d8f3a2b1c0d'))
    await screen.findByRole('heading', { level: 1, name: '身体与命运' })
    expect(read).toContain('isbn:book:9787309188189')
    fireEvent.click(await screen.findByRole('button', { name: 'Request' }))
    await waitFor(() => expect(asked).toEqual([{ mediaKey: airmetaKey }]))
  })

  it("lists the library with each book's formats and place, and filters by format [spec: books/pages/library]", async () => {
    serveBook()
    const { router } = renderApp('/books', { role: 'user' })
    const grid = await screen.findByRole('region', { name: 'Library' })
    expect(within(grid).getByText('Ebook · Audiobook · Read 42%')).toBeInTheDocument()
    expect(screen.getByText('1 book')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /^Audiobook/ }))
    await waitFor(() => expect(router.state.location.search).toBe('?format=audiobook'))
    expect(
      within(screen.getByRole('region', { name: 'Library' })).getByText('Ebook · Audiobook · Listened 75%'),
    ).toBeInTheDocument()
    expect(within(grid).queryByRole('link', { name: /Three-Body/ })).not.toBeNull()
  })

  it('redirects to Discover when the books library is empty [spec: library/empty-opens-discover]', async () => {
    server.use(
      http.get('/api/book-library/books', ({ request }) => HttpResponse.json(bookPage([], request))),
      http.get('/api/catalog/books', () => HttpResponse.json({ items: [], pagination: { page: 1, pageSize: 24 } })),
    )
    const { router } = renderApp('/books', { role: 'user' })
    await waitFor(() => expect(router.state.location.pathname).toBe('/books/discover'))
  })
})

it('renders a saved book from the list response with zero details requests', async () => {
  const book = catalogBook()
  const drive = vi.fn(({ request }: { request: Request }) => HttpResponse.json(bookPage([], request)))
  const follows = vi.fn(() => HttpResponse.json(pageOf([])))
  const detail = vi.fn(() => HttpResponse.json(book))
  const list = vi.fn(() =>
    HttpResponse.json(
      paged({
        items: [
          {
            mediaKey: KEY,
            id: null,
            kind: 'book',
            savedAt: '2026-12-04T00:00:00Z',
            watchedAt: null,
            updatedAt: '2026-12-04T00:00:00Z',
            readingCard: {
              kind: 'book',
              title: book.title,
              authors: book.authors,
              authorRefs: book.authorRefs,
              coverUrl: book.coverUrl,
              firstPublishYear: book.firstPublishYear,
            },
          },
        ],
      }),
    ),
  )
  server.use(
    http.get('/api/library/states', list),
    http.get('/api/catalog/books/:key', detail),
    http.get('/api/book-library/books', drive),
    http.get('/api/subscriptions', follows),
    http.get('/api/requests', () => HttpResponse.json({ items: [], pagination: { totalItems: 0 } })),
  )
  renderApp('/books/saved')
  expect(await screen.findByRole('link', { name: book.title })).toHaveAttribute('href', path)
  expect(list).toHaveBeenCalledTimes(1)
  expect(detail).not.toHaveBeenCalled()
  expect(drive).not.toHaveBeenCalled()
  expect(follows).not.toHaveBeenCalled()
})

function authorFollow(subjectKey: string, title: string, extra: Partial<Subscription> = {}): Subscription {
  return {
    id: `s-${subjectKey}`,
    subject: 'author',
    subjectKey,
    mode: 'auto',
    scope: 'new',
    bookFormats: 'ebook',
    title,
    subtitle: null,
    imageUrl: null,
    newCount: 0,
    createdAt: '2026-12-04T00:00:00Z',
    ...extra,
  }
}
