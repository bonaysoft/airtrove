import { musicRequestTarget } from '@shared/media-key'
import { isRequestMetadataProblem, type RequestSummary } from '@shared/types/requests'
import {
  Ban,
  BookOpen,
  CalendarClock,
  Check,
  CircleAlert,
  Clapperboard,
  Clock3,
  Disc3,
  Download,
  FileCheck,
  Film,
  Hourglass,
  Inbox,
  LoaderCircle,
  Play,
  Plus,
  Search,
  Trash2,
  Tv,
  Upload,
} from 'lucide-react'
import { type ReactNode, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Link, useSearchParams } from 'react-router'
import { toast } from 'sonner'
import { useAuth } from '@/app/providers/auth'
import { AdminBar } from '@/features/admin/admin-ui'
import { DownloaderMissingNotice } from '@/features/downloads/downloader-missing-notice'
import { useRequestComposer } from '@/features/requests/request-composer'
import {
  fulfilmentReason,
  isAlert,
  needsDownloader,
  requestBookFormat,
  requestHref,
  requestLine,
  requestPlayHref,
  requestScope,
  retryLabel,
  shortDay,
} from '@/features/requests/request-status'
import { FilterBar, Segments } from '@/features/title/films-chrome'
import { formatSizeOf, formatSpeed } from '@/shared/lib/format-size'
import {
  type MyRequestTab,
  myRequestTabFilters,
  myRequestTabs,
  requestProgress,
  requestTransfer,
  useRemoveRequest,
  useRequests,
} from '@/shared/lib/hooks/use-request-queries'
import { cn } from '@/shared/lib/utils'
import { Button } from '@/shared/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/shared/ui/dialog'
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from '@/shared/ui/empty'
import { Skeleton } from '@/shared/ui/skeleton'

const skeletonKeys = ['request-skeleton-1', 'request-skeleton-2', 'request-skeleton-3', 'request-skeleton-4']

export function RequestsPage() {
  const { t } = useTranslation()
  const { user, isAdmin } = useAuth()
  const { openRequestPicker } = useRequestComposer()
  const [searchParams, setSearchParams] = useSearchParams()
  const tab = myRequestTabs.find((value) => value === searchParams.get('tab')) ?? 'active'
  const requests = useRequests(myRequestTabFilters[tab], user.id)
  const counts = requests.data?.pages[0]?.counts
  const items = requests.data?.pages.flatMap((page) => page.items) ?? []
  const loadMoreRef = useRef<HTMLDivElement | null>(null)
  const [removing, setRemoving] = useState<RequestSummary | null>(null)

  useEffect(() => {
    const node = loadMoreRef.current
    if (!node) return
    const observer = new IntersectionObserver(([entry]) => {
      if (entry?.isIntersecting && requests.hasNextPage && !requests.isFetchingNextPage) void requests.fetchNextPage()
    })
    observer.observe(node)
    return () => observer.disconnect()
  }, [requests])

  function showTab(next: MyRequestTab) {
    const params = new URLSearchParams(searchParams)
    if (next === 'active') params.delete('tab')
    else params.set('tab', next)
    params.delete('view')
    setSearchParams(params)
  }

  return (
    <>
      <AdminBar title={t('navMediaRequests')} />
      <FilterBar>
        <div className="x-scroller max-w-full overflow-x-auto [&_button]:whitespace-nowrap">
          <Segments
            label={t('requestsTabs')}
            value={tab}
            options={myRequestTabs.map((value) => ({
              value,
              label: t(`requestsTab_${value}`),
              count: counts?.[value],
            }))}
            onChange={showTab}
          />
        </div>
        <button
          type="button"
          onClick={openRequestPicker}
          className="ml-auto inline-flex h-[38px] shrink-0 items-center gap-1.5 whitespace-nowrap rounded-[10px] bg-brand px-3.5 font-semibold text-[14px] text-brand-ink transition-opacity hover:opacity-90"
        >
          <Plus className="size-4" aria-hidden="true" />
          {t('newRequest')}
        </button>
      </FilterBar>
      <main className="w-full min-w-0 px-4 pt-4 pb-14 sm:px-[56px]">
        {requests.error ? (
          <p role="alert" className="text-danger text-sm">
            {requests.error instanceof Error ? requests.error.message : t('requestsLoadFailed')}
          </p>
        ) : null}
        {isAdmin && items.some(needsDownloader) ? <DownloaderMissingNotice className="mb-6" /> : null}
        {requests.isLoading ? <RequestsSkeleton /> : null}
        {!requests.isLoading && !requests.error && items.length === 0 ? (
          <Empty className="py-16">
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <Inbox />
              </EmptyMedia>
              <EmptyTitle>{t(`requestsEmpty_${tab}`)}</EmptyTitle>
              <EmptyDescription>{t('requestsEmptyHint')}</EmptyDescription>
            </EmptyHeader>
          </Empty>
        ) : null}
        {items.length > 0 ? (
          <section aria-label={t(`requestsTab_${tab}`)} className="grid gap-12">
            {REQUEST_SHELVES.map((shelf) => {
              const shown = items.filter((item) => shelf.kinds.includes(item.kind))
              if (shown.length === 0) return null
              const ShelfIcon = shelf.icon
              return (
                <section key={shelf.key} aria-label={t(shelf.title)}>
                  <h2 className="mb-5 flex items-center gap-2 font-bold text-[18px] text-ink">
                    <ShelfIcon className="size-[18px] text-ink-3" strokeWidth={2} aria-hidden="true" />
                    {t(shelf.title)}
                    <span className="font-medium text-[14px] text-ink-3 tabular-nums">{shown.length}</span>
                  </h2>
                  <ul className="grid grid-cols-[repeat(auto-fill,minmax(156px,1fr))] gap-x-[18px] gap-y-8 sm:grid-cols-[repeat(auto-fill,minmax(176px,1fr))]">
                    {shown.map((item) => (
                      <RequestCard key={item.id} request={item} onRemove={() => setRemoving(item)} />
                    ))}
                  </ul>
                </section>
              )
            })}
          </section>
        ) : null}
        <div ref={loadMoreRef} className="min-h-1" />
      </main>
      <RemoveRequestDialog request={removing} onClose={() => setRemoving(null)} />
    </>
  )
}

function kindLabel(request: RequestSummary, t: (key: string) => string): string {
  if (request.kind === 'movie') return t('movie')
  if (request.kind === 'tv') return t('tv')
  if (request.kind === 'book') return requestBookFormat(request, t) ?? t('requestKindBook')
  const target = musicRequestTarget(request.mediaKey)
  return target === 'song' ? t('musicSong') : target === 'artist' ? t('musicArtist') : t('requestKindAlbum')
}

const KIND_ICONS = { movie: Film, tv: Tv, music: Disc3, book: BookOpen } as const

const REQUEST_SHELVES: readonly {
  key: string
  title: string
  icon: typeof Film
  kinds: readonly RequestSummary['kind'][]
}[] = [
  { key: 'screen', title: 'navFilmsSeries', icon: Clapperboard, kinds: ['movie', 'tv'] },
  { key: 'music', title: 'navMusic', icon: Disc3, kinds: ['music'] },
  { key: 'book', title: 'navBooks', icon: BookOpen, kinds: ['book'] },
]

function RequestArt({
  request,
  className,
  children,
}: {
  request: RequestSummary
  className?: string
  children?: ReactNode
}) {
  const Icon = KIND_ICONS[request.kind]
  return (
    <span
      data-theme="dark"
      className={cn(
        'relative block overflow-hidden bg-ground-raise',
        request.kind === 'music' ? 'aspect-square' : 'aspect-[2/3]',
        className,
      )}
    >
      {request.imageUrl ? (
        <img src={request.imageUrl} alt="" loading="lazy" className="absolute inset-0 size-full object-cover" />
      ) : (
        <span className="absolute inset-0 grid place-items-center text-ink-3">
          <Icon className="size-1/4" strokeWidth={1.5} aria-hidden="true" />
        </span>
      )}
      {children}
    </span>
  )
}

type Tone = 'ready' | 'in-flight' | 'danger' | 'quiet'

function stageBadge(request: RequestSummary, t: (key: string, options?: Record<string, unknown>) => string) {
  const badge = (Icon: typeof Check, label: string, tone: Tone) => ({ Icon, label, tone })
  switch (request.stage) {
    case 'pending':
      return badge(Hourglass, t('requestBadgePending'), 'quiet')
    case 'searching':
      return badge(Search, t('requestBadgeSearching'), 'in-flight')
    case 'waiting':
      if (request.fulfilmentMessage === 'not-released')
        return badge(CalendarClock, t('requestBadgeNotReleased'), 'quiet')
      if (request.fulfilmentMessage === 'not-aired') return badge(CalendarClock, t('requestBadgeNotAired'), 'quiet')
      return badge(Clock3, t('requestBadgeWaiting'), 'quiet')
    case 'failed':
      return badge(CircleAlert, t('requestBadgeFailed'), 'danger')
    case 'downloading': {
      const progress = requestProgress(request)
      const { Icon, label } = TRANSFER_BADGE[requestTransfer(request)?.stage ?? 'downloading']
      return badge(Icon, progress === null ? t(label) : `${t(label)} ${progress}%`, 'in-flight')
    }
    case 'filing':
      return badge(Download, t('requestBadgeFiling'), 'in-flight')
    case 'completed':
      return badge(Check, t('requestBadgeAdded'), 'ready')
    case 'rejected':
      return badge(Ban, t('requestBadgeRejected'), 'danger')
  }
}

const TRANSFER_BADGE = {
  downloading: { Icon: Download, label: 'requestBadgeArriving' },
  checking: { Icon: FileCheck, label: 'requestBadgeChecking' },
  uploading: { Icon: Upload, label: 'requestBadgeUploading' },
} as const

const TONE_TEXT: Record<Tone, string> = {
  ready: 'text-ready',
  'in-flight': 'text-in-flight',
  danger: 'text-danger',
  quiet: 'text-ink-2',
}

function StageBadge({ request }: { request: RequestSummary }) {
  const { t } = useTranslation()
  const { Icon, label, tone } = stageBadge(request, t)
  return (
    <span className="inline-flex h-6 max-w-full items-center gap-1 rounded-full bg-shade/70 px-2 font-semibold text-[12px] text-ink tabular-nums backdrop-blur-md">
      <Icon className={cn('size-3.5 shrink-0', TONE_TEXT[tone])} strokeWidth={2.2} aria-hidden="true" />
      <span className="truncate">{label}</span>
    </span>
  )
}

function ProgressBar({ value, className }: { value: number; className?: string }) {
  return (
    <span
      role="progressbar"
      aria-valuenow={value}
      aria-valuemin={0}
      aria-valuemax={100}
      className={cn('block h-[3px] rounded-sm bg-ink/15', className)}
    >
      <span className="block h-full rounded-sm bg-in-flight" style={{ width: `${value}%` }} />
    </span>
  )
}

function requestDetail(
  request: RequestSummary,
  t: (key: string, options?: Record<string, unknown>) => string,
  language: string,
): { short: string; full: string } {
  const one = (text: string) => ({ short: text, full: text })
  const requested = t('requestRequestedOn', { day: shortDay(request.createdAt, language, t) })
  switch (request.stage) {
    case 'waiting': {
      if (request.nextAirDate)
        return one(t('requestLineNextEpisode', { day: shortDay(request.nextAirDate, language, t) }))
      if (request.fulfilmentMessage === 'not-released' || request.fulfilmentMessage === 'not-aired')
        return one(requested)
      const reason = fulfilmentReason(request, t)
      const retry = retryLabel(request.nextSearchAt, t)
      return retry ? { short: retry, full: `${reason} · ${retry}` } : one(reason)
    }
    case 'failed':
      return one(fulfilmentReason(request, t))
    case 'downloading': {
      const transfer = requestTransfer(request)
      if (!transfer?.totalBytes) return one(requested)
      const moved = formatSizeOf(transfer.movedBytes, transfer.totalBytes)
      return one(transfer.bps > 0 ? `${moved} · ${formatSpeed(transfer.bps)}` : moved)
    }
    case 'filing':
    case 'completed':
    case 'rejected':
      return one(requestLine(request, t, language))
    default:
      return one(requested)
  }
}

function RequestCard({ request, onRemove }: { request: RequestSummary; onRemove: () => void }) {
  const { t, i18n } = useTranslation()
  const progress = request.stage === 'downloading' ? requestProgress(request) : null
  const playable = request.stage === 'downloading' || request.stage === 'completed'
  const removable = request.stage === 'completed'
  const href = requestHref(request)
  const facts = [
    kindLabel(request, t),
    requestScope(request, t),
    request.year,
    request.subscriptionId ? t('requestFollowing') : null,
  ]
    .filter(Boolean)
    .join(' · ')
  const detail = requestDetail(request, t, i18n.language)
  const metadataRejected = request.stage === 'rejected' && isRequestMetadataProblem(request.fulfilmentMessage)
  return (
    <li aria-label={request.title} className="group/request min-w-0">
      <div className="relative transition-transform duration-400 ease-out-quint pointer-fine:group-hover/request:-translate-y-1">
        <Link to={href} tabIndex={-1} aria-hidden="true" className="block">
          <RequestArt
            request={request}
            className="rounded-[10px] shadow-[0_12px_28px_color-mix(in_srgb,var(--shadow)_45%,transparent)]"
          />
        </Link>
        <span className="pointer-events-none absolute top-2 left-2 max-w-[calc(100%-16px)]" data-theme="dark">
          <StageBadge request={request} />
        </span>
        {progress !== null ? (
          <span className="pointer-events-none absolute inset-x-2.5 bottom-2.5" data-theme="dark">
            <ProgressBar value={progress} />
          </span>
        ) : null}
        {playable ? (
          <Link
            to={requestPlayHref(request)}
            aria-label={t(request.stage === 'downloading' ? 'requestPlayNow' : 'requestPlay')}
            className={cn(
              'absolute right-2.5 grid size-10 place-items-center rounded-full bg-brand text-brand-ink shadow-[0_6px_16px_color-mix(in_srgb,var(--shadow)_40%,transparent)] transition-all duration-200',
              'pointer-fine:translate-y-1.5 pointer-fine:opacity-0 pointer-fine:focus-visible:translate-y-0 pointer-fine:focus-visible:opacity-100 pointer-fine:group-hover/request:translate-y-0 pointer-fine:group-hover/request:opacity-100',
              progress !== null ? 'bottom-6' : 'bottom-2.5',
            )}
          >
            <Play className="ml-0.5 size-4 fill-current" aria-hidden="true" />
          </Link>
        ) : null}
        {removable ? (
          <button
            type="button"
            aria-label={t('requestRemove')}
            onClick={onRemove}
            className={cn(
              'absolute top-2 right-2 grid size-8 place-items-center rounded-full bg-shade/80 text-ink shadow-[0_4px_12px_color-mix(in_srgb,var(--shadow)_40%,transparent)] backdrop-blur-md transition-all duration-200 hover:bg-shade hover:text-danger',
              'pointer-fine:translate-y-1 pointer-fine:opacity-0 pointer-fine:focus-visible:translate-y-0 pointer-fine:focus-visible:opacity-100 pointer-fine:group-hover/request:translate-y-0 pointer-fine:group-hover/request:opacity-100',
            )}
          >
            <Trash2 className="size-4" aria-hidden="true" />
          </button>
        ) : null}
      </div>
      <div className="mt-3 min-w-0">
        <Link to={href} aria-label={request.title} className="block min-w-0">
          <b className="block truncate font-semibold text-[14px] text-ink">{request.title}</b>
          <span className="mt-1 block truncate text-[12.5px] text-ink-3">{facts}</span>
          <span
            title={detail.full}
            className={cn(
              'mt-0.5 block text-[12.5px] text-ink-2',
              metadataRejected ? 'wrap-anywhere' : 'truncate',
              isAlert(request) && 'text-danger',
            )}
          >
            {detail.short}
          </span>
        </Link>
      </div>
    </li>
  )
}

function RemoveRequestDialog({ request, onClose }: { request: RequestSummary | null; onClose: () => void }) {
  const { t } = useTranslation()
  const remove = useRemoveRequest()
  return (
    <Dialog open={request !== null} onOpenChange={(open) => (open ? undefined : onClose())}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{t('requestRemoveTitle')}</DialogTitle>
          <DialogDescription>{request?.title}</DialogDescription>
        </DialogHeader>
        <p className="text-[14px] text-ink-2">{t('requestRemoveLead')}</p>
        <DialogFooter>
          <Button type="button" variant="secondary" onClick={onClose}>
            {t('cancel')}
          </Button>
          <Button
            type="button"
            variant="destructive"
            disabled={remove.isPending}
            onClick={() =>
              request &&
              remove.mutate(request.id, {
                onSuccess: () => {
                  toast.success(t('requestRemoved', { title: request.title }))
                  onClose()
                },
                onError: (error) => toast.error(error instanceof Error ? error.message : t('requestActionFailed')),
              })
            }
          >
            {remove.isPending ? <LoaderCircle className="animate-spin" /> : null}
            {t('requestRemove')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

function RequestsSkeleton() {
  return (
    <div role="status" className="grid gap-5">
      <Skeleton className="h-5 w-32" />
      <div className="grid grid-cols-[repeat(auto-fill,minmax(156px,1fr))] gap-x-[18px] gap-y-8 sm:grid-cols-[repeat(auto-fill,minmax(176px,1fr))]">
        {skeletonKeys.map((key) => (
          <div key={key} className="grid gap-2.5">
            <Skeleton className="aspect-[2/3] rounded-[10px]" />
            <Skeleton className="h-4 w-3/4" />
            <Skeleton className="h-3 w-1/2" />
          </div>
        ))}
      </div>
    </div>
  )
}
