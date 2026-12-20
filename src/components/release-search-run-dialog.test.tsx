import { DEFAULT_FULFILMENT_RULES } from '@shared/fulfilment-rules'
import type { TorrentFull } from '@shared/types/acquisition'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import '@/i18n'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { HttpResponse, http } from 'msw'
import { MemoryRouter, Route, Routes } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ReleaseSearchRunDialog } from '@/components/release-search-run-dialog'
import { ApiError } from '@/lib/api'
import { type ReleaseSearchProgressHandler, searchMediaReleasesInSteps } from '@/lib/release-search'
import type { ReleaseSearchContext } from '@/lib/release-search-context'
import { server } from '@/test/msw'

vi.mock('@/lib/release-search', async (original) => ({
  ...(await original<typeof import('@/lib/release-search')>()),
  searchMediaReleasesInSteps: vi.fn(),
  searchResourceReleasesInSteps: vi.fn(),
}))
vi.mock('@/hooks/use-downloader-queries', () => ({
  useDownloaderChoices: () => ({ data: [], error: null, isLoading: false }),
}))
vi.mock('@/hooks/use-storage-queries', () => ({
  useStorageChoices: () => ({ data: [], error: null, isLoading: false }),
  useIngestDestinations: () => ({ data: [], error: null, isPending: false }),
}))

beforeEach(() => {
  vi.clearAllMocks()
  server.use(http.get('/api/fulfilment-rules', () => HttpResponse.json(DEFAULT_FULFILMENT_RULES)))
})

afterEach(() => vi.restoreAllMocks())

describe('ReleaseSearchRunDialog', () => {
  it('searches while open, shows the results in the dialog, and aborts when it closes [spec: search/release-search-dialog]', async () => {
    mockDesktop()
    let report: ReleaseSearchProgressHandler = () => undefined
    let finish: (items: TorrentFull[]) => void = () => undefined
    let signal: AbortSignal | undefined
    vi.mocked(searchMediaReleasesInSteps).mockImplementation((_input, onProgress, options) => {
      report = onProgress
      signal = options?.signal
      return new Promise((resolve) => {
        finish = (items) => resolve({ items, stoppedEarly: false })
      })
    })

    const view = renderRunDialog()

    expect(await screen.findByRole('dialog')).toBeInTheDocument()
    expect(searchMediaReleasesInSteps).toHaveBeenCalledOnce()
    report({ completed: 0, total: 2, active: 2, phase: 'automatic', steps: [] }, [])
    expect((await screen.findAllByText('0 / 2 complete, 2 requests running')).length).toBeGreaterThan(0)

    finish([release('Dune 2021 1080p WEB-DL')])
    expect((await screen.findAllByText('Dune 2021 1080p WEB-DL')).length).toBeGreaterThan(0)
    expect(signal?.aborted).toBe(false)

    view.unmount()
    expect(signal?.aborted).toBe(true)
  })

  it('keeps its results across unmount and remount, searching only once [spec: search/release-search-kept]', async () => {
    mockDesktop()
    let finish: (items: TorrentFull[]) => void = () => undefined
    vi.mocked(searchMediaReleasesInSteps).mockImplementation((_input, _onProgress, _options) => {
      return new Promise((resolve) => {
        finish = (items) => resolve({ items, stoppedEarly: false })
      })
    })
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })

    const first = renderRunDialog({ queryClient })
    expect(await screen.findByRole('dialog')).toBeInTheDocument()
    finish([release('Dune 2021 1080p WEB-DL')])
    expect((await screen.findAllByText('Dune 2021 1080p WEB-DL')).length).toBeGreaterThan(0)
    expect(searchMediaReleasesInSteps).toHaveBeenCalledOnce()
    first.unmount()

    renderRunDialog({ queryClient })
    expect((await screen.findAllByText('Dune 2021 1080p WEB-DL')).length).toBeGreaterThan(0)
    expect(searchMediaReleasesInSteps).toHaveBeenCalledOnce()
  })

  it('runs a new search when the user asks for one again [spec: search/release-search-kept]', async () => {
    mockDesktop()
    vi.mocked(searchMediaReleasesInSteps).mockImplementation(() =>
      Promise.resolve({ items: [release('Dune 2021 1080p WEB-DL')], stoppedEarly: false }),
    )

    renderRunDialog()
    expect(await screen.findByRole('dialog')).toBeInTheDocument()
    const again = await screen.findByRole('button', { name: 'Search again' })
    expect(searchMediaReleasesInSteps).toHaveBeenCalledOnce()

    fireEvent.click(again)
    await waitFor(() => expect(searchMediaReleasesInSteps).toHaveBeenCalledTimes(2))
  })

  it('searches afresh for a different title [spec: search/release-search-kept]', async () => {
    mockDesktop()
    vi.mocked(searchMediaReleasesInSteps).mockImplementation(() =>
      Promise.resolve({ items: [release('Dune 2021 1080p WEB-DL')], stoppedEarly: false }),
    )
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })

    const first = renderRunDialog({ queryClient })
    expect(await screen.findByRole('dialog')).toBeInTheDocument()
    expect((await screen.findAllByText('Dune 2021 1080p WEB-DL')).length).toBeGreaterThan(0)
    expect(searchMediaReleasesInSteps).toHaveBeenCalledOnce()
    first.unmount()

    renderRunDialog({ queryClient, context: context({ fingerprint: 'movie:550' }) })
    expect(await screen.findByRole('dialog')).toBeInTheDocument()
    await waitFor(() => expect(searchMediaReleasesInSteps).toHaveBeenCalledTimes(2))
  })

  it('offers a way to the indexer settings when no indexer is enabled', async () => {
    mockDesktop()
    const onClose = vi.fn()
    vi.mocked(searchMediaReleasesInSteps).mockRejectedValue(
      new ApiError('No indexer is configured', 503, {
        type: 'https://app.test/problems/indexer-not-configured',
        title: 'No indexer is configured',
      }),
    )

    renderRunDialog({ onClose })

    expect(await screen.findByText('No indexer is enabled')).toBeInTheDocument()
    const configure = await screen.findByRole('button', { name: 'Configure indexers' })
    expect(screen.getAllByRole('button', { name: 'Retry' }).length).toBeGreaterThan(0)

    configure.click()

    expect(await screen.findByText('Indexer settings')).toBeInTheDocument()
    expect(onClose).toHaveBeenCalledOnce()
  })
})

function renderRunDialog({
  onClose = () => undefined,
  queryClient,
  context: searchContext,
}: {
  onClose?: () => void
  queryClient?: QueryClient
  context?: ReleaseSearchContext
} = {}) {
  const client = queryClient ?? new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={['/movies/438631']}>
        <Routes>
          <Route
            path="/movies/:id"
            element={<ReleaseSearchRunDialog context={searchContext ?? context()} onClose={onClose} />}
          />
          <Route path="/admin/indexers" element={<p>Indexer settings</p>} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  )
}

function context(overrides: { fingerprint?: string } = {}): ReleaseSearchContext {
  return {
    mode: 'media',
    media: { id: 438631, kind: 'movie', title: 'Dune', releaseYear: '2021' } as ReleaseSearchContext['media'],
    displayQuery: 'Dune 2021',
    search: { query: 'Dune 2021', title: 'Dune', aliases: [], kind: 'movie', year: '2021' },
    fulfilmentTarget: {
      kind: 'movie',
      subject: { titles: ['Dune'], year: '2021', imdbId: null, tmdbId: 438631 },
    },
    fingerprint: overrides.fingerprint ?? 'movie:438631',
  }
}

function release(title: string): TorrentFull {
  return {
    ...{
      id: 'release-1',
      downloadTarget: null,
      title: 'Test Movie 2026 1080p WEB-DL',
      fileName: null,
      indexer: 'Test Indexer',
      size: 1_000,
      quality: {
        resolution: '1080p',
        source: 'webdl',
        codec: null,
        hdr: null,
        audio: null,
        tier: 'good',
        warnings: [],
      },
      availability: { tier: 'medium' },
      seeders: 10,
      leechers: 0,
      files: 1,
      publishDate: null,
      links: { self: '/api/torrents/release-1' },
      sourceType: 'torrent_url',
      infoUrl: null,
      categories: [],
      categoryIds: [],
      indexerFlags: [],
      imdbId: null,
      tmdbId: null,
      tvdbId: null,
    },
    title,
  }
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
