import { env } from 'cloudflare:test'
import { app } from '@server/app'
import { createDeps } from '@server/composition'
import { refileUnfiledUploads } from '@server/modules/acquisition'
import { issueTorrentResourceRef } from '@server/modules/acquisition/usecases/download-resource-ref'
import { bookWork } from '@server/test-support/composed-books'
import type { IndexerSearchItem } from '@shared/types/acquisition'
import type { BookProgress, LibraryBook, LibraryBookDetails } from '@shared/types/library'
import type { RequestSummary } from '@shared/types/requests'
import type { BookAnnotation } from '@shared/types/shelf'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { connectNode } from './node-session'
import { describeRequests } from './request-rows'
import { sessionCookie, sessionInsert } from './sessions'

const CREDENTIALS_SECRET = '0123456789abcdef0123456789abcdef'
const RESOURCE_REF_SECRET = 'fedcba9876543210fedcba9876543210'
const MOCK_S3_ORIGIN = 'https://s3.book-index.test'
const BOOK_ID = 'ol-OL17267881W'
const BOOK_KEY = `airmeta:book:${BOOK_ID}`
const LACKING_ID = 'am-7f1c2a4e-9b3d-4c5a-8e6f-0a1b2c3d4e5f'
const LACKING_KEY = `airmeta:book:${LACKING_ID}`
const DOUBAN_ONLY_ID = '01a27b62-3357-7afc-a8f4-40381b5ded59'
const DOUBAN_ONLY_KEY = `airmeta:book:${DOUBAN_ONLY_ID}`
const JIANG_ID = '01a29bea-7650-7200-9694-f2b53cdfee8a'
const JIANG_KEY = `airmeta:book:${JIANG_ID}`

const testEnv = {
  ...env,
  connectorCredentialsSecret: CREDENTIALS_SECRET,
  downloadResourceRefSecret: RESOURCE_REF_SECRET,
}

afterEach(() => vi.unstubAllGlobals())

function apiFetch(path: string, init?: RequestInit & { cookie?: string }) {
  const headers = new Headers(init?.headers)
  if (init?.body && !headers.has('content-type')) headers.set('content-type', 'application/json')
  if (init?.cookie) headers.set('cookie', init.cookie)
  return app.fetch(new Request(`https://app.test${path}`, { ...init, headers, redirect: 'manual' }), testEnv)
}

async function signIn(label: string, role: 'admin' | 'user') {
  const userId = crypto.randomUUID()
  const token = crypto.randomUUID()
  const _now = new Date().toISOString()
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO users
        (id, name, email, role, disabled, created_at, updated_at)
       VALUES (?, ?, ?, ?, 0, ?, ?)`,
    ).bind(userId, label, `${label}-${userId}@app.test`, role, Date.now(), Date.now()),
    sessionInsert(env.DB, userId, token),
  ])
  return { userId, cookie: await sessionCookie(token) }
}

function stubUpstreams(bookStatus?: number) {
  const openLibraryRequests: string[] = []
  const originalFetch = globalThis.fetch
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(input, init)
    const url = new URL(request.url)
    if (url.pathname.endsWith('/api/mirrors/providers')) return new Response('down', { status: 503 })
    if (url.pathname.startsWith('/api/book/works/')) {
      if (bookStatus) return new Response(null, { status: bookStatus, headers: { 'Retry-After': '30' } })
      const id = decodeURIComponent(url.pathname.split('/').at(-1) ?? '')
      if (id === LACKING_ID) {
        return Response.json(
          bookWork({
            airmetaId: LACKING_ID,
            work: null,
            requestedId: id,
            title: '身体与命运',
            isbns13: ['9787309188189'],
            authors: [{ airmetaId: null, id: null, name: '王兴' }],
            firstPublishYear: 2025,
          }),
        )
      }
      if (id === DOUBAN_ONLY_ID) {
        return Response.json(
          bookWork({
            airmetaId: DOUBAN_ONLY_ID,
            work: null,
            doubanId: null,
            doubanIds: ['4820710'],
            requestedId: id,
            degraded: true,
            title: '1984',
            originalTitle: 'Nineteen Eighty-Four',
            localizedTitle: null,
            firstPublishYear: 2010,
            isbns13: ['9787530210291'],
            identity: { aliases: [`am-${DOUBAN_ONLY_ID}`] },
            authors: [
              {
                airmetaId: '01a27d5f-3a1d-7d8d-8dc8-c31638179336',
                id: null,
                name: '[英] 乔治·奥威尔',
                doubanId: '4512435',
                names: [
                  { value: '[英] 乔治·奥威尔', locale: 'zh', primary: true },
                  { value: 'George Orwell', locale: null, primary: true },
                ],
              },
            ],
          }),
        )
      }
      if (id === JIANG_ID) {
        return Response.json(
          bookWork({
            airmetaId: JIANG_ID,
            work: 'OL19369122W',
            doubanIds: [],
            requestedId: id,
            title: 'Jiang cheng =',
            firstPublishYear: 2012,
            isbns13: ['9787532756728'],
            degraded: true,
            degradedSources: ['doubanbook'],
            authors: [
              {
                airmetaId: null,
                id: null,
                name: 'Peter Hessler',
                names: [
                  { value: 'Peter Hessler', locale: null, primary: true },
                  { value: 'Hessler, Peter, 1969-', locale: null, primary: false },
                ],
              },
            ],
          }),
        )
      }
      if (id === BOOK_ID) {
        return Response.json(
          bookWork({
            airmetaId: BOOK_ID,
            work: 'OL17267881W',
            requestedId: id,
            title: 'The Three-Body Problem',
            authors: [{ airmetaId: 'ol-OL7313085A', id: 'OL7313085A', name: 'Liu Cixin' }],
            firstPublishYear: 2008,
            subjects: ['Science fiction', 'Fiction'],
          }),
        )
      }
      return new Response('not found', { status: 404 })
    }
    if (url.hostname.includes('openlibrary')) openLibraryRequests.push(url.pathname)
    if (url.origin !== MOCK_S3_ORIGIN) return originalFetch(input, init)
    if (request.method === 'POST' && url.searchParams.has('uploads')) {
      return new Response(
        `<InitiateMultipartUploadResult><UploadId>up-${crypto.randomUUID()}</UploadId></InitiateMultipartUploadResult>`,
      )
    }
    if (request.method === 'PUT' && url.searchParams.has('partNumber')) {
      return new Response(null, { headers: { ETag: `"part-${url.searchParams.get('partNumber')}"` } })
    }
    if (request.method === 'POST' && url.searchParams.has('uploadId')) {
      return new Response(
        '<CompleteMultipartUploadResult><ETag>&quot;done&quot;</ETag></CompleteMultipartUploadResult>',
      )
    }
    if (request.method === 'HEAD') return new Response(null, { headers: { 'Content-Length': '6' } })
    if (request.method === 'GET' && url.pathname.includes('/Ebooks/')) {
      return new Response('EPUB', {
        status: 206,
        headers: { 'Content-Type': 'application/octet-stream', 'Content-Range': 'bytes 0-3/6', 'Content-Length': '4' },
      })
    }
    return new Response('Unhandled mock S3 route', { status: 404 })
  })
  return { openLibraryRequests }
}

function nextWsMessage(ws: WebSocket): Promise<string> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Timed out waiting for WebSocket message')), 10_000)
    ws.addEventListener(
      'message',
      (event) => {
        clearTimeout(timer)
        resolve(typeof event.data === 'string' ? event.data : new TextDecoder().decode(event.data as ArrayBuffer))
      },
      { once: true },
    )
  })
}

async function configureInstance() {
  const admin = await signIn('book-admin', 'admin')
  const storageRes = await apiFetch('/api/storages', {
    method: 'POST',
    cookie: admin.cookie,
    body: JSON.stringify({
      name: 'Books S3',
      kind: 's3',
      endpoint: MOCK_S3_ORIGIN,
      bucket: 'media',
      prefix: 'library',
      isDefault: true,
      credentials: { accessKeyId: 'AKIA_BOOKS', secretAccessKey: 'SECRET_BOOKS' },
    }),
  })
  expect(storageRes.status).toBe(201)
  const storage = (await storageRes.json()) as { id: string }
  const downloaderRes = await apiFetch('/api/downloaders', {
    method: 'POST',
    cookie: admin.cookie,
    body: JSON.stringify({ description: 'Agent', kind: 'agent', credentials: {}, options: {}, enabled: true }),
  })
  expect(downloaderRes.status).toBe(201)
  const downloader = (await downloaderRes.json()) as { id: string }
  const wsRes = await connectNode(apiFetch, admin.cookie, downloader.id)
  expect(wsRes.status).toBe(101)
  const ws = wsRes.webSocket as WebSocket
  ws.accept()
  const welcome = nextWsMessage(ws)
  ws.send(JSON.stringify({ type: 'worker.hello', agentVersion: '2.0.0' }))
  await welcome
  return { admin, storage, downloader, ws }
}

async function archiveBook(
  instance: Awaited<ReturnType<typeof configureInstance>>,
  member: Awaited<ReturnType<typeof signIn>>,
  bookFormat: 'ebook' | 'audiobook',
  release: { title: string; hash: string; files: string[] },
  mediaKey = BOOK_KEY,
) {
  const asked = await apiFetch('/api/requests', {
    method: 'POST',
    cookie: member.cookie,
    body: JSON.stringify(bookFormat === 'audiobook' ? { mediaKey, bookFormat } : { mediaKey }),
  })
  expect(asked.status).toBe(201)
  const request = (await asked.json()) as RequestSummary
  expect(request.bookFormat).toBe(bookFormat === 'audiobook' ? 'audiobook' : null)
  const { cookie } = instance.admin
  expect((await apiFetch(`/api/requests/${request.id}/approval`, { method: 'PUT', cookie })).status).toBe(200)
  const assigned = nextWsMessage(instance.ws)
  const ref = await issueTorrentResourceRef(RESOURCE_REF_SECRET, instance.admin.userId, mediaKey, {
    title: release.title,
    magnetUrl: `magnet:?xt=urn:btih:${release.hash}`,
    downloadTarget: bookFormat,
  } as IndexerSearchItem)
  const picked = await apiFetch('/api/downloads', {
    method: 'POST',
    cookie,
    headers: { 'Idempotency-Key': crypto.randomUUID() },
    body: JSON.stringify({ resourceRef: ref.resourceRef, storageId: instance.storage.id, requestId: request.id }),
  })
  expect(picked.status).toBe(201)
  const assignment = JSON.parse(await assigned) as { downloadId: string; uploadToken: string }
  const downloadId = assignment.downloadId
  instance.ws.send(JSON.stringify({ type: 'task.metadata', downloadId, infoHash: release.hash, totalBytes: 12 }))
  const auth = { Authorization: `Bearer ${assignment.uploadToken}` }
  const res = await apiFetch(`/api/downloads/${downloadId}/manifest`, {
    method: 'PUT',
    headers: auth,
    body: JSON.stringify({ files: release.files.map((path, i) => ({ path, sizeBytes: 6, fileIdx: i })) }),
  })
  expect(res.status).toBe(200)
  const manifest = (await res.json()) as {
    files: Array<{ sourcePath: string; upload: { id: string; objectKey: string; parts: Array<{ url: string }> } }>
  }
  for (const { upload } of manifest.files) {
    const part = await fetch(upload.parts[0].url, { method: 'PUT', body: 'abcdef' })
    const completion = await apiFetch(`/api/downloads/${downloadId}/uploads/${upload.id}/completion`, {
      method: 'PUT',
      headers: auth,
      body: JSON.stringify({ parts: [{ partNumber: 1, etag: part.headers.get('ETag') }] }),
    })
    expect(completion.status).toBe(201)
  }
  return { requestId: request.id, downloadId, objectKeys: manifest.files.map((file) => file.upload.objectKey) }
}

async function read<T>(cookie: string, path: string): Promise<T> {
  const res = await apiFetch(path, { cookie })
  expect(res.status).toBe(200)
  return (await res.json()) as T
}

function saveProgress(cookie: string, format: string, body: Record<string, unknown>) {
  return apiFetch(`/api/book-library/books/${encodeURIComponent(BOOK_KEY)}/progress/${format}`, {
    method: 'PUT',
    cookie,
    body: JSON.stringify(body),
  })
}

describe('book library', { timeout: 30_000 }, () => {
  const metadataProblems = [
    {
      status: 404,
      code: 'not-found',
      detail: 'This Open Library work does not exist.',
      problem: 'request-item-unknown',
    },
    { status: 503, code: 'provider-unavailable', detail: 'Open Library is disabled.', problem: 'request-source-off' },
  ]
  const unknownBook = 'airmeta:book:ol-OL999999999W'

  function stubMetadataProblem({ status, code, detail }: (typeof metadataProblems)[number]) {
    vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
      const { pathname } = new URL(input instanceof Request ? input.url : String(input))
      if (pathname !== '/api/book/works/ol-OL999999999W') throw new Error(`Unexpected upstream path: ${pathname}`)
      return Response.json({ type: `https://airmeta.app.test/problems/${code}`, detail }, { status })
    })
  }

  it.each(metadataProblems)('reports $problem in Requests and lets the requester withdraw it', async (failure) => {
    const { userId, cookie } = await signIn('book-requester', 'user')
    stubMetadataProblem(failure)

    const created = await apiFetch('/api/requests', {
      method: 'POST',
      cookie,
      body: JSON.stringify({ mediaKey: unknownBook }),
    })
    expect(created.status).toBe(201)
    const { id } = (await created.json()) as RequestSummary
    await describeRequests(testEnv)
    const reason = failure.status === 404 ? failure.detail : expect.stringContaining('Settings › Metadata')
    const rejected = await apiFetch(`/api/requests?status=rejected&requestedByUserId=${userId}`, { cookie })
    expect(await rejected.json()).toMatchObject({
      items: [
        {
          id,
          stage: 'rejected',
          mediaKey: unknownBook,
          title: unknownBook,
          fulfilmentMessage: failure.problem,
          rejectionReason: reason,
          nextSearchAt: null,
        },
      ],
    })
    expect((await apiFetch(`/api/requests/${id}`, { method: 'DELETE', cookie })).status).toBe(204)
    expect((await apiFetch(`/api/requests/${id}`, { cookie })).status).toBe(404)
  })

  it.each(
    metadataProblems,
  )('reports $problem on the book page [spec: metadata/item-source-errors]', async (failure) => {
    const { cookie } = await signIn('book-detail', 'user')
    stubMetadataProblem(failure)
    const page = await apiFetch(`/api/catalog/books/${encodeURIComponent(unknownBook)}`, { cookie })
    expect(page.status).toBe(failure.status === 404 ? 404 : 502)
    expect(await page.json()).toMatchObject({
      type: `https://app.test/problems/${failure.problem}`,
      detail: failure.status === 404 ? failure.detail : expect.stringContaining('Settings › Metadata'),
    })
  })

  it('reports AirMeta throttling as metadata-busy', async () => {
    stubUpstreams(429)
    const reader = await signIn('book-busy', 'user')
    const response = await apiFetch(`/api/catalog/books/${encodeURIComponent(BOOK_KEY)}`, { cookie: reader.cookie })
    expect(response.status).toBe(503)
    expect(response.headers.get('Retry-After')).toBe('30')
    expect(await response.json()).toMatchObject({ type: 'https://app.test/problems/metadata-busy' })
  })

  it('holds a book as an ebook and an audiobook, each with its own progress', async () => {
    stubUpstreams()
    const instance = await configureInstance()
    const reader = await signIn('book-reader', 'user')
    const ebook = await archiveBook(instance, reader, 'ebook', {
      title: 'Liu Cixin - The Three-Body Problem (2014) EPUB PDF',
      hash: '4444444444444444444444444444444444444444',
      files: [
        'Liu Cixin/The Three-Body Problem.epub',
        'Liu Cixin/The Three-Body Problem.pdf',
        'Liu Cixin/cover.jpg',
        'Liu Cixin/Dungeon Crawler Carl by Matt Dinniman.epub',
      ],
    })
    expect(ebook.objectKeys).toEqual([
      'library/Ebooks/Liu Cixin/The Three-Body Problem - Liu Cixin (2008).epub',
      'library/Ebooks/Liu Cixin/The Three-Body Problem - Liu Cixin (2008).pdf',
    ])
    const audiobook = await archiveBook(instance, reader, 'audiobook', {
      title: 'Liu Cixin - The Three-Body Problem [Audiobook MP3]',
      hash: '5555555555555555555555555555555555555555',
      files: [
        'Liu Cixin/The Three-Body Problem/Chapter 02.mp3',
        'Liu Cixin/The Three-Body Problem/Chapter 01.mp3',
        'TBP/book.epub',
      ],
    })
    expect(audiobook.objectKeys).toEqual([
      'library/Audiobooks/Liu Cixin/The Three-Body Problem (2008)/Chapter 01.mp3',
      'library/Audiobooks/Liu Cixin/The Three-Body Problem (2008)/Chapter 02.mp3',
    ])
    for (const id of [ebook.requestId, audiobook.requestId]) {
      expect((await read<{ status: string }>(reader.cookie, `/api/requests/${id}`)).status).toBe('completed')
    }

    const books = await read<{ items: LibraryBook[] }>(reader.cookie, '/api/book-library/books')
    expect(books.items).toEqual([
      expect.objectContaining({
        mediaKey: BOOK_KEY,
        title: 'The Three-Body Problem',
        authors: ['Liu Cixin'],
        firstPublishYear: 2008,
        subjects: ['Science fiction', 'Fiction'],
        formats: ['ebook', 'audiobook'],
        progress: [],
      }),
    ])
    const path = `/api/book-library/books/${encodeURIComponent(BOOK_KEY)}`
    const details = await read<LibraryBookDetails>(reader.cookie, path)
    expect(details.files.map((file) => [file.format, file.fileFormat, file.title])).toEqual([
      ['ebook', 'epub', 'The Three-Body Problem'],
      ['ebook', 'pdf', 'The Three-Body Problem'],
      ['audiobook', 'mp3', 'Chapter 01'],
      ['audiobook', 'mp3', 'Chapter 02'],
    ])
    const [epub, , part1, part2] = details.files

    const cfi = 'epubcfi(/6/14!/4/2/10/2:0)'
    const reading = await saveProgress(reader.cookie, 'ebook', {
      fileId: epub.id,
      location: cfi,
      fraction: 0.42,
      chapter: 'Chapter 17',
    })
    expect(reading.status).toBe(200)
    expect(
      (
        await saveProgress(reader.cookie, 'audiobook', {
          fileId: part2.id,
          location: '760.5',
          fraction: 0.38,
          chapter: 'Three Body',
        })
      ).status,
    ).toBe(200)
    expect(
      (await saveProgress(reader.cookie, 'audiobook', { fileId: epub.id, location: '1', fraction: 0.1 })).status,
    ).toBe(409)
    const progress = (await read<LibraryBookDetails>(reader.cookie, path)).book.progress
    expect(progress.map(({ updatedAt, ...rest }) => rest).sort((a, b) => a.format.localeCompare(b.format))).toEqual<
      Array<Omit<BookProgress, 'updatedAt'>>
    >([
      { format: 'audiobook', fileId: part2.id, location: '760.5', fraction: 0.38, chapter: 'Three Body' },
      { format: 'ebook', fileId: epub.id, location: cfi, fraction: 0.42, chapter: 'Chapter 17' },
    ])
    const other = await signIn('book-other', 'user')
    expect((await read<LibraryBookDetails>(other.cookie, path)).book.progress).toEqual([])

    const content = await apiFetch(new URL(part1.contentUrl).pathname, { cookie: reader.cookie })
    expect(content.status).toBe(302)
    expect(content.headers.get('location')).toContain(`${MOCK_S3_ORIGIN}/media/library/Audiobooks/`)
    const download = await apiFetch(`${new URL(epub.contentUrl).pathname}?download=1`, { cookie: reader.cookie })
    expect(download.status).toBe(302)
    expect(download.headers.get('location')).toContain(`${MOCK_S3_ORIGIN}/media/library/Ebooks/`)
    const inBrowser = await apiFetch(new URL(epub.contentUrl).pathname, {
      cookie: reader.cookie,
      headers: { Range: 'bytes=0-3' },
    })
    expect(inBrowser.status).toBe(206)
    expect(inBrowser.headers.get('content-type')).toBe('application/epub+zip')
    expect(inBrowser.headers.get('content-range')).toBe('bytes 0-3/6')
    expect(await inBrowser.text()).toBe('EPUB')
    expect(epub.downloadUrl).toBe(`https://app.test/api/book-library/files/${epub.id}/content?download=1`)

    expect((await apiFetch('/api/book-library/books')).status).toBe(401)
    const missing = await apiFetch(`/api/book-library/books/${encodeURIComponent('airmeta:book:ol-OL1W')}`, {
      cookie: reader.cookie,
    })
    expect(missing.status).toBe(404)
    instance.ws.close(1000, 'done')
  })

  it("keeps each member's highlights and notes on an ebook file to themselves [spec: books/reading/annotations-private]", async () => {
    stubUpstreams()
    const instance = await configureInstance()
    const reader = await signIn('book-annotator', 'user')
    await archiveBook(instance, reader, 'ebook', {
      title: 'Liu Cixin - The Three-Body Problem (2014) EPUB',
      hash: '6666666666666666666666666666666666666666',
      files: ['Liu Cixin/The Three-Body Problem.epub'],
    })
    const details = await read<LibraryBookDetails>(
      reader.cookie,
      `/api/book-library/books/${encodeURIComponent(BOOK_KEY)}`,
    )
    const epub = details.files[0]
    const annotations = `/api/book-library/files/${epub.id}/annotations`
    const created = await apiFetch(annotations, {
      method: 'POST',
      cookie: reader.cookie,
      body: JSON.stringify({
        location: 'epubcfi(/6/14!/4/2/10,/2:0,/2:24)',
        quote: 'The universe is a dark forest.',
        color: 'yellow',
        chapter: 'Chapter 17',
      }),
    })
    expect(created.status).toBe(201)
    const highlight = (await created.json()) as BookAnnotation
    expect(created.headers.get('location')).toBe(`https://app.test${annotations}/${highlight.id}`)
    const readHighlight = await apiFetch(`${annotations}/${highlight.id}`, { cookie: reader.cookie })
    expect(readHighlight.status).toBe(200)
    expect(await readHighlight.json()).toEqual(highlight)
    expect(highlight).toMatchObject({ fileId: epub.id, color: 'yellow', note: null, chapter: 'Chapter 17' })

    const patch = (body: unknown, type = 'application/merge-patch+json') =>
      apiFetch(`${annotations}/${highlight.id}`, {
        method: 'PATCH',
        cookie: reader.cookie,
        headers: { 'content-type': type },
        body: JSON.stringify(body),
      })
    expect((await patch({ note: 'Fermi paradox' }, 'application/json')).status).toBe(415)
    const noted = await patch({ note: '  Fermi paradox  ', color: 'blue' })
    expect(noted.status).toBe(200)
    expect(await noted.json()).toMatchObject({ note: 'Fermi paradox', color: 'blue', quote: highlight.quote })
    expect((await patch({ color: 'orange' })).status).toBe(422)

    expect((await read<{ items: BookAnnotation[] }>(reader.cookie, annotations)).items).toEqual([
      expect.objectContaining({ id: highlight.id, note: 'Fermi paradox', color: 'blue' }),
    ])
    const second = (await (
      await apiFetch(annotations, {
        method: 'POST',
        cookie: reader.cookie,
        body: JSON.stringify({ location: 'epubcfi(/6/16!/4/2/2,/1:0,/1:9)', quote: 'Wallfacer', color: 'green' }),
      })
    ).json()) as BookAnnotation
    const paged = await apiFetch(`${annotations}?page=2&pageSize=1`, { cookie: reader.cookie })
    expect(paged.headers.get('Link')).toContain('page=1&pageSize=1>; rel="prev"')
    expect(paged.headers.get('Link')).not.toContain('rel="next"')
    expect(await paged.json()).toMatchObject({
      items: [expect.objectContaining({ id: expect.any(String) })],
      pagination: { page: 2, pageSize: 1, totalItems: 2, totalPages: 2 },
    })
    expect((await apiFetch(`${annotations}/${second.id}`, { method: 'DELETE', cookie: reader.cookie })).status).toBe(
      204,
    )

    const other = await signIn('book-annotator-other', 'user')
    expect((await read<{ items: BookAnnotation[] }>(other.cookie, annotations)).items).toEqual([])
    expect((await apiFetch(`${annotations}/${highlight.id}`, { method: 'DELETE', cookie: other.cookie })).status).toBe(
      404,
    )

    expect((await apiFetch(`${annotations}/${highlight.id}`, { method: 'DELETE', cookie: reader.cookie })).status).toBe(
      204,
    )
    expect((await read<{ items: BookAnnotation[] }>(reader.cookie, annotations)).items).toEqual([])
    expect((await apiFetch(`${annotations}/${highlight.id}`, { method: 'DELETE', cookie: reader.cookie })).status).toBe(
      404,
    )
    const unknownFile = `/api/book-library/files/${crypto.randomUUID().replaceAll('-', '')}/annotations`
    expect((await apiFetch(unknownFile, { cookie: reader.cookie })).status).toBe(404)
    expect((await apiFetch(annotations)).status).toBe(401)
    instance.ws.close(1000, 'done')
  })

  it('archives, files and shows a Douban-only book AirMeta answers degraded [spec: books/filing/douban-only-filed]', async () => {
    stubUpstreams()
    const instance = await configureInstance()
    const reader = await signIn('book-douban-only', 'user')
    const ebook = await archiveBook(
      instance,
      reader,
      'ebook',
      {
        title: '乔治·奥威尔 - 1984 EPUB',
        hash: '8888888888888888888888888888888888888888',
        files: ['1984 - 乔治·奥威尔.epub', '动物农场 - 乔治·奥威尔.epub'],
      },
      DOUBAN_ONLY_KEY,
    )
    expect(ebook.objectKeys).toEqual(['library/Ebooks/乔治·奥威尔/1984 - 乔治·奥威尔 (2010).epub'])
    expect((await read<{ status: string }>(reader.cookie, `/api/requests/${ebook.requestId}`)).status).toBe('completed')
    const books = await read<{ items: LibraryBook[] }>(reader.cookie, '/api/book-library/books')
    expect(books.items).toContainEqual(
      expect.objectContaining({ mediaKey: DOUBAN_ONLY_KEY, title: '1984', formats: ['ebook'] }),
    )
    const details = await read<LibraryBookDetails>(
      reader.cookie,
      `/api/book-library/books/${encodeURIComponent(DOUBAN_ONLY_KEY)}`,
    )
    expect(details.files).toHaveLength(1)
    expect(details.files[0]).toMatchObject({ fileFormat: 'epub' })
    instance.ws.close(1000, 'done')
  })

  it('archives, files and shows a book Open Library holds while another source has nothing on it [spec: books/filing/degraded-open-library-filed]', async () => {
    stubUpstreams()
    const instance = await configureInstance()
    const reader = await signIn('book-degraded-openlibrary', 'user')
    const ebook = await archiveBook(
      instance,
      reader,
      'ebook',
      {
        title: 'Peter Hessler - Jiang cheng EPUB',
        hash: '9999999999999999999999999999999999999999',
        files: ['Jiang cheng - Peter Hessler.epub', 'Oracle Bones - Peter Hessler.epub'],
      },
      JIANG_KEY,
    )
    expect(ebook.objectKeys).toEqual(['library/Ebooks/Peter Hessler/Jiang cheng = - Peter Hessler (2012).epub'])
    expect((await read<{ status: string }>(reader.cookie, `/api/requests/${ebook.requestId}`)).status).toBe('completed')
    const books = await read<{ items: LibraryBook[] }>(reader.cookie, '/api/book-library/books')
    expect(books.items).toContainEqual(
      expect.objectContaining({ mediaKey: JIANG_KEY, title: 'Jiang cheng =', formats: ['ebook'] }),
    )
    const details = await read<LibraryBookDetails>(
      reader.cookie,
      `/api/book-library/books/${encodeURIComponent(JIANG_KEY)}`,
    )
    expect(details.files).toHaveLength(1)
    expect(details.files[0]).toMatchObject({ fileFormat: 'epub' })
    instance.ws.close(1000, 'done')
  })

  it('archives, files and shows a book whose release folder names several formats', async () => {
    stubUpstreams()
    const instance = await configureInstance()
    const reader = await signIn('book-multi-format', 'user')
    const folder = 'Liu Cixin - The Three-Body Problem [2008] [EPUB-MOBI-PDF]'
    const ebook = await archiveBook(
      instance,
      reader,
      'ebook',
      {
        title: folder,
        hash: '1212121212121212121212121212121212121212',
        files: [
          `${folder}/The Three-Body Problem.epub`,
          `${folder}/The Three-Body Problem.mobi`,
          `${folder}/The Three-Body Problem.pdf`,
          `${folder}/Ball Lightning.epub`,
        ],
      },
      BOOK_KEY,
    )
    expect(ebook.objectKeys).toEqual([
      'library/Ebooks/Liu Cixin/The Three-Body Problem - Liu Cixin (2008).epub',
      'library/Ebooks/Liu Cixin/The Three-Body Problem - Liu Cixin (2008).mobi',
      'library/Ebooks/Liu Cixin/The Three-Body Problem - Liu Cixin (2008).pdf',
    ])
    expect((await read<{ status: string }>(reader.cookie, `/api/requests/${ebook.requestId}`)).status).toBe('completed')
    const details = await read<LibraryBookDetails>(
      reader.cookie,
      `/api/book-library/books/${encodeURIComponent(BOOK_KEY)}`,
    )
    expect(details.files.map((file) => [file.fileFormat, file.title])).toEqual([
      ['epub', 'The Three-Body Problem'],
      ['mobi', 'The Three-Body Problem'],
      ['pdf', 'The Three-Body Problem'],
    ])
    instance.ws.close(1000, 'done')
  })

  it('gets, files and reads a book Open Library does not hold under its AirMeta id', async () => {
    const { openLibraryRequests } = stubUpstreams()
    const instance = await configureInstance()
    const reader = await signIn('book-lacking', 'user')
    const page = await read<{ mediaKey: string; title: string }>(
      reader.cookie,
      `/api/catalog/books/${encodeURIComponent(LACKING_KEY)}`,
    )
    expect(page).toMatchObject({ mediaKey: LACKING_KEY, title: '身体与命运' })
    const saved = await apiFetch(`/api/library/items/${encodeURIComponent(LACKING_KEY)}`, {
      method: 'PUT',
      cookie: reader.cookie,
      body: JSON.stringify({ status: 'saved' }),
    })
    expect(saved.status).toBe(200)
    const ebook = await archiveBook(
      instance,
      reader,
      'ebook',
      { title: '王兴 - 身体与命运 EPUB', hash: '7777777777777777777777777777777777777777', files: ['身体与命运.epub'] },
      LACKING_KEY,
    )
    expect(ebook.objectKeys).toEqual(['library/Ebooks/王兴/身体与命运 - 王兴 (2025).epub'])
    const books = await read<{ items: LibraryBook[] }>(reader.cookie, '/api/book-library/books')
    expect(books.items).toContainEqual(
      expect.objectContaining({ mediaKey: LACKING_KEY, title: '身体与命运', formats: ['ebook'] }),
    )
    const path = `/api/book-library/books/${encodeURIComponent(LACKING_KEY)}`
    const [file] = (await read<LibraryBookDetails>(reader.cookie, path)).files
    const progress = await apiFetch(`${path}/progress/ebook`, {
      method: 'PUT',
      cookie: reader.cookie,
      body: JSON.stringify({ fileId: file.id, location: 'epubcfi(/6/2!/4/2:0)', fraction: 0.1 }),
    })
    expect(progress.status).toBe(200)
    expect(openLibraryRequests).toEqual([])
    instance.ws.close(1000, 'done')
  })

  it('files a book request under the work returned for its old link [spec: music/discover/airmeta-identity]', async () => {
    const { cookie } = await signIn('book-alias', 'user')
    const book = '019ff41a-7da6-708f-8b05-44d4d0373684'
    const author = '019ff41a-7da6-708f-8b05-44d4d0373685'
    const mediaKey = `airmeta:book:${book}`
    vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
      const { pathname } = new URL(input instanceof Request ? input.url : String(input))
      const id = pathname.split('/').at(-1)!
      if (pathname === `/api/book/authors/${author}`)
        return Response.json({
          airmetaId: author,
          id: 'OL1A',
          name: 'Frank Herbert',
          alternateNames: [],
          photoUrl: null,
          birthYear: null,
          deathYear: null,
          biography: null,
        })
      if (pathname !== `/api/book/works/${id}` || ![book, BOOK_ID].includes(id))
        return new Response(null, { status: 404 })
      return Response.json(
        bookWork({
          airmetaId: book,
          requestedId: book,
          identity: { aliases: [BOOK_ID] },
          work: 'OL17267881W',
          authors: [{ airmetaId: author, id: 'OL1A', name: 'Frank Herbert' }],
        }),
      )
    })
    for (const key of [BOOK_KEY, mediaKey]) {
      expect(await read(cookie, `/api/catalog/books/${encodeURIComponent(key)}`)).toMatchObject({
        mediaKey,
        authorIds: [author],
        idAliases: [BOOK_ID],
      })
    }
    expect(await read(cookie, `/api/catalog/book-authors/${author}`)).toMatchObject({ id: author })
    const ask = (key: string) =>
      apiFetch('/api/requests', { method: 'POST', cookie, body: JSON.stringify({ mediaKey: key }) })
    const response = await ask(BOOK_KEY)
    expect(response.status).toBe(201)
    const { id } = (await response.json()) as { id: string }
    await describeRequests(testEnv)
    expect(await read(cookie, `/api/requests/${id}`)).toMatchObject({ mediaKey })
    expect((await ask(mediaKey)).status).toBe(409)
  })

  it('refuses a format on anything but a book', async () => {
    const member = await signIn('book-format', 'user')
    const res = await apiFetch('/api/requests', {
      method: 'POST',
      cookie: member.cookie,
      body: JSON.stringify({ mediaKey: 'tmdb:movie:603', bookFormat: 'audiobook' }),
    })
    expect(res.status).toBe(422)
  })

  it('backfills book files whose indexing failed when they were archived', async () => {
    stubUpstreams()
    const instance = await configureInstance()
    const reader = await signIn('book-backfill', 'user')
    const ebook = await archiveBook(instance, reader, 'ebook', {
      title: 'The Three-Body Problem by Liu Cixin EPUB',
      hash: '6666666666666666666666666666666666666666',
      files: ['The Three-Body Problem.epub'],
    })
    for (const key of ebook.objectKeys) {
      await env.DB.prepare('DELETE FROM jf_media_files WHERE remote_path = ?').bind(key).run()
    }
    const result = await refileUnfiledUploads(createDeps(testEnv))
    expect(result.published).toBeGreaterThanOrEqual(1)
    const details = await read<LibraryBookDetails>(
      reader.cookie,
      `/api/book-library/books/${encodeURIComponent(BOOK_KEY)}`,
    )
    expect(details.files.map((file) => file.fileFormat)).toContain('epub')
    instance.ws.close(1000, 'done')
  })
})
