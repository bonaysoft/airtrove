import { DEFAULT_FULFILMENT_RULES } from '@shared/fulfilment-rules'
import type { TorrentFull } from '@shared/types/acquisition'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import '@/app/i18n'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { HttpResponse, http } from 'msw'
import { MemoryRouter, Route, Routes } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError } from '@/shared/api'
import { type ReleaseSearchProgressHandler, searchReleases } from '@/shared/lib/release-search'
import type { ReleaseSearchContext } from '@/shared/lib/release-search-context'
import { ReleaseSearchRunDialog } from '@/shared/ui/release-search-run-dialog'
import { server } from '@/test/msw'

vi.mock('@/shared/lib/release-search', async (original) => ({
  ...(await original<typeof import('@/shared/lib/release-search')>()),
  searchReleases: vi.fn(),
}))
vi.mock('@/shared/lib/hooks/use-downloader-queries', () => ({
  useDownloaderChoices: () => ({ data: [], error: null, isLoading: false }),
}))
vi.mock('@/shared/lib/hooks/use-storage-queries', () => ({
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
    vi.mocked(searchReleases).mockImplementation((_input, onProgress, options) => {
      report = onProgress
      signal = options?.signal
      return new Promise((resolve) => {
        finish = (items) => resolve({ items, asked: null })
      })
    })

    const view = renderRunDialog()

    expect(await screen.findByRole('dialog')).toBeInTheDocument()
    expect(searchReleases).toHaveBeenCalledOnce()
    report({ completed: 0, total: 2, active: 2 }, [], [])
    expect((await screen.findAllByText('0 / 2 indexers answered, 2 still searching')).length).toBeGreaterThan(0)

    finish([release('Dune 2021 1080p WEB-DL')])
    expect((await screen.findAllByText('Dune 2021 1080p WEB-DL')).length).toBeGreaterThan(0)
    expect(signal?.aborted).toBe(false)

    view.unmount()
    expect(signal?.aborted).toBe(true)
  })

  it('keeps its results across unmount and remount, searching only once [spec: search/release-search-kept]', async () => {
    mockDesktop()
    let finish: (items: TorrentFull[]) => void = () => undefined
    vi.mocked(searchReleases).mockImplementation((_input, _onProgress, _options) => {
      return new Promise((resolve) => {
        finish = (items) => resolve({ items, asked: null })
      })
    })
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })

    const first = renderRunDialog({ queryClient })
    expect(await screen.findByRole('dialog')).toBeInTheDocument()
    finish([release('Dune 2021 1080p WEB-DL')])
    expect((await screen.findAllByText('Dune 2021 1080p WEB-DL')).length).toBeGreaterThan(0)
    expect(searchReleases).toHaveBeenCalledOnce()
    first.unmount()

    renderRunDialog({ queryClient })
    expect((await screen.findAllByText('Dune 2021 1080p WEB-DL')).length).toBeGreaterThan(0)
    expect(searchReleases).toHaveBeenCalledOnce()
  })

  it('runs a new search when the user asks for one again [spec: search/release-search-kept]', async () => {
    mockDesktop()
    vi.mocked(searchReleases).mockImplementation(() =>
      Promise.resolve({ items: [release('Dune 2021 1080p WEB-DL')], asked: null }),
    )

    renderRunDialog()
    expect(await screen.findByRole('dialog')).toBeInTheDocument()
    const again = await screen.findByRole('button', { name: 'Search again' })
    expect(searchReleases).toHaveBeenCalledOnce()

    fireEvent.click(again)
    await waitFor(() => expect(searchReleases).toHaveBeenCalledTimes(2))
  })

  it('searches afresh for a different title [spec: search/release-search-kept]', async () => {
    mockDesktop()
    vi.mocked(searchReleases).mockImplementation(() =>
      Promise.resolve({ items: [release('Dune 2021 1080p WEB-DL')], asked: null }),
    )
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })

    const first = renderRunDialog({ queryClient })
    expect(await screen.findByRole('dialog')).toBeInTheDocument()
    expect((await screen.findAllByText('Dune 2021 1080p WEB-DL')).length).toBeGreaterThan(0)
    expect(searchReleases).toHaveBeenCalledOnce()
    first.unmount()

    renderRunDialog({ queryClient, context: context({ fingerprint: 'movie:550' }) })
    expect(await screen.findByRole('dialog')).toBeInTheDocument()
    await waitFor(() => expect(searchReleases).toHaveBeenCalledTimes(2))
  })

  it('shows what the server asked and judges the results against its title and creators', async () => {
    mockDesktop()
    vi.mocked(searchReleases).mockResolvedValue({
      items: [release('Animal Farm - 乔治·奥威尔 epub'), release('1984 - 乔治·奥威尔 epub', 'release-2')],
      asked: {
        queries: ['1984 乔治·奥威尔'],
        target: {
          kind: 'book',
          bookFormat: 'ebook',
          subject: { titles: ['1984'], creators: ['乔治·奥威尔'], year: '2010', imdbId: null, tmdbId: null },
        },
      },
    })

    renderRunDialog({
      context: {
        ...context({ fingerprint: 'book:1984' }),
        displayQuery: '1984',
        search: { mediaKey: 'airmeta:book:01a27b62-3357-7afc-a8f4-40381b5ded59', target: 'ebook' },
        fulfilmentTarget: { kind: 'book', bookFormat: 'ebook' },
      },
    })

    expect((await screen.findAllByText('1984 乔治·奥威尔')).length).toBeGreaterThan(0)
    expect((await screen.findAllByText('1984 - 乔治·奥威尔 epub')).length).toBeGreaterThan(0)
    expect(screen.queryByText('Animal Farm - 乔治·奥威尔 epub')).not.toBeInTheDocument()
    expect(searchReleases).toHaveBeenCalledWith(
      { mediaKey: 'airmeta:book:01a27b62-3357-7afc-a8f4-40381b5ded59', target: 'ebook' },
      expect.any(Function),
      expect.objectContaining({ shares: false }),
    )
  })

  it('says that nothing can be downloaded while no downloader is set up, and where to add one [spec: downloads/tasks/routing/none-set-up-shown]', async () => {
    mockDesktop()
    vi.mocked(searchReleases).mockResolvedValue({ items: [release('Dune 2021 1080p WEB-DL')], asked: null })
    let done = false
    server.use(
      http.get('/api/onboarding', () =>
        HttpResponse.json({
          required: false,
          steps: {
            downloader: { done, hosted: done, selfHostedCount: 0 },
            indexer: { done: true, count: 1 },
            storage: { done: true, count: 1, healthyCount: 1 },
          },
        }),
      ),
    )

    const view = renderRunDialog()
    expect(await screen.findByText('No downloader is set up')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Set up a downloader' })).toHaveAttribute('href', '/admin/downloaders')
    view.unmount()

    done = true
    renderRunDialog()
    expect((await screen.findAllByText('Dune 2021 1080p WEB-DL')).length).toBeGreaterThan(0)
    expect(screen.queryByText('No downloader is set up')).not.toBeInTheDocument()
  })

  it('offers a way to the indexer settings when no indexer is enabled', async () => {
    mockDesktop()
    const onClose = vi.fn()
    vi.mocked(searchReleases).mockRejectedValue(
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
    media: { id: 438631, kind: 'movie', title: 'Dune', releaseYear: '2021' } as ReleaseSearchContext['media'],
    displayQuery: 'Dune',
    search: { mediaKey: 'tmdb:movie:438631' },
    fulfilmentTarget: { kind: 'movie', seasonNumber: null, episodeCount: null },
    work: { title: 'Dune', creators: [], imageUrl: null },
    shares: false,
    fingerprint: overrides.fingerprint ?? 'movie:438631',
  }
}

function release(title: string, id = 'release-1'): TorrentFull {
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
    id,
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
