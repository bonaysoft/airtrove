import { DEFAULT_FULFILMENT_RULES, type FulfilmentTarget } from '@shared/fulfilment-rules'
import type { TorrentFull } from '@shared/types/acquisition'
import { ReleaseSearchDialog, type ReleaseSearchMedia } from '@/components/release-search-dialog'
import '@/i18n'
import { fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ReleaseSearchProgress } from '@/lib/release-search'

vi.mock('@/hooks/use-downloader-queries', () => ({
  useDownloaderChoices: () => ({ data: [], error: null, isLoading: false }),
}))

vi.mock('@/hooks/use-storage-queries', () => ({
  useStorageChoices: () => ({ data: [], error: null, isLoading: false }),
  useIngestDestinations: () => ({ data: [], error: null, isPending: false }),
}))

describe('ReleaseSearchDialog scroll lock', () => {
  afterEach(() => {
    document.body.removeAttribute('style')
    vi.restoreAllMocks()
  })

  it('locks and restores body scroll for the mobile release sheet', () => {
    mockDesktopMedia(false)
    vi.spyOn(window, 'scrollX', 'get').mockReturnValue(0)
    vi.spyOn(window, 'scrollY', 'get').mockReturnValue(240)
    const scrollTo = vi.spyOn(window, 'scrollTo').mockImplementation(() => {})

    const { unmount } = renderReleaseSearchDialog()

    expect(document.body.style.position).toBe('fixed')
    expect(document.body.style.top).toBe('-240px')

    unmount()

    expect(document.body.style.position).toBe('')
    expect(document.body.style.top).toBe('')
    expect(scrollTo).toHaveBeenLastCalledWith(0, 240)
  })

  it('keeps desktop release dialog behavior outside the mobile body lock', () => {
    mockDesktopMedia(true)

    renderReleaseSearchDialog()

    expect(document.body.style.position).toBe('')
    expect(document.body.style.top).toBe('')
  })

  it('hides the mobile filter trigger while a dialog search is loading', () => {
    mockDesktopMedia(false)

    renderReleaseSearchDialog({ loading: true, progress: releaseSearchProgress })

    expect(screen.queryByRole('button', { name: 'Filters' })).not.toBeInTheDocument()
    expect(screen.getByText('1 / 3 complete, 2 requests running')).toBeInTheDocument()
  })
})

describe('ReleaseSearchDialog content', () => {
  it('shows progress instead of filter controls while loading, then shows filters and summary', () => {
    mockDesktopMedia(false)
    const { rerender } = renderReleaseSearchDialog({ items: [], loading: true, progress: releaseSearchProgress })

    expect(screen.getAllByText('1 / 3 complete, 2 requests running').length).toBeGreaterThan(0)
    expect(screen.queryByPlaceholderText('Filter titles or indexers')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Search again' })).not.toBeInTheDocument()
    expect(screen.queryByText(/Showing \d+ \/ \d+ results/)).not.toBeInTheDocument()

    rerender(renderReleaseSearchDialogElement({ items: [], loading: false, progress: null }))

    expect(screen.getAllByPlaceholderText('Filter titles or indexers').length).toBeGreaterThan(0)
    expect(screen.getByRole('button', { name: 'Search again' })).toBeInTheDocument()
    expect(screen.queryByText(/Showing \d+ \/ \d+ results/)).not.toBeInTheDocument()
    expect(screen.getByText('No release passes your rules')).toBeInTheDocument()
  })

  it('filters by the source each result came from', () => {
    mockDesktopMedia(true)
    const fromKnaben: TorrentFull = { ...release, id: 'release-k', indexer: 'Knaben (Anime)' }
    const fromYts: TorrentFull = {
      ...release,
      id: 'release-y',
      indexer: 'YTS',
      title: 'Test Movie 2026 1080p BluRay',
    }
    renderReleaseSearchDialog({ items: [fromKnaben, fromYts], loading: false, progress: null })

    fireEvent.click(screen.getByRole('combobox', { name: 'All sources' }))

    expect(screen.getAllByRole('option').map((option) => option.textContent?.trim())).toEqual([
      'All sources',
      'Knaben (Anime)',
      'YTS',
    ])

    const yts = screen.getByRole('option', { name: 'YTS' })
    fireEvent.pointerDown(yts, { pointerType: 'mouse', button: 0 })
    fireEvent.click(yts, { detail: 1 })

    expect(screen.getByText('Test Movie 2026 1080p BluRay')).toBeInTheDocument()
    expect(screen.queryByText(release.title)).toBeNull()
  })

  it('opens the filters in a sheet from Filters on a phone', () => {
    mockDesktopMedia(false)
    renderReleaseSearchDialog({ items: [release], loading: false, progress: null })

    fireEvent.click(screen.getByRole('button', { name: 'Filters' }))

    const sheet = screen.getByRole('dialog')
    expect(within(sheet).getByPlaceholderText('Filter titles or indexers')).toBeInTheDocument()
  })

  it('shows accepted releases immediately while supplemental searches continue', () => {
    mockDesktopMedia(false)
    renderReleaseSearchDialog({ items: [release], loading: true, progress: releaseSearchProgress })

    expect(screen.getByText(release.title)).toBeInTheDocument()
    expect(screen.getByText(release.indexer)).toBeInTheDocument()
    expect(screen.getByText('10 seeders')).toBeInTheDocument()
    expect(screen.getByText('0 leechers')).toBeInTheDocument()
    expect(screen.getByText('1 files')).toBeInTheDocument()
    expect(screen.getByText('Torrent URL')).toBeInTheDocument()
    expect(screen.getAllByText('1 / 3 complete, 2 requests running').length).toBeGreaterThan(0)
  })

  it('shows a single song by its source and length, without unknowns [spec: search/single-song-release-details]', () => {
    mockDesktopMedia(false)
    const song: TorrentFull = {
      ...release,
      id: 'song-1',
      title: 'Zhou Shen - Big Fish [FLAC]',
      indexer: 'netease',
      size: null,
      files: null,
      publishDate: null,
      seeders: null,
      leechers: null,
      sourceType: 'http',
      track: 'Big Fish',
      durationMs: 316_000,
    }
    renderReleaseSearchDialog({ items: [song], loading: false, progress: null })
    fireEvent.click(screen.getByRole('tab', { name: /^All/ }))

    expect(screen.getByText('netease')).toBeInTheDocument()
    expect(screen.getByText('5:16')).toBeInTheDocument()
    expect(screen.getByText('File download')).toBeInTheDocument()
    expect(screen.queryByText('Unknown size')).toBeNull()
    expect(screen.queryByText('Unknown files')).toBeNull()
    expect(screen.queryByText('Unknown date')).toBeNull()
  })

  it('puts what the rules pick before everything found [spec: search/matches-tab]', () => {
    mockDesktopMedia(false)
    const rejected: TorrentFull = {
      ...release,
      id: 'release-2',
      title: 'Test Movie 2026 720p HDCAM',
      seeders: 1,
    }
    renderReleaseSearchDialog({ items: [rejected, release], loading: false, progress: null })

    expect(screen.getByRole('tab', { name: /^Matches/ })).toHaveAttribute('aria-selected', 'true')
    expect(screen.getByText(release.title)).toBeInTheDocument()
    expect(screen.queryByText(rejected.title)).toBeNull()

    fireEvent.click(screen.getByRole('tab', { name: /^All/ }))

    expect(screen.getByText(rejected.title)).toBeInTheDocument()
    expect(screen.getByText('too few seeders')).toBeInTheDocument()
  })

  it('sums up why nothing passes the rules and offers the All tab [spec: search/matches-tab]', () => {
    mockDesktopMedia(false)
    const rejected: TorrentFull = { ...release, id: 'release-3', title: 'Test Movie 2026 720p HDCAM', seeders: 1 }
    renderReleaseSearchDialog({ items: [rejected], loading: false, progress: null })

    expect(screen.getByText('No release passes your rules')).toBeInTheDocument()
    expect(screen.getByText(/too few seeders/)).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'See all 1' }))

    expect(screen.getByText(rejected.title)).toBeInTheDocument()
  })

  it('offers exhaustive alias search after automatic early stopping', () => {
    mockDesktopMedia(false)
    const onSearchMore = vi.fn()
    renderReleaseSearchDialog({
      items: [release],
      loading: false,
      progress: null,
      canSearchMore: true,
      onSearchMore,
    })

    fireEvent.click(screen.getAllByRole('button', { name: 'Search other titles' })[0])

    expect(onSearchMore).toHaveBeenCalledOnce()
  })
})

function renderReleaseSearchDialog({
  items = [],
  loading = false,
  progress = null,
  canSearchMore = false,
  onSearchMore = () => {},
}: {
  items?: TorrentFull[]
  loading?: boolean
  progress?: ReleaseSearchProgress | null
  canSearchMore?: boolean
  onSearchMore?: () => void
} = {}) {
  return render(renderReleaseSearchDialogElement({ items, loading, progress, canSearchMore, onSearchMore }))
}

function renderReleaseSearchDialogElement({
  items,
  loading,
  progress,
  canSearchMore = false,
  onSearchMore = () => {},
}: {
  items: TorrentFull[]
  loading: boolean
  progress: ReleaseSearchProgress | null
  canSearchMore?: boolean
  onSearchMore?: () => void
}) {
  return (
    <ReleaseSearchDialog
      media={media}
      query="Test Movie 2026"
      items={items}
      loading={loading}
      error={null}
      progress={progress}
      canSearchMore={canSearchMore}
      onClose={() => {}}
      onSearch={() => {}}
      onSearchMore={onSearchMore}
      rules={DEFAULT_FULFILMENT_RULES}
      rulesLoading={false}
      target={movieTarget}
    />
  )
}

function mockDesktopMedia(matches: boolean) {
  vi.spyOn(window, 'matchMedia').mockImplementation(
    (query: string) =>
      ({
        matches,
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

const movieTarget: FulfilmentTarget = {
  kind: 'movie',
  subject: { titles: ['Test Movie'], year: '2026', imdbId: null, tmdbId: null },
}

const media: ReleaseSearchMedia = {
  id: 1,
  kind: 'movie',
  title: 'Test Movie',
  originalTitle: 'Test Movie',
  overview: '',
  posterUrl: null,
  backdropUrl: null,
  releaseYear: '2026',
  rating: null,
  genres: [],
}

const releaseSearchProgress: ReleaseSearchProgress = {
  completed: 1,
  total: 3,
  active: 2,
  phase: 'automatic',
  steps: [
    {
      id: 'primary-0-kind-of-blue',
      query: 'Kind of Blue Miles Davis',
      kind: 'original',
      status: 'completed',
      resultCount: 1,
    },
    {
      id: 'primary-1-kind-of-blue-vinyl',
      query: 'Kind of Blue Vinyl',
      kind: 'localized',
      status: 'running',
      resultCount: null,
    },
    {
      id: 'primary-2-kind-of-blue-flac',
      query: 'Kind of Blue FLAC',
      kind: 'english',
      status: 'pending',
      resultCount: null,
    },
  ],
}

const release: TorrentFull = {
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
}
