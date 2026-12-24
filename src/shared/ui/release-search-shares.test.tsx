import { DEFAULT_FULFILMENT_RULES, type ReleaseSearchEvent } from '@shared/fulfilment-rules'
import type { IngestDestinationSummary, ShareReleaseFull, TorrentFull } from '@shared/types/acquisition'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import '@/app/i18n'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { HttpResponse, http } from 'msw'
import { MemoryRouter, Route, Routes } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ReleaseSearchContext } from '@/shared/lib/release-search-context'
import { ReleaseSearchRunDialog } from '@/shared/ui/release-search-run-dialog'
import { server } from '@/test/msw'
import { streamedSearch } from '@/test/releases'

const QUARK_ID = '7a000000-0000-4000-8000-0000000000a1'
const FILM_ID = 438631
const SERIES_ID = 1399

beforeEach(() => {
  mockDesktop()
  server.use(
    http.get('/api/fulfilment-rules', () => HttpResponse.json(DEFAULT_FULFILMENT_RULES)),
    http.get('/api/storages', () =>
      HttpResponse.json({ items: [], pagination: { page: 1, pageSize: 50, totalItems: 0, totalPages: 0 } }),
    ),
    http.get('/api/ingest-destinations', () =>
      HttpResponse.json({
        items: [quarkDrive()],
        pagination: { page: 1, pageSize: 1, totalItems: 1, totalPages: 1 },
      }),
    ),
  )
})

afterEach(() => vi.restoreAllMocks())

describe('a search by hand from a title page', () => {
  it('lists shares beside torrents for a film, first the one the drive transfers, and brings one in without a request [spec: requests/manual-search-shares]', async () => {
    const searched: Array<{ mediaKey: string | null; protocol: string | null }> = []
    const attempts: unknown[] = []
    server.use(
      http.get('/api/torrents', ({ request }) => {
        const params = new URL(request.url).searchParams
        searched.push({ mediaKey: params.get('mediaKey'), protocol: params.get('protocol') })
        const items =
          params.get('protocol') === 'cloudshare'
            ? [share('share-quark', 'Dune.2021.1080p.WEB-DL.H.264', 'quark', `tmdb:movie:${FILM_ID}`)]
            : [torrent('torrent-uhd', 'Dune.2021.2160p.WEB-DL.DV.HDR.H.265', FILM_ID)]
        return streamedSearch(items)
      }),
      http.post('/api/ingest-attempts', async ({ request }) => {
        attempts.push(await request.json())
        return HttpResponse.json(
          {
            id: 'transfer-1',
            kind: 'transfer',
            releaseTitle: 'Dune.2021.1080p.WEB-DL.H.264',
            storageName: 'Quark',
            status: 'completed',
            reason: null,
            detail: null,
            createdAt: '2026-12-19T00:00:00.000Z',
            updatedAt: '2026-12-19T00:00:00.000Z',
          },
          { status: 201 },
        )
      }),
    )

    renderRunDialog(filmContext())

    const dialog = await screen.findByRole('dialog')
    const shareRow = card(await within(dialog).findByText('Dune.2021.1080p.WEB-DL.H.264'))
    const torrentRow = card(await within(dialog).findByText('Dune.2021.2160p.WEB-DL.DV.HDR.H.265'))
    await waitFor(() =>
      expect(within(shareRow).getByRole('button', { name: 'Choose how to bring it in' })).toBeEnabled(),
    )
    expect(shareRow).toHaveTextContent('1080p')
    expect(torrentRow).toHaveTextContent('4K')
    expect(shareRow.compareDocumentPosition(torrentRow) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(searched).toContainEqual({ mediaKey: `tmdb:movie:${FILM_ID}`, protocol: 'cloudshare' })

    fireEvent.click(within(shareRow).getByRole('button', { name: 'Choose how to bring it in' }))
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Transfer to Quark' }))
    await waitFor(() =>
      expect(attempts).toEqual([{ releaseId: 'share-quark', storageId: QUARK_ID, mediaKey: `tmdb:movie:${FILM_ID}` }]),
    )
  })

  it('asks for shares for a season too [spec: requests/manual-search-shares]', async () => {
    const searched: Array<{ mediaKey: string | null; protocol: string | null }> = []
    server.use(
      http.get('/api/torrents', ({ request }) => {
        const params = new URL(request.url).searchParams
        searched.push({ mediaKey: params.get('mediaKey'), protocol: params.get('protocol') })
        const items =
          params.get('protocol') === 'cloudshare'
            ? [share('share-season', 'Game.of.Thrones.S01.1080p.WEB-DL', 'quark', `tmdb:tv:${SERIES_ID}`)]
            : []
        return streamedSearch(items)
      }),
    )

    renderRunDialog(seasonContext())

    const dialog = await screen.findByRole('dialog')
    const row = card(await within(dialog).findByText('Game.of.Thrones.S01.1080p.WEB-DL'))
    const ingest = within(row).getByRole('button', { name: 'Choose how to bring it in' })
    await waitFor(() => expect(ingest).toBeEnabled())
    fireEvent.click(ingest)
    expect(await screen.findByRole('menuitem', { name: 'Transfer to Quark' })).toBeInTheDocument()
    expect(searched).toContainEqual({ mediaKey: `tmdb:tv:${SERIES_ID}`, protocol: 'cloudshare' })
  })
})

describe('a share found by a search by hand', () => {
  it("names a known drive in the member's language and an unknown one the way its addon does [spec: indexing/anynab/share-drives-named]", async () => {
    server.use(
      http.get('/api/torrents', ({ request }) => {
        const items =
          new URL(request.url).searchParams.get('protocol') === 'cloudshare'
            ? [
                {
                  ...share('share-quark', 'Dune.2021.1080p.WEB-DL.H.264', 'quark', `tmdb:movie:${FILM_ID}`),
                  providerName: 'Quark',
                },
                {
                  ...share('share-lanzou', 'Dune.2021.720p.WEB-DL.H.264', 'lanzou', `tmdb:movie:${FILM_ID}`),
                  providerName: '蓝奏云',
                },
              ]
            : []
        return streamedSearch(items)
      }),
    )

    renderRunDialog(filmContext())

    const dialog = await screen.findByRole('dialog')
    expect(card(await within(dialog).findByText('Dune.2021.1080p.WEB-DL.H.264'))).toHaveTextContent('Quark Drive share')
    const unknown = card(await within(dialog).findByText('Dune.2021.720p.WEB-DL.H.264'))
    expect(unknown).toHaveTextContent('蓝奏云 share')
    expect(within(unknown).getByRole('link', { name: '蓝奏云 share' })).toHaveAttribute(
      'href',
      'https://pan.quark.cn/s/share-lanzou',
    )
  })

  it('opens a share from its drive name with its extraction code, and a release from its indexer name, with no separate links [spec: requests/manual-share-page-link]', async () => {
    const writeText = vi.fn(async () => {})
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })
    server.use(
      http.get('/api/torrents', ({ request }) => {
        const items =
          new URL(request.url).searchParams.get('protocol') === 'cloudshare'
            ? [
                share('share-coded', 'Dune.2021.1080p.WEB-DL.H.264', 'quark', `tmdb:movie:${FILM_ID}`, 'k7p2'),
                share('share-open', 'Dune.2021.720p.WEB-DL.H.264', 'quark', `tmdb:movie:${FILM_ID}`),
              ]
            : [
                {
                  ...torrent('torrent-uhd', 'Dune.2021.2160p.WEB-DL.DV.HDR.H.265', FILM_ID),
                  infoUrl: 'https://tracker.example/details/42',
                },
              ]
        return streamedSearch(items)
      }),
    )

    renderRunDialog(filmContext())

    const dialog = await screen.findByRole('dialog')
    const coded = card(await within(dialog).findByText('Dune.2021.1080p.WEB-DL.H.264'))
    const open = card(await within(dialog).findByText('Dune.2021.720p.WEB-DL.H.264'))
    const torrentRow = card(await within(dialog).findByText('Dune.2021.2160p.WEB-DL.DV.HDR.H.265'))

    const link = within(coded).getByRole('link', { name: 'Quark Drive share' })
    expect(link).toHaveAttribute('href', 'https://pan.quark.cn/s/share-coded')
    expect(link).toHaveAttribute('target', '_blank')
    expect(link).toHaveAttribute('rel', 'noreferrer')
    expect(coded).toHaveTextContent('Extraction codek7p2')
    fireEvent.click(within(coded).getByRole('button', { name: 'Copy extraction code' }))
    await waitFor(() => expect(writeText).toHaveBeenCalledWith('k7p2'))

    expect(within(open).getByRole('link', { name: 'Quark Drive share' })).toHaveAttribute(
      'href',
      'https://pan.quark.cn/s/share-open',
    )
    expect(open).not.toHaveTextContent('Extraction code')
    expect(within(open).queryByRole('button', { name: 'Copy extraction code' })).toBeNull()

    expect(
      within(coded)
        .getAllByRole('link')
        .map((anchor) => anchor.textContent),
    ).toEqual(['Quark Drive share'])
    expect(
      within(torrentRow)
        .getAllByRole('link')
        .map((anchor) => anchor.textContent),
    ).toEqual(['Knaben'])
    expect(within(torrentRow).getByRole('link', { name: 'Knaben' })).toHaveAttribute(
      'href',
      'https://tracker.example/details/42',
    )
  })
})

describe('a search by hand whose shares could not be searched', () => {
  it.each([
    [
      503,
      'share-indexers-not-configured',
      'No enabled indexer offers cloud-drive shares, so only torrents and files are listed.',
    ],
    [502, 'indexer-search-failed', 'The share search failed, so only torrents and files are listed.'],
  ])('lists torrents and says why shares are missing (%s) [spec: requests/manual-share-search-unavailable]', async (status, type, notice) => {
    server.use(
      http.get('/api/torrents', ({ request }) => {
        if (new URL(request.url).searchParams.get('protocol') === 'cloudshare') {
          return HttpResponse.json(
            { type: `https://app.test/problems/${type}`, title: 'Shares unavailable', status },
            { status, headers: { 'content-type': 'application/problem+json' } },
          )
        }
        const items = [torrent('torrent-hd', 'Dune.2021.1080p.WEB-DL.H.264', FILM_ID)]
        return streamedSearch(items)
      }),
    )

    renderRunDialog(filmContext())

    const dialog = await screen.findByRole('dialog')
    expect(await within(dialog).findByText('Dune.2021.1080p.WEB-DL.H.264')).toBeInTheDocument()
    expect(await within(dialog).findByText('Shares were not searched')).toBeInTheDocument()
    expect(within(dialog).getByText(new RegExp(notice.replace(/[.]/g, '\\.')))).toBeInTheDocument()
  })
})

describe('a search by hand streamed as it runs [spec: indexing/search/manual-streamed]', () => {
  it('shows a fast indexer releases and the sources that failed while a slow one is still searching', async () => {
    let answerSlow!: () => void
    const slow = new Promise<void>((resolve) => {
      answerSlow = resolve
    })
    const line = (event: ReleaseSearchEvent) => new TextEncoder().encode(`${JSON.stringify(event)}\n`)
    server.use(
      http.get('/api/torrents', ({ request }) => {
        if (new URL(request.url).searchParams.get('protocol') === 'cloudshare') return streamedSearch([])
        const body = new ReadableStream<Uint8Array>({
          async start(controller) {
            controller.enqueue(line({ type: 'progress', items: [], failedSources: [], completed: 0, total: 2 }))
            controller.enqueue(
              line({
                type: 'progress',
                items: [torrent('fast', 'Dune.2021.1080p.WEB-DL.H.264', FILM_ID)],
                failedSources: ['Mirror'],
                completed: 1,
                total: 2,
              }),
            )
            await slow
            controller.enqueue(
              line({
                type: 'progress',
                items: [torrent('slow', 'Dune.2021.2160p.WEB-DL.DV.HDR.H.265', FILM_ID)],
                failedSources: [],
                completed: 2,
                total: 2,
              }),
            )
            controller.enqueue(
              line({ type: 'done', snapshotId: crypto.randomUUID(), expiresAt: '2026-12-31T00:00:00.000Z' }),
            )
            controller.close()
          },
        })
        return new HttpResponse(body, { headers: { 'content-type': 'application/x-ndjson' } })
      }),
    )

    renderRunDialog(filmContext())

    const dialog = await screen.findByRole('dialog')
    expect(await within(dialog).findByText('Dune.2021.1080p.WEB-DL.H.264')).toBeInTheDocument()
    expect(within(dialog).getAllByText('2 / 3 indexers answered, 1 still searching').length).toBeGreaterThan(0)
    expect(within(dialog).getByText('These sources did not answer: Mirror')).toBeInTheDocument()
    expect(within(dialog).queryByText('Dune.2021.2160p.WEB-DL.DV.HDR.H.265')).not.toBeInTheDocument()

    answerSlow()
    expect(await within(dialog).findByText('Dune.2021.2160p.WEB-DL.DV.HDR.H.265')).toBeInTheDocument()
    await waitFor(() => expect(within(dialog).queryByText(/still searching/)).not.toBeInTheDocument())
    expect(within(dialog).getByText('Dune.2021.1080p.WEB-DL.H.264')).toBeInTheDocument()
    expect(within(dialog).getByText('These sources did not answer: Mirror')).toBeInTheDocument()
  })
})

function renderRunDialog(context: ReleaseSearchContext) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter initialEntries={['/title']}>
        <Routes>
          <Route path="/title" element={<ReleaseSearchRunDialog context={context} onClose={() => undefined} />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  )
}

function filmContext(): ReleaseSearchContext {
  return {
    media: { id: FILM_ID, kind: 'movie', title: 'Dune', releaseYear: '2021' } as ReleaseSearchContext['media'],
    displayQuery: 'Dune',
    search: { mediaKey: `tmdb:movie:${FILM_ID}` },
    fulfilmentTarget: { kind: 'movie', seasonNumber: null, episodeCount: null },
    work: { title: 'Dune', creators: [], imageUrl: null },
    shares: true,
    fingerprint: `movie:${FILM_ID}`,
  }
}

function seasonContext(): ReleaseSearchContext {
  return {
    media: {
      id: SERIES_ID,
      kind: 'tv',
      title: 'Game of Thrones',
      releaseYear: '2011',
    } as ReleaseSearchContext['media'],
    displayQuery: 'Game of Thrones',
    search: { mediaKey: `tmdb:tv:${SERIES_ID}`, season: 1 },
    fulfilmentTarget: { kind: 'tv', seasonNumber: 1, episodeCount: 10 },
    work: { title: 'Game of Thrones', creators: [], imageUrl: null },
    shares: true,
    fingerprint: `tv:${SERIES_ID}:1`,
  }
}

function quarkDrive(): IngestDestinationSummary {
  return {
    storageId: QUARK_ID,
    name: 'Quark',
    kind: 'quark',
    isDefault: true,
    automaticFor: ['movie', 'tv'],
    capabilities: { storageKind: 'quark', transfersShares: true, instantSources: [] },
  }
}

function torrent(id: string, title: string, tmdbId: number): TorrentFull {
  return {
    id,
    downloadTarget: null,
    title,
    fileName: null,
    indexer: 'Knaben',
    size: 4_000_000_000,
    quality: {
      resolution: title.includes('2160p') ? '2160p' : '1080p',
      source: 'webdl',
      codec: null,
      hdr: null,
      audio: null,
      tier: 'good',
      warnings: [],
    },
    availability: { tier: 'high' },
    seeders: 100,
    leechers: 0,
    files: 1,
    publishDate: null,
    links: { self: `/api/torrents/${id}` },
    sourceType: 'torrent_url',
    infoUrl: null,
    categories: [],
    categoryIds: [],
    indexerFlags: [],
    imdbId: null,
    tmdbId,
    tvdbId: null,
  }
}

function share(
  id: string,
  title: string,
  provider: string,
  mediaKey: string,
  passcode: string | null = null,
): ShareReleaseFull {
  const tmdbId = Number(mediaKey.split(':').at(-1))
  return {
    ...torrent(id, title, tmdbId),
    mediaKey,
    seeders: null,
    leechers: null,
    sourceType: 'share',
    provider,
    shareUrl: `https://pan.quark.cn/s/${id}`,
    passcode,
  }
}

function card(element: HTMLElement): HTMLElement {
  const found = element.closest('[data-slot="card"]')
  if (!(found instanceof HTMLElement)) throw new Error('The release is not in a card.')
  return found
}

function mockDesktop() {
  vi.spyOn(window, 'matchMedia').mockImplementation(
    (query: string) =>
      ({
        matches: true,
        media: query,
        onchange: null,
        addEventListener: () => {},
        removeEventListener: () => {},
        addListener: () => {},
        removeListener: () => {},
        dispatchEvent: () => false,
      }) as MediaQueryList,
  )
}
