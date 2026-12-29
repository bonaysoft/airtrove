import type { FulfilmentRules, FulfilmentTarget, RejectionReason } from '@shared/fulfilment-rules'
import { releaseSourceLabel } from '@shared/indexer-search'
import type { IngestOffer } from '@shared/ingest-plan'
import {
  analyzeIndexerRelease,
  compareIndexerReleasesByRecommendation,
  type IndexerReleaseAnalysis,
  type ReleaseSourceTier,
} from '@shared/release-analysis'
import type {
  DownloadWorkLabel,
  IngestAttemptFailedProblem,
  IngestDestinationSummary,
  ReleaseFull,
  ShareReleaseFull,
} from '@shared/types/acquisition'
import type { MediaSearchItem } from '@shared/types/metadata'
import type { StorageChoice } from '@shared/types/storage'
import { useQueryClient } from '@tanstack/react-query'
import dayjs from 'dayjs'
import type { TFunction } from 'i18next'
import {
  AlertTriangle,
  Copy,
  Database,
  Download,
  ExternalLink,
  HardDrive,
  LoaderCircle,
  RefreshCw,
  Search,
  ServerOff,
  Settings,
  SlidersHorizontal,
  Sparkles,
} from 'lucide-react'
import type { ReactNode } from 'react'
import { createContext, useContext, useEffect, useId, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'
import { formatClock } from '@/features/music/music-format'
import {
  ApiError,
  createDownload,
  createIngestAttempt,
  createRequestAttempt,
  getTorrentResourceRef,
} from '@/shared/api'
import { downloadActionError } from '@/shared/lib/download-labels'
import { useIngestDestinations, useStorageChoices } from '@/shared/lib/hooks/use-storage-queries'
import { startLocalDownload } from '@/shared/lib/local-download'
import { queryKeys } from '@/shared/lib/query-keys'
import type { ReleaseSearchProgress, ShareSearchState } from '@/shared/lib/release-search'
import {
  automaticDestination,
  fakesLast,
  judgeReleases,
  type ReleaseVerdict,
  releaseIngestOffers,
} from '@/shared/lib/release-search-verdicts'
import { cn, formatBytes } from '@/shared/lib/utils'
import { Alert, AlertDescription, AlertTitle } from '@/shared/ui/alert'
import { Badge } from '@/shared/ui/badge'
import { Button } from '@/shared/ui/button'
import { Card, CardContent } from '@/shared/ui/card'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/shared/ui/dialog'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuTrigger,
} from '@/shared/ui/dropdown-menu'
import { Input } from '@/shared/ui/input'
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from '@/shared/ui/select'
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@/shared/ui/sheet'
import { Skeleton } from '@/shared/ui/skeleton'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/shared/ui/tooltip'

export interface ReleaseSearchMedia extends MediaSearchItem {
  downloadCategory?: string
}

export interface ReleaseSearchError {
  title: string
  description: string
  action: string
  tone: 'configuration' | 'connection' | 'generic'
}

type ReleaseSort = 'best' | 'seeders' | 'date' | 'size-desc' | 'size-asc'
type ReleaseTab = 'matches' | 'all'
type ReleaseQuality = 'all' | '2160p' | '1080p' | '720p' | 'other'
type ReleaseSourceFilter = 'all' | 'high' | 'watchable' | 'low' | 'unknown'

interface ReleaseSearchContentProps {
  media: ReleaseSearchMedia
  query: string
  items: ReleaseFull[]
  loading: boolean
  error: ReleaseSearchError | null
  progress?: ReleaseSearchProgress | null
  onSearch: () => void
  onConfigureIndexers?: () => void
  onConfigureRules?: () => void
  rules: FulfilmentRules | null
  rulesLoading: boolean
  rulesFailed: boolean
  target: FulfilmentTarget
  requestId?: string
  notice?: ReactNode
  withShares?: boolean
  shareSearch?: ShareSearchState | null
  failedSources?: string[]
}

const DownloadWorkContext = createContext<DownloadWorkLabel | undefined>(undefined)

export function ReleaseSearchDialog({
  media,
  query,
  items,
  loading,
  error,
  progress,
  onClose,
  onSearch,
  onConfigureIndexers,
  onConfigureRules,
  rules,
  rulesLoading,
  rulesFailed = false,
  target,
  requestId,
  work,
  notice = null,
  withShares = false,
  shareSearch = null,
  failedSources = [],
}: {
  media: ReleaseSearchMedia
  query: string
  items: ReleaseFull[]
  loading: boolean
  error: ReleaseSearchError | null
  progress?: ReleaseSearchProgress | null
  onClose: () => void
  onSearch: () => void
  onConfigureIndexers?: () => void
  onConfigureRules?: () => void
  rules: FulfilmentRules | null
  rulesLoading: boolean
  rulesFailed?: boolean
  target: FulfilmentTarget
  requestId?: string
  work?: DownloadWorkLabel
  notice?: ReactNode
  withShares?: boolean
  shareSearch?: ShareSearchState | null
  failedSources?: string[]
}) {
  const isDesktop = useIsDesktop()
  useFixedBodyScrollLock(!isDesktop)

  const content = (
    <DownloadWorkContext.Provider value={work}>
      <ReleaseSearchContent
        media={media}
        query={query}
        items={items}
        loading={loading}
        error={error}
        progress={progress}
        onSearch={onSearch}
        onConfigureIndexers={onConfigureIndexers}
        onConfigureRules={onConfigureRules}
        rules={rules}
        rulesLoading={rulesLoading}
        rulesFailed={rulesFailed}
        target={target}
        requestId={requestId}
        notice={notice}
        withShares={withShares}
        shareSearch={shareSearch}
        failedSources={failedSources}
      />
    </DownloadWorkContext.Provider>
  )

  if (isDesktop) {
    return (
      <Dialog open onOpenChange={(open) => (!open ? onClose() : undefined)}>
        <DialogContent className="h-[calc(100dvh-4rem)] max-w-6xl gap-0 overflow-hidden p-0 sm:max-w-6xl">
          {content}
        </DialogContent>
      </Dialog>
    )
  }

  return (
    <Sheet open onOpenChange={(open) => (!open ? onClose() : undefined)}>
      <SheetContent
        side="bottom"
        className="mx-auto max-h-[calc(100dvh-1rem)] w-full touch-pan-y gap-0 overflow-hidden overscroll-contain rounded-t-xl border bg-background p-0 data-[side=bottom]:h-[calc(100dvh-1rem)]"
      >
        {content}
      </SheetContent>
    </Sheet>
  )
}

function ReleaseSearchContent({
  media,
  query,
  items,
  loading,
  error,
  progress,
  onSearch,
  onConfigureIndexers,
  onConfigureRules,
  rules,
  rulesLoading,
  rulesFailed,
  target,
  requestId,
  notice = null,
  withShares = false,
  shareSearch = null,
  failedSources = [],
}: ReleaseSearchContentProps) {
  const { t } = useTranslation()
  const [tab, setTab] = useState<ReleaseTab>('matches')
  const [keyword, setKeyword] = useState('')
  const [indexer, setIndexer] = useState('all')
  const [quality, setQuality] = useState<ReleaseQuality>('all')
  const [sourceFilter, setSourceFilter] = useState<ReleaseSourceFilter>('all')
  const [sort, setSort] = useState<ReleaseSort>('best')
  const [filtersOpen, setFiltersOpen] = useState(false)
  const storages = useStorageChoices()
  const ingestMode = Boolean(requestId) || withShares
  const destinations = useIngestDestinations(ingestMode)
  const ingestDestinations = destinations.data ?? []
  // [spec: requests/manual-ingest-methods]
  const automatic = ingestMode ? automaticDestination(ingestDestinations, target) : null
  const indexers = getReleaseIndexers(items)
  // [spec: requests/manual-ingest-order]
  const judged = useMemo(
    () =>
      rules ? judgeReleases(rules, target, items, ingestMode ? (automatic?.capabilities ?? null) : undefined) : null,
    [rules, target, items, ingestMode, automatic],
  )
  const selectedIds = useMemo(
    () => new Set(selectReleases({ items, keyword, indexer, quality, sourceFilter }).map((item) => item.id)),
    [items, keyword, indexer, quality, sourceFilter],
  )
  const allItems = useMemo(() => {
    const sorted = sortReleases(
      items.filter((item) => selectedIds.has(item.id)),
      sort,
    )
    return sort === 'best' ? fakesLast(sorted) : sorted
  }, [items, selectedIds, sort])
  const matchedItems = useMemo(
    () => (judged ? judged.matched.filter((item) => selectedIds.has(item.id)) : []),
    [judged, selectedIds],
  )
  const rows = tab === 'matches' ? matchedItems : allItems
  const matchCount = judged?.matched.length ?? 0
  const status = getReleaseStatus({ loading, error, progress, t })
  const hasFilters = keyword.trim().length > 0 || indexer !== 'all' || quality !== 'all' || sourceFilter !== 'all'
  const showFilters = !loading
  const enabledStorages = (storages.data ?? []).filter((item) => item.isEnabled)
  const sortMode: 'rules' | 'manual' = tab === 'matches' ? 'rules' : 'manual'

  function clearFilters() {
    setKeyword('')
    setIndexer('all')
    setQuality('all')
    setSourceFilter('all')
  }

  const filters = showFilters ? (
    <ReleaseFilterControls
      keyword={keyword}
      indexer={indexer}
      quality={quality}
      sourceFilter={sourceFilter}
      sort={sort}
      sortMode={sortMode}
      indexers={indexers}
      loading={loading}
      error={error}
      onKeywordChange={setKeyword}
      onIndexerChange={setIndexer}
      onQualityChange={setQuality}
      onSourceFilterChange={setSourceFilter}
      onSortChange={setSort}
      onSearch={onSearch}
    />
  ) : null
  const summary = (
    <ReleaseSearchSummary
      loading={loading}
      error={error}
      shown={rows.length}
      total={tab === 'matches' ? matchCount : items.length}
      hasFilters={hasFilters}
      rulesLine={tab === 'matches' && rules ? describeRules(rules, target, t) : undefined}
      onConfigureRules={tab === 'matches' ? onConfigureRules : undefined}
      onClearFilters={clearFilters}
    />
  )
  const mobileFilters = showFilters ? (
    <ReleaseMobileFilterSheet
      open={filtersOpen}
      onOpenChange={setFiltersOpen}
      keyword={keyword}
      indexer={indexer}
      quality={quality}
      sourceFilter={sourceFilter}
      sort={sort}
      sortMode={sortMode}
      indexers={indexers}
      hasFilters={hasFilters}
      loading={loading}
      error={error}
      onKeywordChange={setKeyword}
      onIndexerChange={setIndexer}
      onQualityChange={setQuality}
      onSourceFilterChange={setSourceFilter}
      onSortChange={setSort}
      onSearch={onSearch}
      onClearFilters={clearFilters}
    />
  ) : null

  const summaryShown = hasSummaryContent({
    loading,
    error: Boolean(error),
    total: tab === 'matches' ? matchCount : items.length,
    hasFilters,
  })

  return (
    <div tabIndex={-1} className="flex h-full min-h-0 flex-col overflow-hidden bg-background outline-none">
      <ReleaseSearchHeader
        media={media}
        query={query}
        status={status}
        tab={tab}
        onTabChange={setTab}
        matchCount={matchCount}
        allCount={items.length}
        showFilters={showFilters}
        onOpenFilters={() => setFiltersOpen(true)}
      />

      {showFilters || summaryShown ? (
        <div className="hidden border-b bg-muted/30 px-4 py-2 md:block sm:px-5">
          {filters}
          {summary}
        </div>
      ) : null}

      {summaryShown ? <div className="border-b bg-muted/30 px-4 py-1.5 md:hidden">{summary}</div> : null}

      {notice ? <div className="border-b px-4 py-2 sm:px-5">{notice}</div> : null}

      {shareSearch === 'unconfigured' || shareSearch === 'failed' ? (
        <ShareSearchNotice state={shareSearch} onConfigureIndexers={onConfigureIndexers} />
      ) : null}

      {/* [spec: indexing/anynab/searched-manually] [spec: indexing/search/manual-streamed] */}
      {failedSources.length ? (
        <p role="status" className="border-b px-4 py-2 text-[13px] text-ink-3 sm:px-5">
          {t('releaseSearchFailedSources', { sources: failedSources.join(', ') })}
        </p>
      ) : null}

      <div className="min-h-0 flex-1 overflow-auto overscroll-contain p-4 sm:p-5">
        <ReleasePanel
          items={rows}
          tab={tab}
          verdicts={judged?.verdicts}
          loading={loading}
          progress={progress}
          error={error}
          onRetry={onSearch}
          filtered={hasFilters}
          storages={enabledStorages}
          storagesLoading={storages.isLoading}
          ingestDestinations={ingestDestinations}
          automaticStorageId={automatic?.storageId ?? null}
          destinationsLoading={destinations.isPending && ingestMode}
          onConfigureIndexers={onConfigureIndexers}
          requestId={requestId}
          withShares={withShares}
          empty={
            tab === 'matches' ? (
              <ReleaseMatchesEmpty
                pending={rulesLoading}
                failed={rulesFailed}
                total={items.length}
                rejections={judged?.rejections ?? []}
                onSeeAll={() => setTab('all')}
                onConfigureRules={onConfigureRules}
              />
            ) : null
          }
        />
      </div>

      {mobileFilters}
    </div>
  )
}

function ReleaseTabs({
  tab,
  matchCount,
  allCount,
  onTabChange,
}: {
  tab: ReleaseTab
  matchCount: number
  allCount: number
  onTabChange: (tab: ReleaseTab) => void
}) {
  const { t } = useTranslation()
  const tabs: Array<{ value: ReleaseTab; label: string; count: number }> = [
    { value: 'matches', label: t('releaseMatchesTab'), count: matchCount },
    { value: 'all', label: t('releaseAllTab'), count: allCount },
  ]

  return (
    <div
      role="tablist"
      aria-label={t('releaseSearchTabs')}
      className="flex items-center gap-0.5 rounded-full bg-muted p-[3px]"
    >
      {tabs.map((option) => {
        const active = option.value === tab
        return (
          <button
            key={option.value}
            type="button"
            role="tab"
            aria-selected={active}
            onClick={() => onTabChange(option.value)}
            className={cn(
              'inline-flex h-8 items-center gap-1.5 rounded-full px-3.5 font-semibold text-[13.5px] outline-none transition-colors focus-visible:ring-3 focus-visible:ring-ring/50',
              active ? 'bg-card text-foreground shadow-xs' : 'text-muted-foreground hover:text-foreground',
            )}
          >
            {option.label}
            <span className={cn('text-[12px] tabular-nums', active ? 'text-primary' : 'opacity-70')}>
              {option.count}
            </span>
          </button>
        )
      })}
    </div>
  )
}

function ReleaseMatchesEmpty({
  pending,
  failed,
  total,
  rejections,
  onSeeAll,
  onConfigureRules,
}: {
  pending: boolean
  failed: boolean
  total: number
  rejections: Array<{ reason: RejectionReason; count: number }>
  onSeeAll: () => void
  onConfigureRules?: () => void
}) {
  const { t } = useTranslation()
  const title = pending ? t('releaseMatchesReadingRules') : failed ? t('rulesLoadFailed') : t('releaseNoMatchTitle')

  return (
    <Card className="flex min-h-64 items-center justify-center p-6 text-center animate-in fade-in-0 slide-in-from-bottom-2 duration-300">
      <CardContent className="flex max-w-md flex-col items-center px-0">
        <div className="flex size-12 items-center justify-center rounded-full bg-muted text-muted-foreground">
          {pending ? <LoaderCircle className="size-5 animate-spin" /> : <Search className="size-5" />}
        </div>
        <h3 className="mt-4 font-semibold">{title}</h3>
        {pending || failed ? null : (
          <p className="mt-2 text-muted-foreground text-sm">
            {total > 0 ? t('releaseNoMatchFound', { count: total }) : t('releaseNoMatchNothingFound')}
          </p>
        )}
        {!pending && !failed && rejections.length > 0 ? (
          <ul className="mt-3 space-y-1 text-left text-muted-foreground text-sm">
            {rejections.slice(0, 4).map((item) => (
              <li key={item.reason}>
                · {t(`rejection_${item.reason}`)} <span className="tabular-nums opacity-70">×{item.count}</span>
              </li>
            ))}
          </ul>
        ) : null}
        {pending ? null : (
          <div className="mt-5 flex flex-wrap justify-center gap-2">
            {total > 0 ? (
              <Button type="button" size="sm" onClick={onSeeAll}>
                {t('releaseSeeAll', { count: total })}
              </Button>
            ) : null}
            {onConfigureRules ? (
              <Button type="button" size="sm" variant="outline" onClick={onConfigureRules}>
                {t('releaseAdjustRules')}
              </Button>
            ) : null}
          </div>
        )}
      </CardContent>
    </Card>
  )
}

function describeRules(
  rules: FulfilmentRules,
  target: FulfilmentTarget,
  t: (key: string, options?: Record<string, unknown>) => string,
): string[] {
  if (target.kind === 'music') {
    return [
      rules.music.formats.filter(Boolean).map(gradeLabel).join(' → '),
      t('rulesSeeders', { count: rules.music.minSeeders }),
    ]
  }
  if (target.kind === 'book') {
    return target.bookFormat === 'audiobook'
      ? [gradeLabel(rules.book.audiobookFormat)]
      : [rules.book.ebookFormats.filter(Boolean).map(gradeLabel).join(' → ')]
  }

  const video = rules.video
  const parts = [
    video.tiers.filter(Boolean).map(gradeLabel).join(' → '),
    t('rulesSeeders', { count: video.minSeeders }),
  ]
  if (video.maxSizeGb !== null) parts.push(`≤ ${video.maxSizeGb} GB`)
  if (video.excludedWords.length > 0) parts.push(`${t('rulesTokenExcluded')}: ${video.excludedWords.join(', ')}`)
  if (video.subtitles === 'require-chinese') parts.push(t('releaseRuleChinese'))
  return parts
}

const GRADE_LABELS: Record<string, string> = {
  '2160p-hdr': '4K HDR',
  '2160p': '4K',
  '1080p': '1080p',
  '720p': '720p',
  flac: 'FLAC',
  'mp3-320': 'MP3 320',
  mp3: 'MP3',
  epub: 'EPUB',
  pdf: 'PDF',
  mobi: 'MOBI',
  azw3: 'AZW3',
  m4b: 'M4B',
}

function gradeLabel(grade: string | null | undefined): string {
  if (!grade) return ''
  return GRADE_LABELS[grade] ?? grade.toUpperCase()
}

function ReleaseSearchHeader({
  media,
  query,
  showFilters,
  status,
  tab,
  onTabChange,
  matchCount,
  allCount,
  onOpenFilters,
}: {
  media: ReleaseSearchMedia
  query: string
  showFilters: boolean
  status: ReleaseStatusPillValue | null
  tab: ReleaseTab
  onTabChange: (tab: ReleaseTab) => void
  matchCount: number
  allCount: number
  onOpenFilters: () => void
}) {
  const { t } = useTranslation()

  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 border-b bg-card pt-2.5 pr-14 pb-2 pl-4 sm:pr-16 sm:pl-5">
      <div className="min-w-0 flex-1">
        <ReleaseTitle media={media} query={query} titleKind="dialog" />
      </div>
      <ReleaseStatusPill status={status} />
      <div className="flex w-full items-center gap-2 md:w-auto">
        <ReleaseTabs tab={tab} matchCount={matchCount} allCount={allCount} onTabChange={onTabChange} />
        <span className="flex-1 md:hidden" />
        {showFilters ? (
          <Button
            type="button"
            variant="outline"
            size="icon"
            className="shrink-0 md:hidden"
            onClick={onOpenFilters}
            aria-label={t('filters')}
            title={t('filters')}
          >
            <SlidersHorizontal />
          </Button>
        ) : null}
      </div>
    </div>
  )
}

function ReleaseFilterControls({
  keyword,
  indexer,
  quality,
  sourceFilter,
  sort,
  sortMode,
  indexers,
  loading,
  error,
  stacked,
  onKeywordChange,
  onIndexerChange,
  onQualityChange,
  onSourceFilterChange,
  onSortChange,
  onSearch,
}: {
  keyword: string
  indexer: string
  quality: ReleaseQuality
  sourceFilter: ReleaseSourceFilter
  sort: ReleaseSort
  sortMode: 'rules' | 'manual'
  indexers: ReleaseIndexerOption[]
  loading: boolean
  error: ReleaseSearchError | null
  stacked?: boolean
  onKeywordChange: (value: string) => void
  onIndexerChange: (value: string) => void
  onQualityChange: (value: ReleaseQuality) => void
  onSourceFilterChange: (value: ReleaseSourceFilter) => void
  onSortChange: (value: ReleaseSort) => void
  onSearch: () => void
}) {
  const { t } = useTranslation()
  const keywordId = useId()
  const indexerItems = [
    { label: t('allIndexers'), value: 'all' },
    ...indexers.map((item) => ({ label: item.label, value: item.value })),
  ]
  const qualityItems = [
    { label: t('allQualities'), value: 'all' },
    { label: '2160p / 4K', value: '2160p' },
    { label: '1080p', value: '1080p' },
    { label: '720p', value: '720p' },
    { label: t('otherQuality'), value: 'other' },
  ]
  const sourceItems = [
    { label: t('allSources'), value: 'all' },
    { label: t('highQualitySources'), value: 'high' },
    { label: t('watchableSources'), value: 'watchable' },
    { label: t('lowQualitySources'), value: 'low' },
    { label: t('unknownSources'), value: 'unknown' },
  ]
  const sortItems = [
    { label: t('sortByBest'), value: 'best' },
    { label: t('sortBySeeders'), value: 'seeders' },
    { label: t('sortByDate'), value: 'date' },
    { label: t('sortByLargest'), value: 'size-desc' },
    { label: t('sortBySmallest'), value: 'size-asc' },
  ]

  return (
    <div
      className={cn(
        'grid gap-2 lg:grid-cols-[minmax(220px,1fr)_minmax(140px,180px)_minmax(130px,160px)] lg:items-center xl:grid-cols-[minmax(180px,1fr)_minmax(120px,140px)_minmax(110px,130px)_minmax(120px,140px)_minmax(130px,150px)_auto]',
        stacked && 'flex flex-col gap-3',
      )}
    >
      <div className="min-w-0">
        <label
          htmlFor={keywordId}
          className={cn('mb-1 block font-medium text-muted-foreground text-xs', !stacked && 'sr-only')}
        >
          {t('filterReleases')}
        </label>
        <div className="relative min-w-0">
          <Search className="-translate-y-1/2 pointer-events-none absolute top-1/2 left-2.5 size-4 text-muted-foreground" />
          <Input
            id={keywordId}
            type="search"
            value={keyword}
            onChange={(event) => onKeywordChange(event.target.value)}
            placeholder={t('filterReleases')}
            className="pl-8"
          />
        </div>
      </div>

      <ReleaseSelectField label={t('allIndexers')} stacked={stacked}>
        <Select items={indexerItems} value={indexer} onValueChange={(value) => onIndexerChange(value || 'all')}>
          <SelectTrigger className="w-full" aria-label={t('allIndexers')}>
            <SelectValue placeholder={t('allIndexers')} />
          </SelectTrigger>
          <SelectContent align="start" alignItemWithTrigger={false}>
            <SelectGroup>
              <SelectItem value="all">{t('allIndexers')}</SelectItem>
              {indexers.map((item) => (
                <SelectItem key={item.value} value={item.value} className={cn(item.nested && 'pl-6')}>
                  {item.label}
                </SelectItem>
              ))}
            </SelectGroup>
          </SelectContent>
        </Select>
      </ReleaseSelectField>

      <ReleaseSelectField label={t('allQualities')} stacked={stacked}>
        <Select
          items={qualityItems}
          value={quality}
          onValueChange={(value) => onQualityChange((value || 'all') as ReleaseQuality)}
        >
          <SelectTrigger className="w-full" aria-label={t('allQualities')}>
            <SelectValue placeholder={t('allQualities')} />
          </SelectTrigger>
          <SelectContent align="start" alignItemWithTrigger={false}>
            <SelectGroup>
              <SelectItem value="all">{t('allQualities')}</SelectItem>
              <SelectItem value="2160p">2160p / 4K</SelectItem>
              <SelectItem value="1080p">1080p</SelectItem>
              <SelectItem value="720p">720p</SelectItem>
              <SelectItem value="other">{t('otherQuality')}</SelectItem>
            </SelectGroup>
          </SelectContent>
        </Select>
      </ReleaseSelectField>

      <ReleaseSelectField label={t('sortReleases')} stacked={stacked}>
        {sortMode === 'rules' ? (
          <span className="inline-flex h-9 items-center gap-1.5 rounded-md border border-input bg-muted/40 px-3 font-medium text-[13px] text-muted-foreground">
            <Sparkles className="size-3.5" aria-hidden="true" />
            {t('releaseSortByRules')}
          </span>
        ) : (
          <Select
            items={sortItems}
            value={sort}
            onValueChange={(value) => onSortChange((value || 'best') as ReleaseSort)}
          >
            <SelectTrigger className="w-full" aria-label={t('sortReleases')}>
              <SelectValue placeholder={t('sortReleases')} />
            </SelectTrigger>
            <SelectContent align="start" alignItemWithTrigger={false}>
              <SelectGroup>
                <SelectItem value="best">{t('sortByBest')}</SelectItem>
                <SelectItem value="seeders">{t('sortBySeeders')}</SelectItem>
                <SelectItem value="date">{t('sortByDate')}</SelectItem>
                <SelectItem value="size-desc">{t('sortByLargest')}</SelectItem>
                <SelectItem value="size-asc">{t('sortBySmallest')}</SelectItem>
              </SelectGroup>
            </SelectContent>
          </Select>
        )}
      </ReleaseSelectField>

      <ReleaseSelectField label={t('allSources')} stacked={stacked}>
        <Select
          items={sourceItems}
          value={sourceFilter}
          onValueChange={(value) => onSourceFilterChange((value || 'all') as ReleaseSourceFilter)}
        >
          <SelectTrigger className="w-full" aria-label={t('allSources')}>
            <SelectValue placeholder={t('allSources')} />
          </SelectTrigger>
          <SelectContent align="start" alignItemWithTrigger={false}>
            <SelectGroup>
              <SelectItem value="all">{t('allSources')}</SelectItem>
              <SelectItem value="high">{t('highQualitySources')}</SelectItem>
              <SelectItem value="watchable">{t('watchableSources')}</SelectItem>
              <SelectItem value="low">{t('lowQualitySources')}</SelectItem>
              <SelectItem value="unknown">{t('unknownSources')}</SelectItem>
            </SelectGroup>
          </SelectContent>
        </Select>
      </ReleaseSelectField>

      <Button
        type="button"
        onClick={onSearch}
        variant={error ? 'default' : 'outline'}
        className={cn('w-full', !stacked && 'lg:justify-self-end')}
        disabled={loading}
      >
        {loading ? (
          <LoaderCircle data-icon="inline-start" className="animate-spin" />
        ) : (
          <RefreshCw data-icon="inline-start" />
        )}
        {error ? t('retrySearch') : t('searchAgain')}
      </Button>
    </div>
  )
}

function ReleaseSelectField({ children, label, stacked }: { children: ReactNode; label: string; stacked?: boolean }) {
  return (
    <div className="min-w-0">
      <span className={cn('mb-1 block font-medium text-muted-foreground text-xs', !stacked && 'sr-only')}>{label}</span>
      {children}
    </div>
  )
}

function hasSummaryContent({
  loading,
  error,
  total,
  hasFilters,
}: {
  loading: boolean
  error: boolean
  total: number
  hasFilters: boolean
}): boolean {
  if (loading || error) return false
  return total > 0 || hasFilters
}

function ReleaseSearchSummary({
  loading,
  error,
  shown,
  total,
  hasFilters,
  rulesLine,
  onConfigureRules,
  onClearFilters,
}: {
  loading: boolean
  error: ReleaseSearchError | null
  shown: number
  total: number
  hasFilters: boolean
  rulesLine?: string[]
  onConfigureRules?: () => void
  onClearFilters: () => void
}) {
  const { t } = useTranslation()

  if (loading || error) return null

  if (total === 0 && !hasFilters) return null

  return (
    <div className="flex min-h-6 flex-wrap items-center gap-x-2 gap-y-1 text-[11.5px] text-muted-foreground md:mt-1.5">
      {total > 0 ? (
        <>
          <SlidersHorizontal className="size-3.5 shrink-0" />
          <span>{t('showingReleases', { shown, total })}</span>
        </>
      ) : null}
      {hasFilters ? (
        <Button type="button" variant="ghost" size="sm" className="h-5 px-1.5 text-[11.5px]" onClick={onClearFilters}>
          {t('clearFilters')}
        </Button>
      ) : null}
      {rulesLine?.length ? (
        <span className="hidden min-w-0 items-center gap-x-2 md:inline-flex">
          <span className="text-ink-3/60">·</span>
          {rulesLine.map((part) => (
            <span key={part} className="truncate">
              {part}
            </span>
          ))}
          {onConfigureRules ? (
            <button
              type="button"
              onClick={onConfigureRules}
              className="shrink-0 font-medium text-primary outline-none hover:underline focus-visible:ring-3 focus-visible:ring-ring/50"
            >
              {t('releaseAdjustRules')}
            </button>
          ) : null}
        </span>
      ) : null}
    </div>
  )
}

function ReleaseMobileFilterSheet({
  open,
  onOpenChange,
  keyword,
  indexer,
  quality,
  sourceFilter,
  sort,
  sortMode,
  indexers,
  hasFilters,
  loading,
  error,
  onKeywordChange,
  onIndexerChange,
  onQualityChange,
  onSourceFilterChange,
  onSortChange,
  onSearch,
  onClearFilters,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  keyword: string
  indexer: string
  quality: ReleaseQuality
  sourceFilter: ReleaseSourceFilter
  sort: ReleaseSort
  sortMode: 'rules' | 'manual'
  indexers: ReleaseIndexerOption[]
  hasFilters: boolean
  loading: boolean
  error: ReleaseSearchError | null
  onKeywordChange: (value: string) => void
  onIndexerChange: (value: string) => void
  onQualityChange: (value: ReleaseQuality) => void
  onSourceFilterChange: (value: ReleaseSourceFilter) => void
  onSortChange: (value: ReleaseSort) => void
  onSearch: () => void
  onClearFilters: () => void
}) {
  const { t } = useTranslation()

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent side="bottom" className="max-h-[86dvh] overflow-y-auto rounded-t-xl">
        <SheetHeader>
          <SheetTitle>{t('filters')}</SheetTitle>
          <SheetDescription>{t('filterReleases')}</SheetDescription>
        </SheetHeader>
        <div className="px-4 pb-4">
          <ReleaseFilterControls
            keyword={keyword}
            indexer={indexer}
            quality={quality}
            sourceFilter={sourceFilter}
            sort={sort}
            sortMode={sortMode}
            indexers={indexers}
            loading={loading}
            error={error}
            stacked
            onKeywordChange={onKeywordChange}
            onIndexerChange={onIndexerChange}
            onQualityChange={onQualityChange}
            onSourceFilterChange={onSourceFilterChange}
            onSortChange={onSortChange}
            onSearch={onSearch}
          />
          <div className="mt-4 grid grid-cols-2 gap-2">
            <Button type="button" variant="outline" disabled={!hasFilters} onClick={onClearFilters}>
              {t('clearFilters')}
            </Button>
            <Button type="button" onClick={() => onOpenChange(false)}>
              {t('save')}
            </Button>
          </div>
        </div>
      </SheetContent>
    </Sheet>
  )
}

function ReleaseTitle({
  media,
  query,
  titleKind,
}: {
  media: ReleaseSearchMedia
  query: string
  titleKind: 'dialog' | 'sheet'
}) {
  const titleClassName = 'truncate font-semibold text-[15px] leading-tight'
  const descriptionClassName = 'truncate text-[11.5px] leading-tight'
  const thumb = (
    <span className="size-8 shrink-0 overflow-hidden rounded-md bg-primary/10 ring-1 ring-ink/5">
      {media.posterUrl ? (
        <img src={media.posterUrl} alt="" referrerPolicy="no-referrer" className="size-full object-cover" />
      ) : (
        <span className="grid size-full place-items-center text-primary">
          <Database className="size-4" />
        </span>
      )}
    </span>
  )

  return (
    <div className="flex min-w-0 items-center gap-2.5">
      {thumb}
      <div className="min-w-0">
        {titleKind === 'sheet' ? (
          <SheetHeader className="gap-0 p-0">
            <SheetTitle className={titleClassName}>{media.title}</SheetTitle>
            <SheetDescription className={descriptionClassName}>{query}</SheetDescription>
          </SheetHeader>
        ) : (
          <DialogHeader className="gap-0">
            <DialogTitle className={titleClassName}>{media.title}</DialogTitle>
            <DialogDescription className={descriptionClassName}>{query}</DialogDescription>
          </DialogHeader>
        )}
      </div>
    </div>
  )
}

function useIsDesktop() {
  const [isDesktop, setIsDesktop] = useState(() =>
    typeof window === 'undefined' ? false : window.matchMedia('(min-width: 768px)').matches,
  )

  useEffect(() => {
    const query = window.matchMedia('(min-width: 768px)')
    const update = () => setIsDesktop(query.matches)
    update()
    query.addEventListener('change', update)
    return () => query.removeEventListener('change', update)
  }, [])

  return isDesktop
}

function useFixedBodyScrollLock(enabled: boolean) {
  useEffect(() => {
    if (!enabled) return

    const { body } = document
    const scrollX = window.scrollX
    const scrollY = window.scrollY
    const previous = {
      left: body.style.left,
      position: body.style.position,
      right: body.style.right,
      top: body.style.top,
      width: body.style.width,
    }

    body.style.position = 'fixed'
    body.style.top = `-${scrollY}px`
    body.style.left = `-${scrollX}px`
    body.style.right = '0'
    body.style.width = '100%'

    return () => {
      body.style.position = previous.position
      body.style.top = previous.top
      body.style.left = previous.left
      body.style.right = previous.right
      body.style.width = previous.width
      window.scrollTo(scrollX, scrollY)
    }
  }, [enabled])
}

interface ReleaseStatusPillValue {
  icon: ReactNode
  label: string
  className: string
}

function getReleaseStatus({
  loading,
  error,
  progress,
  t,
}: {
  loading: boolean
  error: ReleaseSearchError | null
  progress?: ReleaseSearchProgress | null
  t: (key: string) => string
}): ReleaseStatusPillValue | null {
  if (loading) {
    return {
      icon: <LoaderCircle className="size-3.5 animate-spin" />,
      label: progress?.total ? `${progress.completed}/${progress.total}` : t('searchingIndexers'),
      className: 'bg-primary/10 text-primary',
    }
  }

  if (error) {
    return {
      icon:
        error.tone === 'configuration' ? <ServerOff className="size-3.5" /> : <AlertTriangle className="size-3.5" />,
      label: error.tone === 'configuration' ? t('configurationNeeded') : t('searchUnavailable'),
      className: 'bg-destructive/10 text-destructive',
    }
  }

  return null
}

function ReleaseStatusPill({ status }: { status: ReleaseStatusPillValue | null }) {
  if (!status) return null

  return (
    <div
      className={cn(
        'inline-flex h-7 shrink-0 items-center gap-1.5 rounded-full px-2.5 font-medium text-[12px]',
        status.className,
      )}
    >
      {status.icon}
      <span>{status.label}</span>
    </div>
  )
}

function ReleasePanel({
  storages,
  storagesLoading,
  ingestDestinations,
  automaticStorageId,
  destinationsLoading,
  items,
  tab,
  verdicts,
  loading,
  progress,
  error,
  onRetry,
  filtered,
  requestId,
  withShares,
  onConfigureIndexers,
  empty,
}: {
  storages: StorageChoice[]
  storagesLoading: boolean
  ingestDestinations: IngestDestinationSummary[]
  automaticStorageId: string | null
  destinationsLoading: boolean
  items: ReleaseFull[]
  tab: ReleaseTab
  verdicts?: Map<string, ReleaseVerdict>
  loading: boolean
  progress?: ReleaseSearchProgress | null
  error: ReleaseSearchError | null
  onRetry: () => void
  filtered: boolean
  requestId?: string
  withShares?: boolean
  onConfigureIndexers?: () => void
  empty?: ReactNode
}) {
  const { t } = useTranslation()
  const rows = items.map((item) => (
    <ReleaseRow
      key={item.id}
      item={item}
      storages={storages}
      storagesLoading={storagesLoading}
      ingestDestinations={ingestDestinations}
      automaticStorageId={automaticStorageId}
      destinationsLoading={destinationsLoading}
      requestId={requestId}
      withShares={withShares}
      tab={tab}
      verdict={verdicts?.get(item.id)}
    />
  ))

  if (error) {
    const Icon = error.tone === 'configuration' ? ServerOff : AlertTriangle
    return (
      <Alert
        variant={error.tone === 'generic' ? 'default' : 'destructive'}
        className="min-h-64 items-start rounded-xl p-5 animate-in fade-in-0 slide-in-from-bottom-2 duration-300"
      >
        <Icon className="mt-0.5" />
        <AlertTitle className="text-base">{error.title}</AlertTitle>
        <AlertDescription className="max-w-2xl">{error.description}</AlertDescription>
        <div className="col-start-2 mt-4 flex flex-wrap items-center gap-2">
          {error.tone === 'configuration' && onConfigureIndexers ? (
            <Button type="button" onClick={onConfigureIndexers} size="sm" variant="destructive">
              <Settings data-icon="inline-start" />
              {t('configureIndexers')}
            </Button>
          ) : null}
          <Button
            type="button"
            onClick={onRetry}
            size="sm"
            variant={error.tone === 'generic' ? 'outline' : error.tone === 'configuration' ? 'outline' : 'destructive'}
          >
            <RefreshCw data-icon="inline-start" />
            {error.action}
          </Button>
        </div>
      </Alert>
    )
  }

  if (loading) {
    return (
      <div className="flex flex-col gap-3">
        <ReleaseSearchProgressStrip progress={progress} />
        {rows}
        <ReleaseRowSkeleton count={items.length === 0 ? 4 : 1} />
      </div>
    )
  }

  if (items.length === 0) {
    if (empty) return <>{empty}</>

    return (
      <Card className="flex min-h-64 items-center justify-center p-6 text-center animate-in fade-in-0 slide-in-from-bottom-2 duration-300">
        <CardContent className="flex max-w-md flex-col items-center px-0">
          <div className="flex size-12 items-center justify-center rounded-full bg-muted text-muted-foreground">
            <Search className="size-5" />
          </div>
          <h3 className="mt-4 font-semibold">{filtered ? t('noFilteredReleasesTitle') : t('noReleasesTitle')}</h3>
          <p className="mt-2 text-muted-foreground text-sm">{filtered ? t('noFilteredReleases') : t('noReleases')}</p>
        </CardContent>
      </Card>
    )
  }

  return <div className="flex flex-col gap-3">{rows}</div>
}

function ReleaseSearchProgressStrip({ progress }: { progress?: ReleaseSearchProgress | null }) {
  const { t } = useTranslation()
  const percent = progress && progress.total > 0 ? Math.round((progress.completed / progress.total) * 100) : null

  return (
    <div className="rounded-xl border bg-card px-3.5 py-2.5">
      <div className="flex min-w-0 items-center gap-2 text-[13px]">
        <LoaderCircle className="size-3.5 shrink-0 animate-spin text-primary" />
        <span className="truncate font-medium">
          {progress?.total
            ? t('releaseSearchProgress', {
                completed: progress.completed,
                total: progress.total,
                active: progress.active,
              })
            : t('searchingIndexers')}
        </span>
      </div>
      <div className="mt-2 h-1 overflow-hidden rounded-full bg-muted" aria-hidden="true">
        <div
          className={cn(
            'h-full rounded-full bg-primary',
            percent === null ? 'w-1/3 animate-pulse' : 'transition-[width] duration-500 ease-out',
          )}
          style={percent === null ? undefined : { width: `${percent}%` }}
        />
      </div>
    </div>
  )
}

const SKELETON_KEYS = ['one', 'two', 'three', 'four'] as const

function ReleaseRowSkeleton({ count }: { count: number }) {
  return (
    <>
      {SKELETON_KEYS.slice(0, count).map((key) => (
        <Card key={key} size="sm" className="grid grid-cols-[minmax(0,1fr)_72px] gap-0 overflow-hidden p-0">
          <CardContent className="min-w-0 space-y-2 px-4 py-3">
            <div className="flex flex-wrap items-center gap-2">
              <Skeleton className="h-5 w-16 rounded-full" />
              <Skeleton className="h-5 w-14 rounded-full" />
              <Skeleton className="h-5 w-20 rounded-full" />
            </div>
            <Skeleton className="h-4 w-4/5" />
            <Skeleton className="h-3 w-3/5" />
          </CardContent>
          <div className="flex items-center justify-center border-l px-4 py-3">
            <Skeleton className="size-9 rounded-full" />
          </div>
        </Card>
      ))}
    </>
  )
}

function ReleaseRow({
  storages,
  storagesLoading,
  ingestDestinations,
  automaticStorageId,
  destinationsLoading,
  item,
  requestId,
  withShares = false,
  tab,
  verdict,
}: {
  storages: StorageChoice[]
  storagesLoading: boolean
  ingestDestinations: IngestDestinationSummary[]
  automaticStorageId: string | null
  destinationsLoading: boolean
  item: ReleaseFull
  requestId?: string
  withShares?: boolean
  tab: ReleaseTab
  verdict?: ReleaseVerdict
}) {
  const { i18n, t } = useTranslation()
  const [submitting, setSubmitting] = useState<string | null>(null)
  const work = useContext(DownloadWorkContext)
  const title = item.fileName || item.title

  async function handleLocalDownload() {
    setSubmitting('local')
    try {
      const candidate = item.resourceRef ? item : await getTorrentResourceRef(item.links.self, item)
      if (!candidate.resourceRef) throw new Error('Torrent has no resource reference.')
      await startLocalDownload(candidate.resourceRef)
    } catch (error) {
      toast.error(error instanceof Error ? error.message : t('downloadSubmitFailed'))
    } finally {
      setSubmitting(null)
    }
  }

  async function handleDownload(storage: StorageChoice) {
    setSubmitting(storage.id)
    try {
      const candidate = item.resourceRef ? item : await getTorrentResourceRef(item.links.self, item)
      if (!candidate.resourceRef) throw new Error('Torrent has no resource reference.')
      await createDownload({
        resourceRef: candidate.resourceRef,
        storageId: storage.id,
        ...(requestId ? { requestId } : work ? { work } : {}),
      })
      toast.success(t(requestId ? 'requestDownloadSubmitted' : 'downloadSubmitted'))
    } catch (error) {
      toast.error(downloadActionError(error, t('downloadSubmitFailed'), t))
    } finally {
      setSubmitting(null)
    }
  }

  const busy = submitting !== null
  const disabled = busy || storagesLoading
  const downloadLabel = t('downloadTo')
  const analysis = analyzeIndexerRelease(item)
  const destinations = [...storages].sort((a, b) => Number(b.isDefault) - Number(a.isDefault))
  // [spec: requests/manual-search-shares] [spec: requests/manual-ingest-methods]
  const offers =
    requestId || (withShares && item.sourceType === 'share')
      ? releaseIngestOffers(item, ingestDestinations, automaticStorageId)
      : null

  return (
    <Card size="sm" className="grid grid-cols-[minmax(0,1fr)_72px] gap-0 overflow-hidden p-0">
      <CardContent className="min-w-0 px-4 py-3">
        <div className="min-w-0 space-y-2">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            {item.probableFake ? (
              <ReleaseTag
                className="border-destructive/30 bg-destructive/10 font-semibold text-destructive"
                tooltip={t('releaseProbablyFakeTooltip', {
                  file: item.probableFake.fileMinutes,
                  film: item.probableFake.filmMinutes,
                })}
              >
                {t('releaseProbablyFake')}
              </ReleaseTag>
            ) : null}
            <ReleaseQualityTags analysis={analysis} isFake={item.probableFake !== undefined} />
            <ReleaseSpecTags analysis={analysis} />
            {tab === 'matches' && verdict?.browserPlayable ? (
              <ReleaseTag className="border-primary/30 bg-primary/10 font-semibold text-primary">
                {t('releaseBrowserPlays')}
              </ReleaseTag>
            ) : null}
            {tab === 'all' && verdict && !verdict.accepted && verdict.reason ? (
              <ReleaseTag className="border-ink-2/25 bg-ink-2/8 font-medium text-ink-3">
                {t(`rejection_${verdict.reason}`)}
              </ReleaseTag>
            ) : null}
          </div>

          <h3 className="line-clamp-2 font-semibold text-sm leading-5">{title}</h3>

          <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs">
            <ReleaseSourceName item={item} />
            {item.sourceType === 'usenet' ? (
              // [spec: indexing/indexers/usenet-release-row]
              <>
                {item.grabs !== null ? (
                  <span className="font-medium text-foreground">{t('grabsCount', { count: item.grabs })}</span>
                ) : null}
                {item.group ? <span className="text-muted-foreground">{item.group}</span> : null}
              </>
            ) : item.sourceType === 'http' || item.sourceType === 'share' ? null : (
              <>
                <span className="font-medium text-foreground">
                  {item.seeders ?? 0} {t('seeders')}
                </span>
                <span className="text-muted-foreground">
                  {item.leechers ?? 0} {t('leechers')}
                </span>
              </>
            )}
            {item.track ? (
              <>
                {item.durationMs ? (
                  <span className="text-muted-foreground">{formatClock(item.durationMs / 1000)}</span>
                ) : null}
                {item.size ? <span className="text-muted-foreground">{formatBytes(item.size)}</span> : null}
                {item.publishDate ? (
                  <span className="text-muted-foreground">{formatReleaseDate(item.publishDate, i18n.language, t)}</span>
                ) : null}
              </>
            ) : (
              <>
                <span className="text-muted-foreground">{item.size ? formatBytes(item.size) : t('unknownSize')}</span>
                <span className="text-muted-foreground">
                  {item.files !== null ? t('filesCount', { count: item.files }) : t('unknownFiles')}
                </span>
                <span className="text-muted-foreground">{formatReleaseDate(item.publishDate, i18n.language, t)}</span>
              </>
            )}
            {item.categories.length > 0 ? (
              <span className="text-muted-foreground">{item.categories.slice(0, 2).join(' / ')}</span>
            ) : null}
            {item.sourceType === 'share' ? (
              <SharePageLink item={item} />
            ) : (
              <span className="text-muted-foreground">
                {item.sourceType === 'usenet'
                  ? t('usenetRelease')
                  : item.sourceType === 'http'
                    ? t('fileDownload')
                    : item.sourceType === 'magnet'
                      ? t('magnetReady')
                      : t('torrentUrl')}
              </span>
            )}
          </div>
        </div>
      </CardContent>
      <div className="flex items-center justify-center border-l px-4 py-3">
        {item.sourceType === 'usenet' ? (
          // [spec: indexing/indexers/usenet-release-row]
          <Button
            type="button"
            size="icon-lg"
            disabled
            aria-label={t('usenetNotDownloadable')}
            title={t('usenetNotDownloadable')}
          >
            <Download />
          </Button>
        ) : offers ? (
          <ReleaseIngestMenu item={item} requestId={requestId} offers={offers} loading={destinationsLoading} />
        ) : (
          <DropdownMenu>
            <DropdownMenuTrigger
              render={
                <Button
                  type="button"
                  size="icon-lg"
                  disabled={disabled}
                  aria-label={downloadLabel}
                  title={downloadLabel}
                />
              }
            >
              {submitting ? <LoaderCircle className="animate-spin" /> : <Download />}
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-56">
              <DropdownMenuGroup>
                <DropdownMenuLabel>{t('chooseDownloadDestination')}</DropdownMenuLabel>
                {requestId ? null : (
                  <DropdownMenuItem onClick={() => void handleLocalDownload()}>
                    <Download />
                    <span>{t('downloadToLocal')}</span>
                  </DropdownMenuItem>
                )}
                {destinations.map((storage) => (
                  <DropdownMenuItem key={storage.id} onClick={() => void handleDownload(storage)}>
                    <HardDrive />
                    <span className="truncate">{storage.name}</span>
                  </DropdownMenuItem>
                ))}
                {destinations.length === 0 ? (
                  <DropdownMenuItem disabled>
                    <HardDrive />
                    <span>{t('noStorages')}</span>
                  </DropdownMenuItem>
                ) : null}
              </DropdownMenuGroup>
            </DropdownMenuContent>
          </DropdownMenu>
        )}
      </div>
    </Card>
  )
}

function ReleaseIngestMenu({
  item,
  requestId,
  offers,
  loading,
}: {
  item: ReleaseFull
  requestId?: string
  offers: IngestOffer[]
  loading: boolean
}) {
  const { t } = useTranslation()
  const queryClient = useQueryClient()
  const [submitting, setSubmitting] = useState(false)
  const label = offers.length > 0 || loading ? t('ingestChoose') : t('ingestNoDrive')

  // [spec: requests/manual-ingest-methods]
  async function onIngest({ destination, action }: IngestOffer) {
    setSubmitting(true)
    try {
      if (item.sourceType === 'share') {
        const input = { releaseId: item.id, storageId: destination.storageId }
        if (requestId) await createRequestAttempt(requestId, input)
        else if (item.mediaKey) await createIngestAttempt({ ...input, mediaKey: item.mediaKey })
        else throw new Error(t('ingestFailed'))
        toast.success(t(`ingestSucceeded_${action}`))
      } else if (requestId) {
        const candidate = item.resourceRef ? item : await getTorrentResourceRef(item.links.self, item)
        if (!candidate.resourceRef) throw new Error('Torrent has no resource reference.')
        await createDownload({ resourceRef: candidate.resourceRef, storageId: destination.storageId, requestId })
        toast.success(t('requestDownloadSubmitted'))
      }
      await queryClient.invalidateQueries({ queryKey: queryKeys.requests.root })
    } catch (error) {
      toast.error(ingestFailureMessage(error, t))
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <Button
            type="button"
            size="icon-lg"
            disabled={loading || submitting || offers.length === 0}
            aria-label={label}
            title={label}
          />
        }
      >
        {submitting ? <LoaderCircle className="animate-spin" /> : <Download />}
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-60">
        <DropdownMenuGroup>
          <DropdownMenuLabel>{label}</DropdownMenuLabel>
          {offers.map((offer) => (
            <DropdownMenuItem key={offer.destination.storageId} onClick={() => void onIngest(offer)}>
              <HardDrive />
              <span className="truncate">{t(`ingestAction_${offer.action}`, { name: offer.destination.name })}</span>
            </DropdownMenuItem>
          ))}
        </DropdownMenuGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

// [spec: requests/manual-share-search-unavailable]
function ShareSearchNotice({
  state,
  onConfigureIndexers,
}: {
  state: 'unconfigured' | 'failed'
  onConfigureIndexers?: () => void
}) {
  const { t } = useTranslation()
  return (
    <div className="border-b px-4 py-2 sm:px-5">
      <Alert role="status">
        <ServerOff />
        <AlertTitle>{t('shareSearchSkippedTitle')}</AlertTitle>
        <AlertDescription>
          {t(state === 'unconfigured' ? 'shareSearchUnconfigured' : 'shareSearchFailed')}
        </AlertDescription>
        {state === 'unconfigured' && onConfigureIndexers ? (
          <div className="col-start-2 mt-2">
            <Button type="button" size="sm" variant="outline" onClick={onConfigureIndexers}>
              <Settings data-icon="inline-start" />
              {t('configureIndexers')}
            </Button>
          </div>
        ) : null}
      </Alert>
    </div>
  )
}

function ingestFailureMessage(error: unknown, t: TFunction): string {
  if (error instanceof ApiError && error.problemType === 'ingest-attempt-failed') {
    const reason = (error.problem as Partial<IngestAttemptFailedProblem> | undefined)?.reason
    return reason ? t('ingestFailedReason', { reason: t(`attemptReason_${reason}`) }) : t('ingestFailed')
  }
  return downloadActionError(error, t('ingestFailed'), t)
}

function ReleaseQualityTags({ analysis, isFake }: { analysis: IndexerReleaseAnalysis; isFake: boolean }) {
  const { t } = useTranslation()
  const label =
    !isFake && (analysis.source.tier === 'excellent' || analysis.source.tier === 'good')
      ? t('recommendedRelease')
      : analysis.source.tier === 'poor'
        ? t('lowQualityRelease')
        : null
  const hasResolution = analysis.resolution.id !== 'other'
  const hasKnownSource = analysis.source.id !== 'unknown'
  const warningTooltip = getReleaseWarningTooltip(analysis, t)
  const sourceTooltip = joinTooltips([getReleaseSourceTooltip(analysis.source.id, t), warningTooltip])

  return (
    <>
      {label ? (
        <ReleaseTag
          className={cn('font-semibold', getQualityBadgeClassName(analysis.source.tier))}
          tooltip={getReleaseQualityTooltip(analysis.source.tier, t)}
        >
          {label}
        </ReleaseTag>
      ) : null}
      {hasResolution ? (
        <ReleaseTag
          className="border-ink-2/30 bg-ink-2/10 font-semibold text-ink-2"
          tooltip={getReleaseResolutionTooltip(analysis.resolution.id, t)}
        >
          {analysis.resolution.label}
        </ReleaseTag>
      ) : null}
      {hasKnownSource ? (
        <ReleaseTag className={getSourceBadgeClassName(analysis.source.tier)} tooltip={sourceTooltip}>
          {analysis.source.label}
        </ReleaseTag>
      ) : null}
    </>
  )
}

function ReleaseTag({
  children,
  className,
  tooltip,
}: {
  children: ReactNode
  className?: string
  tooltip?: string | null
}) {
  const badge = (
    <Badge variant="outline" className={className} tabIndex={tooltip ? 0 : undefined}>
      {children}
    </Badge>
  )

  if (!tooltip) return badge

  return (
    <Tooltip>
      <TooltipTrigger render={badge} />
      <TooltipContent>{tooltip}</TooltipContent>
    </Tooltip>
  )
}

function ReleaseSpecTags({ analysis }: { analysis: IndexerReleaseAnalysis }) {
  const { t } = useTranslation()
  const markers = [
    analysis.codec ? { label: analysis.codec, tooltip: getCodecTooltip(analysis.codec, t) } : null,
    analysis.hdr ? { label: analysis.hdr, tooltip: getHdrTooltip(analysis.hdr, t) } : null,
    analysis.audio ? { label: analysis.audio, tooltip: getAudioTooltip(analysis.audio, t) } : null,
    ...analysis.subtitles.slice(0, 2).map((label) => ({ label, tooltip: getSubtitleTooltip(label, t) })),
    ...analysis.editions.slice(0, 2).map((label) => ({ label, tooltip: getEditionTooltip(label, t) })),
  ].filter((marker): marker is { label: string; tooltip: string } => Boolean(marker))

  if (markers.length === 0) return null

  return (
    <>
      {markers.slice(0, 6).map((marker) => (
        <ReleaseTag key={marker.label} className="bg-muted/40 text-foreground" tooltip={marker.tooltip}>
          {marker.label}
        </ReleaseTag>
      ))}
    </>
  )
}

function getQualityBadgeClassName(tier: ReleaseSourceTier) {
  if (tier === 'poor') return 'border-destructive/30 bg-destructive/10 text-destructive'
  if (tier === 'watchable') return 'border-in-flight/30 bg-in-flight/10 text-in-flight'
  if (tier === 'excellent' || tier === 'good') return 'border-ready/30 bg-ready/10 text-ready'
  return 'border-ink-3/30 bg-ink-3/10 text-ink-3'
}

function getSourceBadgeClassName(tier: ReleaseSourceTier) {
  if (tier === 'poor') return 'border-destructive/25 bg-destructive/5 text-destructive'
  if (tier === 'watchable') return 'border-in-flight/25 bg-in-flight/10 text-in-flight'
  if (tier === 'excellent' || tier === 'good') return 'border-ink/15 bg-ink/8 text-foreground'
  return 'border-border bg-muted/50 text-muted-foreground'
}

function getReleaseWarningTooltip(analysis: IndexerReleaseAnalysis, t: TFunction) {
  if (analysis.warnings.length === 0) return null

  return analysis.warnings
    .map((warning) => t(warning === 'lowQualitySource' ? 'lowQualitySourceWarning' : 'screenerSourceWarning'))
    .join(' / ')
}

function joinTooltips(values: Array<string | null>) {
  return Array.from(new Set(values.filter((value): value is string => Boolean(value)))).join(' / ') || null
}

function getReleaseQualityTooltip(tier: ReleaseSourceTier, t: TFunction) {
  if (tier === 'excellent' || tier === 'good') return t('releaseQualityRecommendedTooltip')
  if (tier === 'watchable') return t('releaseQualityWatchableTooltip')
  if (tier === 'poor') return t('releaseQualityLowTooltip')
  return t('releaseQualityUnknownTooltip')
}

function getReleaseResolutionTooltip(id: IndexerReleaseAnalysis['resolution']['id'], t: TFunction) {
  if (id === '2160p') return t('releaseResolution2160pTooltip')
  if (id === '1080p') return t('releaseResolution1080pTooltip')
  if (id === '720p') return t('releaseResolution720pTooltip')
  if (id === '480p') return t('releaseResolution480pTooltip')
  if (id === '360p') return t('releaseResolution360pTooltip')
  return t('releaseResolutionOtherTooltip')
}

function getReleaseSourceTooltip(id: string, t: TFunction) {
  if (id === 'remux') return t('releaseSourceRemuxTooltip')
  if (id === 'bdmv') return t('releaseSourceBdmvTooltip')
  if (id === 'uhd-bluray') return t('releaseSourceUhdBlurayTooltip')
  if (id === 'bluray') return t('releaseSourceBlurayTooltip')
  if (id === 'dcprip') return t('releaseSourceDcpRipTooltip')
  if (id === 'webdl') return t('releaseSourceWebDlTooltip')
  if (id === 'webrip') return t('releaseSourceWebRipTooltip')
  if (id === 'hdtv') return t('releaseSourceHdtvTooltip')
  if (id === 'hdrip') return t('releaseSourceHdRipTooltip')
  if (id === 'dvdrip') return t('releaseSourceDvdRipTooltip')
  if (id === 'screener') return t('releaseSourceScreenerTooltip')
  if (id === 'r5') return t('releaseSourceR5Tooltip')
  if (id === 'telecine') return t('releaseSourceTelecineTooltip')
  if (id === 'telesync') return t('releaseSourceTelesyncTooltip')
  if (id === 'hdcam') return t('releaseSourceHdcamTooltip')
  if (id === 'cam') return t('releaseSourceCamTooltip')
  return t('releaseSourceUnknownTooltip')
}

function getCodecTooltip(label: string, t: TFunction) {
  if (label === 'AV1') return t('releaseCodecAv1Tooltip')
  if (label === 'x265') return t('releaseCodecX265Tooltip')
  if (label === 'x264') return t('releaseCodecX264Tooltip')
  if (label === 'VP9') return t('releaseCodecVp9Tooltip')
  if (label === 'MPEG-2') return t('releaseCodecMpeg2Tooltip')
  return t('releaseCodecTooltip')
}

function getHdrTooltip(label: string, t: TFunction) {
  if (label === 'Dolby Vision') return t('releaseHdrDolbyVisionTooltip')
  if (label === 'HDR10+') return t('releaseHdrHdr10PlusTooltip')
  if (label === 'HDR10') return t('releaseHdrHdr10Tooltip')
  if (label === 'HDR') return t('releaseHdrHdrTooltip')
  if (label === 'SDR') return t('releaseHdrSdrTooltip')
  return t('releaseHdrTooltip')
}

function getAudioTooltip(label: string, t: TFunction) {
  if (label === 'TrueHD Atmos') return t('releaseAudioTrueHdAtmosTooltip')
  if (label === 'Atmos') return t('releaseAudioAtmosTooltip')
  if (label === 'DTS-HD MA') return t('releaseAudioDtsHdMaTooltip')
  if (label === 'DTS') return t('releaseAudioDtsTooltip')
  if (label === 'EAC3') return t('releaseAudioEac3Tooltip')
  if (label === 'AC3') return t('releaseAudioAc3Tooltip')
  if (label === 'AAC') return t('releaseAudioAacTooltip')
  if (label === 'FLAC') return t('releaseAudioFlacTooltip')
  if (label === 'MP3') return t('releaseAudioMp3Tooltip')
  return t('releaseAudioTooltip')
}

function getSubtitleTooltip(label: string, t: TFunction) {
  if (label === 'Hardcoded subs') return t('releaseSubtitleHardcodedTooltip')
  if (label === 'CHS') return t('releaseSubtitleChsTooltip')
  if (label === 'CHT') return t('releaseSubtitleChtTooltip')
  if (label === 'ENG subs') return t('releaseSubtitleEngTooltip')
  if (label === 'MULTi subs') return t('releaseSubtitleMultiTooltip')
  return t('releaseSubtitleTooltip')
}

function getEditionTooltip(label: string, t: TFunction) {
  if (label === 'IMAX') return t('releaseEditionImaxTooltip')
  if (label === 'Extended') return t('releaseEditionExtendedTooltip')
  if (label === "Director's Cut") return t('releaseEditionDirectorsCutTooltip')
  if (label === 'Theatrical') return t('releaseEditionTheatricalTooltip')
  if (label === 'Unrated') return t('releaseEditionUnratedTooltip')
  if (label === 'Criterion') return t('releaseEditionCriterionTooltip')
  return t('releaseEditionTooltip')
}

interface ReleaseIndexerOption {
  value: string
  label: string
  nested: boolean
}

const ORIGIN_SEPARATOR = '\u001f'

function originKey(indexer: string, origin: string) {
  return `${indexer}${ORIGIN_SEPARATOR}${origin}`
}

// [spec: indexing/anynab/origin-shown]
function getReleaseIndexers(items: ReleaseFull[]): ReleaseIndexerOption[] {
  const indexers = new Map<string, { count: number; origins: Map<string, number> }>()
  for (const item of items) {
    const entry = indexers.get(item.indexer) ?? { count: 0, origins: new Map<string, number>() }
    entry.count += 1
    if (item.origin) entry.origins.set(item.origin.name, (entry.origins.get(item.origin.name) ?? 0) + 1)
    indexers.set(item.indexer, entry)
  }
  const byName = (left: string, right: string) => left.localeCompare(right)
  return [...indexers.keys()].sort(byName).flatMap((indexer) => {
    const entry = indexers.get(indexer)
    if (!entry) return []
    return [
      { value: indexer, label: `${indexer} (${entry.count})`, nested: false },
      ...[...entry.origins.keys()].sort(byName).map((origin) => ({
        value: originKey(indexer, origin),
        label: `${origin} (${entry.origins.get(origin)})`,
        nested: true,
      })),
    ]
  })
}

function sortReleases(items: ReleaseFull[], sort: ReleaseSort) {
  return [...items].sort((left, right) => {
    if (sort === 'best') {
      return compareIndexerReleasesByRecommendation(left, right)
    }

    if (sort === 'date') {
      return new Date(right.publishDate || 0).getTime() - new Date(left.publishDate || 0).getTime()
    }

    if (sort === 'size-desc') {
      return (right.size || 0) - (left.size || 0)
    }

    if (sort === 'size-asc') {
      return (left.size || 0) - (right.size || 0)
    }

    return (right.seeders || 0) - (left.seeders || 0)
  })
}

function selectReleases({
  items,
  keyword,
  indexer,
  quality,
  sourceFilter,
}: {
  items: ReleaseFull[]
  keyword: string
  indexer: string
  quality: ReleaseQuality
  sourceFilter: ReleaseSourceFilter
}) {
  const normalizedKeyword = keyword.trim().toLowerCase()
  return items.filter((item) => {
    const analysis = analyzeIndexerRelease(item)
    const matchesKeyword =
      normalizedKeyword.length === 0 ||
      item.title.toLowerCase().includes(normalizedKeyword) ||
      releaseSourceLabel(item).toLowerCase().includes(normalizedKeyword)
    const matchesIndexer =
      indexer === 'all' ||
      item.indexer === indexer ||
      (item.origin !== null && item.origin !== undefined && originKey(item.indexer, item.origin.name) === indexer)
    const matchesQuality = quality === 'all' || getReleaseQualityFromAnalysis(analysis) === quality
    const matchesSource = matchesReleaseSourceFilter(analysis.source.tier, sourceFilter)

    return matchesKeyword && matchesIndexer && matchesQuality && matchesSource
  })
}

function getReleaseQualityFromAnalysis(analysis: IndexerReleaseAnalysis): ReleaseQuality {
  const resolution = analysis.resolution.id
  if (resolution === '2160p' || resolution === '1080p' || resolution === '720p') return resolution
  return 'other'
}

function matchesReleaseSourceFilter(tier: ReleaseSourceTier, filter: ReleaseSourceFilter) {
  if (filter === 'all') return true
  if (filter === 'high') return tier === 'excellent' || tier === 'good'
  if (filter === 'watchable') return tier === 'watchable'
  if (filter === 'low') return tier === 'poor'
  return tier === 'unknown'
}

function formatReleaseDate(value: string | null, language: string, t: (key: string) => string) {
  if (!value) return t('unknownDate')

  const publishedAt = dayjs(value)
  if (!publishedAt.isValid()) return t('unknownDate')

  return publishedAt.locale(language === 'zh' ? 'zh-cn' : 'en').fromNow()
}

/** [spec: requests/manual-share-page-link] */
function SharePageLink({ item }: { item: ShareReleaseFull }) {
  const { t } = useTranslation()
  const { passcode } = item
  async function copyPasscode(code: string) {
    await navigator.clipboard.writeText(code)
    toast.success(t('copied'))
  }
  return (
    <>
      {/* [spec: requests/manual-share-page-link] [spec: indexing/anynab/share-drives-named] */}
      <a
        className="inline-flex items-center gap-0.5 font-medium text-primary hover:underline"
        href={item.shareUrl}
        target="_blank"
        rel="noreferrer"
      >
        {t('shareOnDrive', {
          drive: t(`storageDrive_${item.provider}`, { defaultValue: item.providerName || item.provider }),
        })}
        <ExternalLink className="size-3" aria-hidden="true" />
      </a>
      {passcode ? (
        <span className="inline-flex items-center gap-1 text-muted-foreground">
          {t('sharePasscode')}
          <code className="font-medium font-mono text-foreground">{passcode}</code>
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            aria-label={t('copySharePasscode')}
            title={t('copySharePasscode')}
            onClick={() => void copyPasscode(passcode)}
          >
            <Copy />
          </Button>
        </span>
      ) : null}
    </>
  )
}

// [spec: indexing/anynab/origin-shown]
function ReleaseSourceName({ item }: { item: ReleaseFull }) {
  const href = item.infoUrl ?? item.origin?.url ?? null
  const label = releaseSourceLabel(item)
  if (!href) return <span className="font-medium text-foreground">{label}</span>
  return (
    <a
      href={href}
      target="_blank"
      rel="noreferrer noopener"
      className="inline-flex items-center gap-0.5 font-medium text-foreground underline-offset-2 hover:underline"
    >
      {label}
      <ExternalLink className="size-3 text-muted-foreground" aria-hidden="true" />
    </a>
  )
}
