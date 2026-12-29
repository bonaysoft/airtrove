import { DEFAULT_FULFILMENT_RULES } from '@shared/fulfilment-rules'
import type { IngestCapabilities } from '@shared/ingest-plan'
import type { IngestDestinationSummary, ShareReleaseFull, TorrentFull } from '@shared/types/acquisition'
import type { RequestSummary } from '@shared/types/requests'
import type { StorageDirectoryKey } from '@shared/types/storage'
import { fireEvent, screen, waitFor, within } from '@testing-library/react'
import { HttpResponse, http } from 'msw'
import { beforeEach, describe, expect, it } from 'vitest'
import i18n from '@/app/i18n'
import { globalSearchHandler } from '@/test/global-search'
import { server } from '@/test/msw'
import { fileRelease, streamedSearch } from '@/test/releases'
import { renderApp } from '@/test/render-app'

type Role = 'admin' | 'user'

const terminal = new Set(['completed', 'failed', 'canceled'])

function stageOf(item: RequestSummary): RequestSummary['stage'] {
  if (item.status === 'pending' || item.status === 'rejected') return item.status
  if (item.download && !terminal.has(item.download.status)) return 'downloading'
  if (item.status === 'completed') return 'completed'
  if (item.download?.status === 'failed' || item.stage === 'failed') return 'failed'
  return item.fulfilmentMessage ? 'waiting' : 'searching'
}

function serveRequests(initial: RequestSummary[]) {
  const store = initial.map((item) => structuredClone(item))
  const writes: Array<{ method: string; path: string; body: unknown }> = []
  const viewer = { id: 'user-1', role: 'user' as Role }
  const present = (item: RequestSummary) => ({ ...item, stage: stageOf(item) })
  server.use(
    http.get('/api/requests', ({ request }) => {
      const url = new URL(request.url)
      const status = url.searchParams.get('status')
      const group = url.searchParams.get('group')
      const requestedBy = url.searchParams.get('requestedByUserId')
      const pageSize = Number(url.searchParams.get('pageSize') ?? 20)
      const items = store.filter(
        (item) =>
          (viewer.role === 'admin' || item.requester.id === viewer.id) &&
          (!requestedBy || item.requester.id === requestedBy) &&
          (!status || item.status === status) &&
          (group !== 'active' || item.status === 'pending' || item.status === 'approved') &&
          (group !== 'attention' || ['waiting', 'failed'].includes(stageOf(item))),
      )
      const scoped = store.filter(
        (item) =>
          (viewer.role === 'admin' || item.requester.id === viewer.id) &&
          (!requestedBy || item.requester.id === requestedBy),
      )
      const countOf = (filter: (item: RequestSummary) => boolean) => scoped.filter(filter).length
      return HttpResponse.json({
        items: items.slice(0, pageSize).map(present),
        pagination: { page: 1, pageSize, totalItems: items.length, totalPages: 1 },
        counts: {
          active: countOf((item) => item.status === 'pending' || item.status === 'approved'),
          completed: countOf((item) => item.status === 'completed'),
          rejected: countOf((item) => item.status === 'rejected'),
          pending: countOf((item) => item.status === 'pending'),
          attention: countOf((item) => ['waiting', 'failed'].includes(stageOf(item))),
        },
      })
    }),
    http.post('/api/requests', async ({ request }) => {
      const body = (await request.json()) as { mediaKey: string; seasonNumber?: number }
      writes.push({ method: 'POST', path: '/api/requests', body })
      const open = store.some(
        (item) =>
          item.requester.id === viewer.id &&
          item.mediaKey === body.mediaKey &&
          (item.status === 'pending' || item.status === 'approved'),
      )
      if (open) {
        return HttpResponse.json(
          { type: 'https://app.test/problems/request-already-open', title: 'Open', status: 409 },
          { status: 409, headers: { 'content-type': 'application/problem+json' } },
        )
      }
      const created = requestFixture({
        id: `request-${store.length + 1}`,
        mediaKey: body.mediaKey,
        title: 'Dune: Part Two',
        requester: { id: viewer.id, name: 'Test User' },
      })
      store.unshift(created)
      return HttpResponse.json(present(created), { status: 201 })
    }),
    http.put('/api/requests/:id/approval', ({ params }) => {
      writes.push({ method: 'PUT', path: `/api/requests/${params.id}/approval`, body: null })
      const item = store.find((candidate) => candidate.id === params.id)
      if (!item) return new HttpResponse(null, { status: 404 })
      item.status = 'approved'
      return HttpResponse.json(present(item))
    }),
    http.put('/api/requests/:id/rejection', async ({ params, request }) => {
      const body = (await request.json()) as { reason?: string }
      writes.push({ method: 'PUT', path: `/api/requests/${params.id}/rejection`, body })
      const item = store.find((candidate) => candidate.id === params.id)
      if (!item) return new HttpResponse(null, { status: 404 })
      item.status = 'rejected'
      item.rejectionReason = body.reason ?? null
      return HttpResponse.json(present(item))
    }),
    http.delete('/api/requests/:id/fulfilment', ({ params }) => {
      writes.push({ method: 'DELETE', path: `/api/requests/${params.id}/fulfilment`, body: null })
      const item = store.find((candidate) => candidate.id === params.id)
      if (!item) return new HttpResponse(null, { status: 404 })
      return new HttpResponse(null, { status: 204 })
    }),
    http.delete('/api/requests/:id', ({ params }) => {
      writes.push({ method: 'DELETE', path: `/api/requests/${params.id}`, body: null })
      const index = store.findIndex((candidate) => candidate.id === params.id)
      if (index === -1) return new HttpResponse(null, { status: 404 })
      store.splice(index, 1)
      return new HttpResponse(null, { status: 204 })
    }),
  )
  return {
    writes,
    as(role: Role) {
      viewer.role = role
      viewer.id = `${role}-1`
    },
  }
}

function requestFixture(overrides: Partial<RequestSummary>): RequestSummary {
  return {
    id: 'request-x',
    mediaKey: 'tmdb:movie:1',
    kind: 'movie',
    seasonNumber: null,
    bookFormat: null,
    subscriptionId: null,
    title: 'A film',
    year: '2026',
    imageUrl: null,
    status: 'pending',
    stage: 'pending',
    rejectionReason: null,
    requester: { id: 'user-1', name: 'Test User' },
    download: null,
    fulfilmentMessage: null,
    fulfilmentDetail: null,
    nextSearchAt: null,
    nextAirDate: null,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    ...overrides,
  }
}

const STORAGE_ID = '90000000-0000-4000-8000-000000000001'
const pickedRef = 'torrent-ref:v1:zone-of-interest'

function torrent(id: string, title: string, size: number, seeders: number): TorrentFull {
  return {
    id,
    downloadTarget: null,
    title,
    fileName: null,
    indexer: 'Knaben',
    size,
    quality: {
      resolution: title.includes('2160p') ? '2160p' : '1080p',
      source: 'unknown',
      codec: null,
      hdr: null,
      audio: null,
      tier: 'unknown',
      warnings: [],
    },
    availability: { tier: 'unknown' },
    seeders,
    leechers: 10,
    files: 1,
    publishDate: null,
    links: { self: `/api/torrents/${id}` },
    sourceType: 'torrent_url',
    infoUrl: null,
    categories: [],
    categoryIds: [],
    indexerFlags: [],
    imdbId: null,
    tmdbId: null,
    tvdbId: null,
    resourceRef: pickedRef,
    resourceRefExpiresAt: '2099-01-01T00:00:00.000Z',
  }
}

const zoneOfInterestReleases = [
  torrent(
    'release-remux',
    'The.Zone.of.Interest.2023.2160p.UHD.BluRay.REMUX.HDR.HEVC.TrueHD.Atmos-FGT',
    58_200_000_000,
    212,
  ),
  torrent('release-web', 'The.Zone.of.Interest.2023.1080p.WEB-DL.AAC.H.264', 3_200_000_000, 1204),
]

function storage() {
  return { id: STORAGE_ID, name: 'Downloads', kind: 's3', isDefault: true, isEnabled: true, healthStatus: 'online' }
}

const UC_ID = '90000000-0000-4000-8000-000000000002'
const ALIYUN_ID = '90000000-0000-4000-8000-000000000003'
const TIANYI_ID = '90000000-0000-4000-8000-000000000004'
const noShares = { transfersShares: false, instantSources: [] }

function destination(
  storageId: string,
  name: string,
  kind: string,
  isDefault: boolean,
  capabilities: Omit<IngestCapabilities, 'storageKind'>,
  automaticFor: StorageDirectoryKey[] = [],
): IngestDestinationSummary {
  return { storageId, name, kind, isDefault, automaticFor, capabilities: { storageKind: kind, ...capabilities } }
}

function share(id: string, title: string, provider: string): ShareReleaseFull {
  return {
    ...torrent(id, title, 4_000_000_000, 0),
    seeders: null,
    leechers: null,
    sourceType: 'share',
    provider,
    shareUrl: `https://drive.example/s/${id}`,
    passcode: null,
  }
}

function card(element: HTMLElement): HTMLElement {
  const found = element.closest('[data-slot="card"]')
  if (!(found instanceof HTMLElement)) throw new Error('The release is not in a card.')
  return found
}

function zoneOfInterestDetails() {
  return {
    ...movieDetails(),
    id: 467244,
    title: 'The Zone of Interest',
    originalTitle: 'The Zone of Interest',
    englishTitle: 'The Zone of Interest',
    releaseYear: '2023',
    rating: 7.4,
    ids: { tmdb: '467244', imdb: null, tvdb: null },
  }
}

const fromUser = requestFixture({ id: 'request-user', title: 'Dune: Prophecy', kind: 'tv', seasonNumber: 2 })
const fromOther = requestFixture({
  id: 'request-other',
  title: 'The Gilded Age',
  requester: { id: 'other-1', name: 'Bob' },
})

beforeEach(() => {
  window.localStorage.clear()
})

describe('requests', () => {
  it.each([
    {
      language: 'en-US',
      unknown: 'This item is not in its source — its id may be stale. The source does not know this work.',
      off: 'This item’s source is turned off. An administrator can turn it on in Settings › Metadata.',
    },
    {
      language: 'zh-CN',
      unknown: '来源中没有这个内容，它的 id 可能已失效。 The source does not know this work.',
      off: '这个内容的来源已关闭，管理员可以在「设置 › 元数据」中开启。',
    },
  ])('shows both automatic rejection reasons in $language on Requests', async ({ language, unknown, off }) => {
    server.use(http.put('/api/account/interface-language', () => new HttpResponse(null, { status: 204 })))
    const unknownKey = 'airmeta:book:ol-OL999999999W'
    const offKey = 'airmeta:book:db-12345'
    const api = serveRequests([
      requestFixture({
        id: 'unknown',
        kind: 'book',
        mediaKey: unknownKey,
        title: unknownKey,
        status: 'rejected',
        fulfilmentMessage: 'request-item-unknown',
        rejectionReason: 'The source does not know this work.',
      }),
      requestFixture({
        id: 'off',
        kind: 'book',
        mediaKey: offKey,
        title: offKey,
        status: 'rejected',
        fulfilmentMessage: 'request-source-off',
        rejectionReason: 'The source is disabled.',
      }),
    ])
    api.as('user')
    localStorage.setItem('language', language)
    await i18n.changeLanguage(language)
    renderApp('/requests?tab=rejected', { role: 'user' })
    expect(await screen.findByText(unknown)).toBeVisible()
    expect(screen.getByText(off)).toBeVisible()
    expect(within(screen.getByRole('listitem', { name: unknownKey })).getByText(unknown)).not.toHaveClass('truncate')
    expect(within(screen.getByRole('listitem', { name: offKey })).getByText(off)).not.toHaveClass('truncate')
  })

  it('a user requests a film from its detail page and from New request; a repeat is refused [spec: requests/create]', async () => {
    const api = serveRequests([])
    api.as('user')
    const searchScopes: string[] = []
    server.use(
      http.get('/api/catalog/movies/:id', () => HttpResponse.json(movieDetails())),
      globalSearchHandler({ media: [movieSummary()] }, (scope) => searchScopes.push(scope)),
    )
    const { router } = renderApp('/movies/693134', { role: 'user' })

    fireEvent.click(await screen.findByRole('button', { name: 'Request' }))
    expect(await screen.findByText('Requested Dune: Part Two')).toBeInTheDocument()
    expect(api.writes).toEqual([{ method: 'POST', path: '/api/requests', body: { mediaKey: 'tmdb:movie:693134' } }])

    await router.navigate('/requests')
    const list = await screen.findByRole('region', { name: 'On the way' })
    const row = within(list).getByRole('listitem', { name: 'Dune: Part Two' })
    expect(within(row).getByText('Awaiting approval')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'New request' }))
    const dialog = await screen.findByRole('dialog', { name: 'Search' })
    fireEvent.change(within(dialog).getByRole('combobox'), { target: { value: 'dune' } })
    const movie = await within(dialog).findByRole('option', { name: /Dune: Part Two/ })
    expect(searchScopes).toEqual(['pick'])
    expect(within(dialog).queryByRole('button', { name: /^People|^Artists/ })).toBeNull()
    fireEvent.click(movie)
    expect(await screen.findByText('This has already been requested. It is waiting to be handled.')).toBeInTheDocument()
    expect(api.writes).toHaveLength(2)
  })

  it('a regular user sees only their own requests without approval actions; administrators see every request [spec: requests/visibility]', async () => {
    const api = serveRequests([fromUser, fromOther])
    api.as('user')
    const view = renderApp('/requests', { role: 'user' })
    const list = await screen.findByRole('region', { name: 'On the way' })
    expect(
      within(list)
        .getAllByRole('listitem')
        .map((item) => item.getAttribute('aria-label')),
    ).toEqual(['Dune: Prophecy'])
    expect(within(list).getByText(/Season 2/)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Approve' })).toBeNull()
    view.unmount()

    api.as('admin')
    renderApp('/admin/requests?tab=all', { role: 'admin' })
    const table = await screen.findByRole('table')
    await waitFor(() =>
      expect(
        within(table)
          .getAllByRole('row')
          .slice(1)
          .map((row) => row.getAttribute('aria-label')),
      ).toEqual(['Dune: Prophecy', 'The Gilded Age']),
    )
    expect(within(table).getAllByRole('button', { name: 'Approve' })).toHaveLength(2)
  })

  it('names the format on a book request row, so an ebook and an audiobook of one book are told apart [spec: requests/my-requests]', async () => {
    const bookKey = 'airmeta:book:01a27b62-3357-7c2e-9e51-4d8f3a2b1c0d'
    const api = serveRequests([
      requestFixture({ id: 'request-ebook', title: 'Dune', kind: 'book', mediaKey: bookKey, bookFormat: 'ebook' }),
      requestFixture({
        id: 'request-audiobook',
        title: 'Dune',
        kind: 'book',
        mediaKey: bookKey,
        bookFormat: 'audiobook',
      }),
      requestFixture({ id: 'request-whole', title: 'Foundation', kind: 'book', mediaKey: bookKey, bookFormat: null }),
    ])
    api.as('user')
    const view = renderApp('/requests', { role: 'user' })

    const books = await screen.findByRole('region', { name: 'Books' })
    const rows = within(books).getAllByRole('listitem', { name: 'Dune' })
    expect(rows).toHaveLength(2)
    expect(rows[0]).toHaveTextContent('Ebook')
    expect(rows[0]).not.toHaveTextContent('Audiobook')
    expect(rows[1]).toHaveTextContent('Audiobook')
    const whole = within(books).getByRole('listitem', { name: 'Foundation' })
    expect(whole).toHaveTextContent('Book')
    expect(whole).not.toHaveTextContent('Ebook')
    expect(whole).not.toHaveTextContent('Audiobook')
    view.unmount()

    api.as('admin')
    renderApp('/admin/requests?tab=all', { role: 'admin' })
    const table = await screen.findByRole('table')
    await waitFor(() =>
      expect(
        within(table)
          .getAllByRole('row')
          .slice(1)
          .map((row) => row.getAttribute('aria-label')),
      ).toEqual(['Dune', 'Dune', 'Foundation']),
    )
    const adminRows = within(table).getAllByRole('row', { name: 'Dune' })
    expect(adminRows).toHaveLength(2)
    expect(adminRows[0]).toHaveTextContent('Ebook')
    expect(adminRows[1]).toHaveTextContent('Audiobook')
    expect(within(table).getByRole('row', { name: 'Foundation' })).not.toHaveTextContent(/Ebook|Audiobook/)
  })

  it('an administrator approves and rejects with a reason; the badge goes down and the requester sees why [spec: requests/approve-reject]', async () => {
    const api = serveRequests([fromUser, requestFixture({ id: 'request-other', title: 'The Gilded Age' })])
    api.as('admin')
    const view = renderApp('/admin/requests', { role: 'admin' })
    const menu = await screen.findByRole('list', { name: 'Main navigation' })
    const requestsLink = () => within(menu).getByRole('link', { name: /^Request approvals/ })
    await waitFor(() => expect(requestsLink()).toHaveTextContent('2'))
    const tabs = screen.getByRole('group', { name: 'Request groups' })
    await waitFor(() => expect(within(tabs).getByRole('button', { name: /Awaiting approval/ })).toHaveTextContent('2'))

    const table = await screen.findByRole('table')
    fireEvent.click(
      within(within(table).getByRole('row', { name: 'Dune: Prophecy' })).getByRole('button', { name: 'Approve' }),
    )
    await waitFor(() => expect(requestsLink()).toHaveTextContent('1'))

    fireEvent.click(
      within(within(table).getByRole('row', { name: 'The Gilded Age' })).getByRole('button', { name: 'Reject' }),
    )
    const dialog = await screen.findByRole('dialog', { name: 'Reject request' })
    fireEvent.change(within(dialog).getByLabelText('Reason'), { target: { value: 'No good release yet' } })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Reject' }))
    await waitFor(() => expect(requestsLink()).toHaveTextContent(/^Request approvals$/))
    expect(api.writes.map((write) => [write.path, write.body])).toEqual([
      ['/api/requests/request-user/approval', null],
      ['/api/requests/request-other/rejection', { reason: 'No good release yet' }],
    ])
    view.unmount()

    api.as('user')
    renderApp('/requests?tab=rejected', { role: 'user' })
    const requesterList = await screen.findByRole('region', { name: 'Not approved' })
    const rejected = within(requesterList).getByRole('listitem', { name: 'The Gilded Age' })
    expect(within(rejected).getByText('Administrator: No good release yet')).toBeInTheDocument()
  })

  it('shows how much of a request’s files is uploaded once the download has finished [spec: requests/upload-progress-shown]', async () => {
    const api = serveRequests([
      requestFixture({
        id: 'request-uploading',
        title: 'Avengers',
        mediaKey: 'tmdb:movie:299534',
        status: 'approved',
        download: {
          id: 'download-1',
          status: 'running',
          stage: 'uploading',
          downloadedBytes: 1000,
          storageUploadedBytes: 400,
          checkedBytes: null,
          totalBytes: 1000,
          downloadBps: 0,
          storageUploadBps: 50,
        },
      }),
    ])
    api.as('user')
    renderApp('/requests', { role: 'user' })

    const card = await screen.findByRole('listitem', { name: 'Avengers' })
    expect(card).toHaveTextContent('Uploading 40%')
    expect(card).toHaveTextContent('400 / 1,000 B · 50 B/s')
    expect(within(card).getByRole('progressbar')).toHaveAttribute('aria-valuenow', '40')
    expect(card).not.toHaveTextContent('100%')
  })

  it('shows how much of a request’s files is checked before its upload [spec: downloads/tasks/progress/check-shown]', async () => {
    const api = serveRequests([
      requestFixture({
        id: 'request-checking',
        title: 'Avengers',
        mediaKey: 'tmdb:movie:299534',
        status: 'approved',
        download: {
          id: 'download-1',
          status: 'running',
          stage: 'downloading',
          downloadedBytes: 1000,
          storageUploadedBytes: 0,
          checkedBytes: 250,
          totalBytes: 1000,
          downloadBps: 0,
          storageUploadBps: 0,
        },
      }),
    ])
    api.as('user')
    renderApp('/requests', { role: 'user' })

    const card = await screen.findByRole('listitem', { name: 'Avengers' })
    expect(card).toHaveTextContent('Checking 25%')
    expect(card).toHaveTextContent('250 / 1,000 B')
    expect(card).not.toHaveTextContent('100%')
  })

  it('groups my requests by where they stand, with progress and Play now while downloading [spec: requests/my-requests]', async () => {
    const api = serveRequests([
      requestFixture({
        id: 'request-downloading',
        title: 'Avengers',
        mediaKey: 'tmdb:movie:299534',
        status: 'approved',
        download: {
          id: 'download-1',
          status: 'running',
          stage: 'downloading',
          downloadedBytes: 640,
          storageUploadedBytes: 0,
          checkedBytes: null,
          totalBytes: 1000,
          downloadBps: 0,
          storageUploadBps: 0,
        },
      }),
      requestFixture({
        id: 'request-waiting',
        title: 'Iron Man',
        status: 'approved',
        fulfilmentMessage: 'no-release',
        fulfilmentDetail: null,
        mediaKey: 'tmdb:movie:1726',
      }),
      requestFixture({ id: 'request-done', title: 'Arrival', status: 'completed' }),
      requestFixture({ id: 'request-no', title: 'Big Film', status: 'rejected', rejectionReason: 'Too large' }),
    ])
    api.as('user')
    renderApp('/requests', { role: 'user' })

    const grid = await screen.findByRole('region', { name: 'On the way' })
    expect(within(grid).getByRole('region', { name: 'Films & Series' })).toBeInTheDocument()
    const downloading = within(grid).getByRole('listitem', { name: 'Avengers' })
    expect(downloading).toHaveTextContent('Arriving 64%')
    expect(within(downloading).getByRole('progressbar')).toHaveAttribute('aria-valuenow', '64')
    expect(within(downloading).getByRole('link', { name: 'Play now' })).toHaveAttribute('href', '/watch/movie/299534')
    const waiting = within(grid).getByRole('listitem', { name: 'Iron Man' })
    expect(waiting).toHaveTextContent('Waiting')
    expect(within(waiting).queryByRole('progressbar')).toBeNull()
    const tabs = screen.getByRole('group', { name: 'Request groups' })
    const header = screen.getByRole('heading', { level: 1, name: 'Requests' }).closest('header')
    expect(header).toBeInTheDocument()
    expect(header).not.toContainElement(tabs)
    await waitFor(() => expect(within(tabs).getByRole('button', { name: /On the way/ })).toHaveTextContent('2'))

    expect(waiting).toHaveTextContent('No release passes the rules')
    expect(downloading).toHaveTextContent('640 / 1,000 B')
    expect(screen.queryByRole('button', { name: 'List' })).toBeNull()
    expect(within(grid).queryAllByRole('button')).toEqual([])

    fireEvent.click(within(tabs).getByRole('button', { name: /Recently added/ }))
    const added = await screen.findByRole('region', { name: 'Recently added' })
    expect(within(added).getByRole('listitem', { name: 'Arrival' })).toHaveTextContent('Added today')
    expect(within(tabs).queryByRole('button', { name: /Following/ })).toBeNull()
    fireEvent.click(within(tabs).getByRole('button', { name: /Not approved/ }))
    expect(await screen.findByRole('region', { name: 'Not approved' })).toHaveTextContent('Administrator: Too large')
  })

  it('removes a fulfilled request from My requests, keeping the others [spec: requests/remove-from-card]', async () => {
    const api = serveRequests([
      requestFixture({ id: 'request-done', title: 'Arrival', status: 'completed', mediaKey: 'tmdb:movie:329865' }),
      requestFixture({ id: 'request-kept', title: 'Dune', status: 'completed', mediaKey: 'tmdb:movie:438631' }),
    ])
    api.as('user')
    renderApp('/requests?tab=completed', { role: 'user' })

    const added = await screen.findByRole('region', { name: 'Recently added' })
    const card = within(added).getByRole('listitem', { name: 'Arrival' })
    fireEvent.click(within(card).getByRole('button', { name: 'Remove' }))
    const dialog = await screen.findByRole('dialog', { name: 'Remove request' })
    expect(dialog).toHaveTextContent(
      'This removes only the request from your list. The media it brought in, its download and play state stay.',
    )
    fireEvent.click(within(dialog).getByRole('button', { name: 'Remove' }))
    await waitFor(() => expect(screen.queryByRole('listitem', { name: 'Arrival' })).toBeNull())
    expect(screen.getByRole('listitem', { name: 'Dune' })).toBeInTheDocument()
    expect(api.writes).toEqual([{ method: 'DELETE', path: '/api/requests/request-done', body: null }])
  })

  it('an administrator picks a release by hand in the search dialog, and it downloads for the request', async () => {
    const api = serveRequests([
      requestFixture({
        id: 'request-waiting',
        title: 'The Zone of Interest',
        status: 'approved',
        fulfilmentMessage: 'no-release',
        fulfilmentDetail: null,
        mediaKey: 'tmdb:movie:467244',
        requester: { id: 'other-1', name: 'Mum' },
      }),
      requestFixture({ id: 'request-pending', title: 'Pending film' }),
    ])
    api.as('admin')
    const searched: URLSearchParams[] = []
    const downloaded: unknown[] = []
    server.use(
      http.get('/api/catalog/movies/:id', () => HttpResponse.json(zoneOfInterestDetails())),
      http.get('/api/fulfilment-rules', () => HttpResponse.json(DEFAULT_FULFILMENT_RULES)),
      http.get('/api/storages', () =>
        HttpResponse.json({ items: [storage()], pagination: { page: 1, pageSize: 50, totalItems: 1, totalPages: 1 } }),
      ),
      http.get('/api/ingest-destinations', () =>
        HttpResponse.json({
          items: [destination(STORAGE_ID, 'Downloads', 's3', true, noShares)],
          pagination: { page: 1, pageSize: 1, totalItems: 1, totalPages: 1 },
        }),
      ),
      http.get('/api/torrents', ({ request }) => {
        const params = new URL(request.url).searchParams
        searched.push(params)
        return streamedSearch(params.get('protocol') === 'cloudshare' ? [] : zoneOfInterestReleases)
      }),
      http.post('/api/downloads', async ({ request }) => {
        downloaded.push(await request.json())
        return HttpResponse.json({ id: 'download-picked', status: 'submitted' }, { status: 201 })
      }),
    )
    renderApp('/admin/requests?tab=attention', { role: 'admin' })
    const table = await screen.findByRole('table')
    const row = await within(table).findByRole('row', { name: 'The Zone of Interest' })
    expect(within(row).getByText('No release passes the rules')).toBeInTheDocument()
    expect(within(table).queryByRole('row', { name: 'Pending film' })).toBeNull()

    fireEvent.click(within(row).getByRole('button', { name: 'Search by hand' }))
    const dialog = await screen.findByRole('dialog', { name: 'The Zone of Interest' })
    expect(await within(dialog).findByText('The.Zone.of.Interest.2023.1080p.WEB-DL.AAC.H.264')).toBeInTheDocument()
    expect(within(dialog).queryByText(/2160p.UHD.BluRay.REMUX/)).toBeNull()
    expect(searched[0]?.get('mediaKey')).toBe('tmdb:movie:467244')

    fireEvent.click(within(dialog).getByRole('tab', { name: /^All/ }))
    expect(await within(dialog).findByText('too large')).toBeInTheDocument()

    const download = within(dialog).getAllByRole('button', { name: 'Choose how to bring it in' })[0] as HTMLElement
    fireEvent.click(download)
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Download to Downloads' }))
    await waitFor(() =>
      expect(downloaded).toEqual([{ resourceRef: pickedRef, storageId: STORAGE_ID, requestId: 'request-waiting' }]),
    )
    expect(await screen.findByText('Download started. The request completes when it finishes.')).toBeInTheDocument()
  })

  it('orders matches for the automatic drive and offers each release to the drives that can take it [spec: requests/manual-ingest-methods]', async () => {
    const api = serveRequests([
      requestFixture({
        id: 'request-waiting',
        title: 'The Zone of Interest',
        status: 'approved',
        fulfilmentMessage: 'no-release',
        fulfilmentDetail: null,
        mediaKey: 'tmdb:movie:467244',
        requester: { id: 'other-1', name: 'Mum' },
      }),
    ])
    api.as('admin')
    let releaseShares: () => void = () => {}
    const sharesHeld = new Promise<void>((resolve) => {
      releaseShares = resolve
    })
    const attempts: unknown[] = []
    const downloads: unknown[] = []
    server.use(
      http.get('/api/catalog/movies/:id', () => HttpResponse.json(zoneOfInterestDetails())),
      http.get('/api/fulfilment-rules', () => HttpResponse.json(DEFAULT_FULFILMENT_RULES)),
      http.get('/api/storages', () =>
        HttpResponse.json({ items: [storage()], pagination: { page: 1, pageSize: 50, totalItems: 1, totalPages: 1 } }),
      ),
      http.get('/api/ingest-destinations', () =>
        HttpResponse.json({
          items: [
            destination(UC_ID, 'UC', 'uc', true, {
              transfersShares: true,
              instantSources: ['aliyundrive', 'tianyi'],
            }),
            destination(ALIYUN_ID, 'Aliyun', 'aliyundrive', false, { transfersShares: true, instantSources: ['uc'] }, [
              'movie',
            ]),
            destination(TIANYI_ID, 'Tianyi', 'tianyi', false, { transfersShares: true, instantSources: [] }, ['tv']),
          ],
          pagination: { page: 1, pageSize: 3, totalItems: 3, totalPages: 1 },
        }),
      ),
      http.get('/api/torrents', async ({ request }) => {
        const shares = new URL(request.url).searchParams.get('protocol') === 'cloudshare'
        if (shares) await sharesHeld
        const items = shares
          ? [
              share('share-uc', 'The.Zone.of.Interest.2023.1080p.WEB-DL.H.264-UC', 'uc'),
              share('share-tianyi', 'The.Zone.of.Interest.2023.1080p.WEB-DL.H.264-TY', 'tianyi'),
              share('share-aliyun', 'The.Zone.of.Interest.2023.1080p.BluRay.x264-AL', 'aliyundrive'),
              share('share-baidu', 'The.Zone.of.Interest.2023.1080p.WEB-DL.H.264-BD', 'baidu'),
            ]
          : [zoneOfInterestReleases[1]]
        return streamedSearch(items)
      }),
      http.post('/api/requests/:requestId/attempts', async ({ request }) => {
        attempts.push(await request.json())
        return HttpResponse.json(
          {
            type: 'https://app.test/problems/ingest-attempt-failed',
            title: 'The chosen release was not brought in',
            status: 409,
            reason: 'refused',
          },
          { status: 409, headers: { 'content-type': 'application/problem+json' } },
        )
      }),
      http.post('/api/downloads', async ({ request }) => {
        downloads.push(await request.json())
        return HttpResponse.json({ id: 'download-picked', status: 'submitted' }, { status: 201 })
      }),
    )
    renderApp('/admin/requests?tab=attention&pick=request-waiting', { role: 'admin' })
    const dialog = await screen.findByRole('dialog', { name: 'The Zone of Interest' })
    const torrentRow = card(await within(dialog).findByText('The.Zone.of.Interest.2023.1080p.WEB-DL.AAC.H.264'))
    expect(within(dialog).queryByText(/-UC$/)).toBeNull()
    expect(within(dialog).queryByRole('combobox', { name: 'Save to' })).toBeNull()

    releaseShares()
    const aliyun = card(await within(dialog).findByText('The.Zone.of.Interest.2023.1080p.BluRay.x264-AL'))
    const uc = card(await within(dialog).findByText('The.Zone.of.Interest.2023.1080p.WEB-DL.H.264-UC'))
    const tianyi = card(await within(dialog).findByText('The.Zone.of.Interest.2023.1080p.WEB-DL.H.264-TY'))
    const baidu = card(await within(dialog).findByText('The.Zone.of.Interest.2023.1080p.WEB-DL.H.264-BD'))

    const order = within(dialog)
      .getAllByRole('heading', { level: 3 })
      .map((heading) => heading.textContent)
    expect(order.slice(0, 3)).toEqual([
      'The.Zone.of.Interest.2023.1080p.BluRay.x264-AL',
      'The.Zone.of.Interest.2023.1080p.WEB-DL.H.264-UC',
      'The.Zone.of.Interest.2023.1080p.WEB-DL.AAC.H.264',
    ])
    expect(aliyun.compareDocumentPosition(torrentRow) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()

    expect(dialog).not.toHaveTextContent(/hit/i)
    expect(attempts).toEqual([])
    expect(downloads).toEqual([])

    expect(within(baidu).getByRole('button', { name: 'No drive can take it' })).toBeDisabled()

    fireEvent.click(within(uc).getByRole('button', { name: 'Choose how to bring it in' }))
    expect((await screen.findAllByRole('menuitem')).map((item) => item.textContent)).toEqual([
      'Instant copy to Aliyun',
      'Transfer to UC',
    ])
    fireEvent.click(screen.getByRole('menuitem', { name: 'Instant copy to Aliyun' }))
    expect(
      await screen.findByText('Not brought in: the target drive refused the instant copy. No other version was picked'),
    ).toBeInTheDocument()
    expect(attempts).toEqual([{ releaseId: 'share-uc', storageId: ALIYUN_ID }])
    expect(downloads).toEqual([])

    fireEvent.click(within(tianyi).getByRole('button', { name: 'Choose how to bring it in' }))
    expect((await screen.findAllByRole('menuitem')).map((item) => item.textContent)).toEqual([
      'Transfer to Tianyi',
      'Instant copy to UC',
    ])
  })

  it('shows a failed song request in the member’s language [spec: requests/fulfilment-failure-message]', async () => {
    server.use(http.put('/api/account/interface-language', () => new HttpResponse(null, { status: 204 })))
    serveRequests([
      requestFixture({
        kind: 'music',
        mediaKey: 'musicbrainz:recording:11111111-1111-4111-8111-111111111111',
        title: '一首歌',
        status: 'approved',
        stage: 'failed',
        fulfilmentMessage: 'start-failed',
      }),
    ]).as('user')
    const previous = localStorage.getItem('language')
    localStorage.setItem('language', 'zh-CN')
    await i18n.changeLanguage('zh-CN')
    const view = renderApp('/requests', { role: 'user' })
    try {
      const card = await screen.findByRole('listitem', { name: '一首歌' })
      expect(await within(card).findByText('下载没能开始')).toBeInTheDocument()
      expect(within(card).getByText('获取失败')).toBeInTheDocument()
    } finally {
      view.unmount()
      if (previous === null) localStorage.removeItem('language')
      else localStorage.setItem('language', previous)
      await i18n.changeLanguage('en-US')
    }
  })

  it('says that a request waits for a downloader, and shows only an administrator where to add one [spec: requests/waits-for-downloader-shown]', async () => {
    const waiting = requestFixture({
      title: 'Dune',
      status: 'approved',
      stage: 'failed',
      fulfilmentMessage: 'downloader-not-set-up',
    })
    serveRequests([waiting]).as('user')
    const member = renderApp('/requests', { role: 'user' })
    const card = await screen.findByRole('listitem', { name: 'Dune' })
    expect(within(card).getByText('No downloader is set up yet')).toBeVisible()
    expect(screen.queryByRole('link', { name: 'Set up a downloader' })).not.toBeInTheDocument()
    member.unmount()

    serveRequests([waiting]).as('admin')
    renderApp('/admin/requests?tab=attention', { role: 'admin' })
    expect(await screen.findByText('No downloader is set up yet')).toBeVisible()
    expect(screen.getByRole('link', { name: 'Set up a downloader' })).toHaveAttribute('href', '/admin/downloaders')
  })

  it('an administrator searches the indexers by hand for a song request, as for any request [spec: music/get/songs/song-release-search]', async () => {
    const songKey = 'airmeta:song:01a27b53-b461-7caa-a89c-92572d2c3d23'
    serveRequests([
      requestFixture({
        id: 'request-song',
        kind: 'music',
        mediaKey: songKey,
        title: 'Paranoid Android',
        status: 'approved',
        stage: 'waiting',
        fulfilmentMessage: 'no-release',
      }),
    ]).as('admin')
    const searched: URLSearchParams[] = []
    server.use(
      http.get('/api/catalog/recordings/:key', ({ params }) =>
        HttpResponse.json({
          mediaKey: params.key,
          idAliases: [],
          externalIds: [],
          title: 'Paranoid Android',
          artists: [{ id: null, name: 'Radiohead', joinPhrase: '' }],
          durationMs: 387000,
          isrcs: [],
          albumEditions: [],
          album: null,
          links: {},
        }),
      ),
      http.get('/api/fulfilment-rules', () => HttpResponse.json(DEFAULT_FULFILMENT_RULES)),
      http.get('/api/storages', () =>
        HttpResponse.json({ items: [storage()], pagination: { page: 1, pageSize: 50, totalItems: 1, totalPages: 1 } }),
      ),
      http.get('/api/torrents', ({ request }) => {
        searched.push(new URL(request.url).searchParams)
        return streamedSearch([fileRelease('Radiohead - Paranoid Android [FLAC]')])
      }),
    )
    renderApp('/admin/requests?tab=attention', { role: 'admin' })

    const table = await screen.findByRole('table')
    const row = await within(table).findByRole('row', { name: 'Paranoid Android' })
    fireEvent.click(within(row).getByRole('button', { name: 'Search by hand' }))
    const dialog = await screen.findByRole('dialog', { name: 'Paranoid Android' })
    expect(await within(dialog).findByText('Radiohead - Paranoid Android [FLAC]')).toBeInTheDocument()
    expect(searched[0]?.has('q')).toBe(false)
    expect(searched[0]?.get('target')).toBe('music')
    expect(searched[0]?.get('mediaKey')).toBe(songKey)
  })

  it('says so and closes when the work cannot be read for a manual search', async () => {
    const api = serveRequests([
      requestFixture({
        id: 'request-waiting',
        title: 'The Zone of Interest',
        status: 'approved',
        stage: 'waiting',
        fulfilmentMessage: 'no-release',
        mediaKey: 'tmdb:movie:467244',
        requester: { id: 'other-1', name: 'Mum' },
      }),
    ])
    api.as('admin')
    server.use(http.get('/api/catalog/movies/:id', () => new HttpResponse(null, { status: 502 })))
    renderApp('/admin/requests?tab=attention', { role: 'admin' })

    const table = await screen.findByRole('table')
    const row = await within(table).findByRole('row', { name: 'The Zone of Interest' })
    fireEvent.click(within(row).getByRole('button', { name: 'Search by hand' }))

    expect(await screen.findByText(/Could not read the details of this item/)).toBeInTheDocument()
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  })
})

function movieSummary() {
  return {
    id: 693134,
    kind: 'movie',
    title: 'Dune: Part Two',
    originalTitle: 'Dune: Part Two',
    overview: '',
    posterUrl: null,
    backdropUrl: null,
    releaseYear: '2024',
    rating: 8.2,
    genres: [],
  }
}

function movieDetails() {
  return {
    ...movieSummary(),
    aliases: [],
    englishTitle: 'Dune: Part Two',
    tagline: null,
    status: null,
    homepage: null,
    runtime: null,
    language: 'en',
    country: null,
    director: null,
    writers: [],
    cast: [],
    watch: null,
    videos: [],
    images: [],
    recommendations: [],
    similar: [],
    seasons: [],
    releaseInfo: null,
    ids: { tmdb: '693134', imdb: null, tvdb: null },
  }
}

describe('a request whose target storage is full', () => {
  it.each([
    { language: 'en-US', text: 'Target storage is full' },
    { language: 'zh-CN', text: '目标存储空间不足' },
  ])('[spec: downloads/tasks/routing/storage-full-message] says the storage is full in $language', async ({
    language,
    text,
  }) => {
    const previous = window.localStorage.getItem('language')
    window.localStorage.setItem('language', language)
    await i18n.changeLanguage(language)
    try {
      server.use(http.put('/api/account/interface-language', () => new HttpResponse(null, { status: 204 })))
      const api = serveRequests([
        requestFixture({
          id: 'request-full',
          title: 'Oppenheimer',
          mediaKey: 'tmdb:movie:872585',
          status: 'approved',
          fulfilmentMessage: 'storage-full',
        }),
      ])
      api.as('user')
      renderApp('/requests', { role: 'user' })
      const grid = await screen.findByRole('region', { name: language === 'zh-CN' ? '在路上' : 'On the way' })
      expect(within(grid).getByRole('listitem', { name: 'Oppenheimer' })).toHaveTextContent(text)
    } finally {
      if (previous === null) window.localStorage.removeItem('language')
      else window.localStorage.setItem('language', previous)
      await i18n.changeLanguage('en-US')
    }
  })
})
