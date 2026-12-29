import { DEFAULT_FULFILMENT_RULES, type FulfilmentTarget } from '@shared/fulfilment-rules'
import type { ReleaseFull, TorrentFull, UsenetReleaseFull } from '@shared/types/acquisition'
import { ReleaseSearchDialog, type ReleaseSearchMedia } from '@/shared/ui/release-search-dialog'
import '@/app/i18n'
import { fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ReleaseSearchProgress } from '@/shared/lib/release-search'

vi.mock('@/shared/lib/hooks/use-downloader-queries', () => ({
  useDownloaderChoices: () => ({ data: [], error: null, isLoading: false }),
}))

vi.mock('@/shared/lib/hooks/use-storage-queries', () => ({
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
    expect(screen.getByText('1 / 3 indexers answered, 2 still searching')).toBeInTheDocument()
  })
})

describe('ReleaseSearchDialog content', () => {
  it('shows progress instead of filter controls while loading, then shows filters and summary', () => {
    mockDesktopMedia(false)
    const { rerender } = renderReleaseSearchDialog({ items: [], loading: true, progress: releaseSearchProgress })

    expect(screen.getAllByText('1 / 3 indexers answered, 2 still searching').length).toBeGreaterThan(0)
    expect(screen.queryByPlaceholderText('Filter titles or indexers')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Search again' })).not.toBeInTheDocument()
    expect(screen.queryByText(/Showing \d+ \/ \d+ results/)).not.toBeInTheDocument()

    rerender(renderReleaseSearchDialogElement({ items: [], loading: false, progress: null }))

    expect(screen.getAllByPlaceholderText('Filter titles or indexers').length).toBeGreaterThan(0)
    expect(screen.getByRole('button', { name: 'Search again' })).toBeInTheDocument()
    expect(screen.queryByText(/Showing \d+ \/ \d+ results/)).not.toBeInTheDocument()
    expect(screen.getByText('No release passes your rules')).toBeInTheDocument()
  })

  it('marks a known fake, lists it last and does not recommend it [spec: indexing/releases/fake-release-listed-last]', () => {
    mockDesktopMedia(true)
    const title = 'Test Movie 2026 1080p WEB-DL H.264'
    const probableFake = { fileMinutes: 24, filmMinutes: 150 }
    const fake: TorrentFull = { ...release, id: 'release-f', title: `${title} FAKE`, seeders: 900, probableFake }
    const real: TorrentFull = { ...release, id: 'release-r', title: `${title} REAL`, seeders: 20 }
    renderReleaseSearchDialog({ items: [fake, real], loading: false, progress: null })
    const titles = () => screen.getAllByRole('heading', { level: 3 }).map((heading) => heading.textContent)
    expect(titles()).toEqual([real.title, fake.title])
    expect(screen.getAllByText('Probably a fake')).toHaveLength(1)
    expect(screen.getAllByText('Recommended')).toHaveLength(1)
    fireEvent.click(screen.getByRole('tab', { name: /^All/ }))
    expect(titles()).toEqual([real.title, fake.title])
  })

  it('names the sources that failed while others answered', () => {
    mockDesktopMedia(true)
    render(
      <ReleaseSearchDialog
        media={media}
        query="Test Movie 2026"
        items={[{ ...release, indexer: 'Tracker One' }]}
        loading={false}
        error={null}
        failedSources={['Slow Tracker', 'Broken addon']}
        onClose={() => {}}
        onSearch={() => {}}
        rules={DEFAULT_FULFILMENT_RULES}
        rulesLoading={false}
        target={movieTarget}
      />,
    )

    expect(screen.getByText('These sources did not answer: Slow Tracker, Broken addon')).toBeInTheDocument()
  })

  it('shows the place each release was found and filters by indexer or by that place', () => {
    mockDesktopMedia(true)
    const fromChannel: TorrentFull = {
      ...release,
      id: 'release-c',
      indexer: 'NabMux',
      origin: { name: '光影资源分享', url: 'https://t.me/gyzyfx' },
    }
    const fromTracker: TorrentFull = {
      ...release,
      id: 'release-t',
      indexer: 'NabMux',
      origin: { name: 'Tracker One', url: null },
      title: 'Test Movie 2026 1080p BluRay x265',
    }
    const fromYts: TorrentFull = {
      ...release,
      id: 'release-y',
      indexer: 'YTS',
      title: 'Test Movie 2026 1080p BluRay',
    }
    renderReleaseSearchDialog({ items: [fromChannel, fromTracker, fromYts], loading: false, progress: null })

    expect(screen.getByRole('link', { name: 'NabMux · 光影资源分享' })).toHaveAttribute('href', 'https://t.me/gyzyfx')
    expect(screen.getByText('NabMux · Tracker One', { selector: 'span' })).toBeInTheDocument()
    expect(screen.getByText('YTS', { selector: 'span' })).toBeInTheDocument()

    fireEvent.click(screen.getByRole('combobox', { name: 'All sources' }))

    expect(screen.getAllByRole('option').map((option) => option.textContent?.trim())).toEqual([
      'All sources',
      'NabMux (2)',
      'Tracker One (1)',
      '光影资源分享 (1)',
      'YTS (1)',
    ])

    const tracker = screen.getByRole('option', { name: 'Tracker One (1)' })
    fireEvent.pointerDown(tracker, { pointerType: 'mouse', button: 0 })
    fireEvent.click(tracker, { detail: 1 })

    expect(screen.getByText('Test Movie 2026 1080p BluRay x265')).toBeInTheDocument()
    expect(screen.queryByText(release.title)).toBeNull()
    expect(screen.queryByText('Test Movie 2026 1080p BluRay')).toBeNull()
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
    expect(screen.getAllByText('1 / 3 indexers answered, 2 still searching').length).toBeGreaterThan(0)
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

  it('shows a Usenet release with its grabs and group, marked as Usenet, offering no download [spec: indexing/indexers/usenet-release-row]', () => {
    mockDesktopMedia(false)
    const { sourceType: _, ...rest } = release
    const usenet: UsenetReleaseFull = {
      ...rest,
      id: 'usenet-1',
      title: 'Test Movie 2026 1080p BluRay x265',
      indexer: 'NZB Index',
      seeders: null,
      leechers: null,
      sourceType: 'usenet',
      grabs: 412,
      group: 'alt.binaries.movies',
      poster: 'poster@example.com',
    }
    renderReleaseSearchDialog({ items: [usenet, release], loading: false, progress: null })

    expect(screen.queryByText(usenet.title)).toBeNull()
    fireEvent.click(screen.getByRole('tab', { name: /^All/ }))

    const row = screen.getByText(usenet.title).closest('[data-slot="card"]') as HTMLElement
    expect(within(row).getByText('412 grabs')).toBeInTheDocument()
    expect(within(row).getByText('alt.binaries.movies')).toBeInTheDocument()
    expect(within(row).getByText('Usenet')).toBeInTheDocument()
    expect(within(row).getByText('Usenet cannot be downloaded yet')).toBeInTheDocument()
    expect(within(row).queryByText(/seeders/)).toBeNull()
    expect(within(row).getByRole('button', { name: 'Usenet releases cannot be downloaded yet' })).toBeDisabled()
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
})

function renderReleaseSearchDialog({
  items = [],
  loading = false,
  progress = null,
}: {
  items?: ReleaseFull[]
  loading?: boolean
  progress?: ReleaseSearchProgress | null
} = {}) {
  return render(renderReleaseSearchDialogElement({ items, loading, progress }))
}

function renderReleaseSearchDialogElement({
  items,
  loading,
  progress,
}: {
  items: ReleaseFull[]
  loading: boolean
  progress: ReleaseSearchProgress | null
}) {
  return (
    <ReleaseSearchDialog
      media={media}
      query="Test Movie 2026"
      items={items}
      loading={loading}
      error={null}
      progress={progress}
      onClose={() => {}}
      onSearch={() => {}}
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
