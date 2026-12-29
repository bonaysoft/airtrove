import type { DownloadSummary, DownloadTaskStatus, DownloadWork, LeftOutFile } from '@shared/types/acquisition'
import {
  AlertTriangle,
  BrushCleaning,
  CheckCircle2,
  Clock,
  DownloadCloud,
  Gauge,
  LoaderCircle,
  Pause,
  Play,
  RotateCcw,
  Trash2,
  UploadCloud,
} from 'lucide-react'
import { useEffect, useRef } from 'react'
import { useTranslation } from 'react-i18next'
import { useSearchParams } from 'react-router'
import { toast } from 'sonner'
import { PageHeader, PageHeaderLive, SegmentedControl, ToolbarSpacer } from '@/app/app-shell/page-header'
import { getTmdbLanguage } from '@/app/i18n'
import { useAuth } from '@/app/providers/auth'
import { DownloadPlayerDialog } from '@/features/downloads/download-player-dialog'
import { DownloaderSetupLink } from '@/features/downloads/downloader-missing-notice'
import { downloadActionError, failureText, peersLabel } from '@/shared/lib/download-labels'
import {
  downloadStatusFilters,
  type DownloadStatusFilterOption as StatusFilter,
  useClearCompletedDownloads,
  useDownloadOverview,
  useDownloadTasks,
  usePauseDownload,
  useRemoveDownload,
  useRetryDownload,
} from '@/shared/lib/hooks/use-download-task-queries'
import { useCancelNodeTask } from '@/shared/lib/hooks/use-node-task-queries'
import { useDownloaderMissing } from '@/shared/lib/hooks/use-onboarding'
import { cn, formatBytes } from '@/shared/lib/utils'
import { Badge } from '@/shared/ui/badge'
import { Button } from '@/shared/ui/button'
import { Card } from '@/shared/ui/card'
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from '@/shared/ui/empty'
import { Skeleton } from '@/shared/ui/skeleton'

const skeletonKeys = ['download-skeleton-1', 'download-skeleton-2', 'download-skeleton-3', 'download-skeleton-4']

export function DownloadsPage() {
  const { t, i18n } = useTranslation()
  const [searchParams, setSearchParams] = useSearchParams()
  const statusFilter = getStatusFilterParam(searchParams.get('status'))
  const loadMoreRef = useRef<HTMLDivElement | null>(null)
  const downloads = useDownloadTasks(statusFilter, getTmdbLanguage(i18n.language))
  const tasks = downloads.data?.pages.flatMap((page) => page.items) ?? []
  const overview = useDownloadOverview({
    updatedAt: downloads.dataUpdatedAt,
  })
  const clearCompleted = useClearCompletedDownloads()

  useEffect(() => {
    const node = loadMoreRef.current
    if (!node) return
    const observer = new IntersectionObserver(([entry]) => {
      if (entry.isIntersecting && downloads.hasNextPage && !downloads.isFetchingNextPage) {
        void downloads.fetchNextPage()
      }
    })
    observer.observe(node)
    return () => observer.disconnect()
  }, [downloads])

  const playingId = searchParams.get('play')
  const playingFile = parseFileIdx(searchParams.get('file'))
  const playing = playingId ? (tasks.find((task) => task.id === playingId) ?? null) : null

  function changeStatusFilter(value: StatusFilter) {
    setSearchParams(value === 'all' ? {} : { status: value })
  }

  function changePlayer(next: { id: string; fileIdx?: number } | null) {
    setSearchParams((current) => {
      const params = new URLSearchParams(current)
      params.delete('play')
      params.delete('file')
      if (next) {
        params.set('play', next.id)
        if (next.fileIdx !== undefined) params.set('file', String(next.fileIdx))
      }
      return params
    })
  }

  function handleClearCompleted() {
    clearCompleted.mutate(undefined, {
      onSuccess: (count) => toast.success(t('completedDownloadsCleared', { count })),
      onError: (error) => toast.error(error instanceof Error ? error.message : t('completedDownloadsClearFailed')),
    })
  }

  return (
    <>
      <PageHeader
        title={t('downloads')}
        back="/settings"
        meta={
          overview.activeCount === null || overview.downloadBps === null ? null : (
            <PageHeaderLive>
              {t('downloadsLive', { count: overview.activeCount, speed: `${formatRate(overview.downloadBps)}/s` })}
            </PageHeaderLive>
          )
        }
        toolbar={
          <>
            <SegmentedControl
              label={t('status')}
              value={statusFilter}
              options={downloadStatusFilters.map((status) => ({
                value: status,
                label: status === 'all' ? t('downloadFilterAll') : getStatusLabel(status, t),
                count: overview.counts[status],
              }))}
              onValueChange={changeStatusFilter}
            />
            <ToolbarSpacer />
            <Button
              type="button"
              variant="outline"
              className="h-[34px] shrink-0 rounded-[10px] bg-card"
              disabled={!overview.counts.completed || clearCompleted.isPending}
              onClick={handleClearCompleted}
            >
              {clearCompleted.isPending ? <LoaderCircle className="animate-spin" /> : <BrushCleaning />}
              {t('clearCompletedDownloads')}
            </Button>
          </>
        }
      />
      <main className="mx-auto flex w-full min-w-0 max-w-[1680px] flex-col gap-5 p-4 sm:p-6 lg:p-8">
        {downloads.error ? (
          <Card className="border-destructive/30 bg-destructive/5 p-5 text-destructive">
            {downloads.error instanceof Error ? downloads.error.message : t('downloadsLoadFailed')}
          </Card>
        ) : null}

        {downloads.isLoading ? <DownloadsSkeleton /> : null}
        {!downloads.isLoading && tasks.length === 0 ? (
          statusFilter === 'all' ? (
            <EmptyDownloads />
          ) : (
            <EmptyFilteredDownloads />
          )
        ) : null}
        {!downloads.isLoading && tasks.length > 0 ? (
          <section className="grid gap-4 xl:grid-cols-2">
            {tasks.map((task) => (
              <DownloadTaskCard
                key={`${task.downloaderId}:${task.id}`}
                task={task}
                onPlay={() => changePlayer({ id: task.id })}
              />
            ))}
          </section>
        ) : null}
        <div ref={loadMoreRef} className="min-h-1" />
        {downloads.isFetchingNextPage ? <DownloadsSkeleton compact /> : null}
      </main>
      {playingId ? (
        <DownloadPlayerDialog
          downloadId={playingId}
          title={playing ? getDisplayTitle(playing.name) : t('play')}
          fileIdx={playingFile}
          onFileChange={(fileIdx) => changePlayer({ id: playingId, fileIdx })}
          onClose={() => changePlayer(null)}
        />
      ) : null}
    </>
  )
}

function getStatusFilterParam(value: string | null): StatusFilter {
  return downloadStatusFilters.find((status) => status === value) ?? 'all'
}

function parseFileIdx(value: string | null): number | null {
  if (value === null || !/^\d+$/.test(value)) return null
  return Number(value)
}

function isPlayable(task: DownloadSummary): boolean {
  if (task.sourceType === 'http') return false
  return task.status === 'running' || task.status === 'submitted' || task.status === 'completed'
}

function DownloadTaskCard({ task, onPlay }: { task: DownloadSummary; onPlay: () => void }) {
  const { t } = useTranslation()
  const work = task.work
  const imageUrl = work?.backdropUrl ?? work?.imageUrl
  const displayTitle = work?.title ?? getDisplayTitle(task.name)
  const mediaMeta = work ? getWorkMeta(work, t) : null
  const overview = work?.overview ?? null
  const progress = getProgress(task)
  const status = getStatusMeta(task.status, t)
  const primaryProgress = getPrimaryProgress(task, progress)
  const stageMetric = getStageMetric(task, primaryProgress, t)
  const ended = task.status === 'failed' || task.status === 'canceled'
  const retry = useRetryDownload()
  const remove = useRemoveDownload()
  const pause = usePauseDownload()
  const cancel = useCancelNodeTask()
  const paused = task.status === 'paused'
  const { isAdmin } = useAuth()
  const fake = task.leftOutFiles.find((file) => file.reason === 'far-shorter-than-film')

  function handlePause() {
    pause.mutate(
      { id: task.id, paused: !paused },
      {
        onSuccess: () => toast.success(t(paused ? 'downloadResumed' : 'downloadPaused')),
        onError: (error) =>
          toast.error(
            error instanceof Error ? error.message : t(paused ? 'downloadResumeFailed' : 'downloadPauseFailed'),
          ),
      },
    )
  }

  function handleRetry(acceptsShortFilm = false) {
    retry.mutate(
      { id: task.id, acceptsShortFilm },
      {
        onSuccess: () => toast.success(t('downloadRetried')),
        onError: (error) => toast.error(downloadActionError(error, t('downloadRetryFailed'), t)),
      },
    )
  }

  function handleCancel() {
    cancel.mutate(task.id, {
      onSuccess: () => toast.success(t('nodeTaskCanceled')),
      onError: (error) => toast.error(error instanceof Error ? error.message : t('nodeTaskActionFailed')),
    })
  }

  function handleRemove() {
    remove.mutate(task.id, {
      onSuccess: () => toast.success(t('downloadRemoved')),
      onError: (error) => toast.error(error instanceof Error ? error.message : t('downloadRemoveFailed')),
    })
  }

  return (
    <article className="group">
      <div
        data-theme="dark"
        className="relative min-h-44 overflow-hidden rounded-xl bg-card shadow-[0_18px_38px_color-mix(in_srgb,var(--shadow)_14%,transparent)] ring-1 ring-foreground/10 transition duration-300 group-hover:-translate-y-0.5 group-hover:shadow-[0_24px_48px_color-mix(in_srgb,var(--shadow)_20%,transparent)] sm:aspect-[16/7] sm:min-h-0"
      >
        {imageUrl ? (
          <img
            src={imageUrl}
            alt={`${displayTitle} poster`}
            className="h-full w-full object-cover transition duration-500 group-hover:scale-[1.04]"
            loading="lazy"
          />
        ) : (
          <div className="flex h-full items-center justify-center bg-[linear-gradient(155deg,color-mix(in_srgb,var(--ink)_10%,var(--ground-raise))_0%,color-mix(in_srgb,var(--ink)_30%,var(--ground-raise))_52%,var(--ground-raise)_100%)] text-ink">
            <DownloadCloud className="size-14 text-ink/36" />
          </div>
        )}
        <div className="absolute inset-0 bg-gradient-to-r from-shade via-shade/64 to-shade/8" />
        <div className="absolute inset-x-0 top-0 flex flex-wrap items-start justify-between gap-2 p-3">
          <Badge
            className={cn(
              'h-7 max-w-full gap-1 rounded-full border-ink/16 bg-shade/42 text-ink backdrop-blur',
              status.className,
            )}
          >
            <status.icon className="size-3.5" />
            {status.label}
          </Badge>
          <Badge className="h-7 max-w-full gap-1.5 rounded-full border-ink/16 bg-shade/42 text-ink backdrop-blur">
            <stageMetric.icon className={cn('size-3.5', stageMetric.className)} />
            {stageMetric.label}
          </Badge>
        </div>
        {isPlayable(task) || task.managementSupported ? (
          <div className="absolute right-3 bottom-5 z-10 flex gap-2 sm:right-5">
            {task.managementSupported ? (
              <Button
                type="button"
                size="sm"
                variant="secondary"
                className="gap-1.5 rounded-full shadow-lg"
                aria-label={t(paused ? 'resumeDownloadTitle' : 'pauseDownloadTitle', { title: displayTitle })}
                disabled={pause.isPending || cancel.isPending}
                onClick={handlePause}
              >
                {pause.isPending ? (
                  <LoaderCircle className="size-3.5 animate-spin" />
                ) : paused ? (
                  <Play className="size-3.5" />
                ) : (
                  <Pause className="size-3.5" />
                )}
                {t(paused ? 'resumeDownload' : 'pauseDownload')}
              </Button>
            ) : null}
            {paused && task.managementSupported ? (
              <Button
                type="button"
                size="sm"
                variant="secondary"
                className="rounded-full shadow-lg"
                disabled={pause.isPending || cancel.isPending}
                onClick={handleCancel}
              >
                {t('nodeTaskCancel')}
              </Button>
            ) : null}
            {isPlayable(task) ? (
              <Button
                type="button"
                size="sm"
                className="gap-1.5 rounded-full shadow-lg"
                aria-label={t('playTitle', { title: displayTitle })}
                onClick={onPlay}
              >
                <Play className="size-3.5 fill-current" />
                {t('play')}
              </Button>
            ) : null}
          </div>
        ) : null}
        {ended ? (
          <div className="absolute right-3 bottom-5 z-10 flex gap-2 sm:right-5">
            {fake && isAdmin ? (
              <Button
                type="button"
                size="sm"
                variant="secondary"
                className="rounded-full shadow-lg"
                disabled={retry.isPending || remove.isPending}
                onClick={() => handleRetry(true)}
              >
                {t('downloadStoreAnyway')}
              </Button>
            ) : null}
            <Button
              type="button"
              size="sm"
              variant="secondary"
              className="gap-1.5 rounded-full shadow-lg"
              aria-label={t('removeDownloadTitle', { title: displayTitle })}
              disabled={remove.isPending || retry.isPending}
              onClick={handleRemove}
            >
              <Trash2 className="size-3.5" />
              {t('remove')}
            </Button>
            <Button
              type="button"
              size="sm"
              className="gap-1.5 rounded-full shadow-lg"
              aria-label={t('retryDownloadTitle', { title: displayTitle })}
              disabled={retry.isPending || remove.isPending}
              onClick={() => handleRetry()}
            >
              {retry.isPending ? (
                <LoaderCircle className="size-3.5 animate-spin" />
              ) : (
                <RotateCcw className="size-3.5" />
              )}
              {t('retry')}
            </Button>
          </div>
        ) : null}
        <div className="absolute inset-x-0 bottom-1.5 max-w-2xl p-4 text-ink sm:p-5">
          <h2 className="line-clamp-2 text-balance font-semibold text-xl leading-tight drop-shadow">{displayTitle}</h2>
          {ended && task.errorMessage ? (
            <p className="mt-2 line-clamp-2 max-w-md text-danger text-sm leading-5" title={task.errorMessage}>
              {fake
                ? t('downloadProbablyFake', { file: fake.fileMinutes, film: fake.filmMinutes })
                : failureText(task.failureCode, task.errorMessage, t)}
            </p>
          ) : task.status === 'queued' && task.queueReason ? (
            <p className="mt-2 line-clamp-2 max-w-md text-in-flight text-sm leading-5">
              {t(`downloadQueueReason_${task.queueReason}`)}
            </p>
          ) : overview ? (
            <p className="mt-2 line-clamp-1 max-w-xl text-sm text-ink/76 leading-5">{overview}</p>
          ) : null}
          <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-ink/72 text-xs">
            {mediaMeta ? <span>{mediaMeta}</span> : null}
            {mediaMeta ? <span className="text-ink/36">/</span> : null}
            <span className="line-clamp-1">{task.downloaderName}</span>
            <span className="text-ink/36">/</span>
            <span className="shrink-0">{formatTaskSize(task.totalBytes, t)}</span>
          </div>
        </div>
        <div className="absolute inset-x-0 bottom-0 h-1.5 bg-ink/18">
          <div className="absolute inset-y-0 left-0 bg-ink-2" style={{ width: `${progress.download.value}%` }} />
          <div className="absolute inset-y-0 left-0 bg-ready" style={{ width: `${progress.upload.value}%` }} />
        </div>
      </div>
      {task.leftOutFiles.length ? <LeftOutFiles files={task.leftOutFiles} /> : null}
    </article>
  )
}

function LeftOutFiles({ files }: { files: LeftOutFile[] }) {
  const { t } = useTranslation()
  return (
    <details className="mt-2 rounded-lg bg-card px-3 py-2 text-sm ring-1 ring-foreground/10">
      <summary className="cursor-pointer text-muted-foreground">
        {t('downloadLeftOutCount', { count: files.length })}
      </summary>
      <ul aria-label={t('downloadLeftOutTitle')} className="mt-2 space-y-1.5">
        {files.map((file) => (
          <li key={file.path} className="flex flex-col gap-0.5 sm:flex-row sm:items-baseline sm:gap-3">
            <span className="min-w-0 break-all font-mono text-xs">{file.path}</span>
            <span className="shrink-0 text-muted-foreground text-xs">{t(`downloadLeftOutReason_${file.reason}`)}</span>
          </li>
        ))}
      </ul>
    </details>
  )
}

function getStatusMeta(status: DownloadTaskStatus, t: (key: string) => string) {
  if (status === 'completed') {
    return { label: getStatusLabel(status, t), icon: CheckCircle2, className: 'text-ready' }
  }
  if (status === 'failed' || status === 'canceled') {
    return {
      label: getStatusLabel(status, t),
      icon: AlertTriangle,
      className: 'text-danger',
    }
  }
  if (status === 'queued' || status === 'submitting' || status === 'submissionUnknown') {
    return { label: getStatusLabel(status, t), icon: Clock, className: 'text-in-flight' }
  }
  return { label: getStatusLabel(status, t), icon: LoaderCircle, className: 'text-ink' }
}

function getStatusLabel(status: DownloadTaskStatus, t: (key: string) => string) {
  return status === 'completed' ? t('downloadStatusCompleted') : t(`downloadStatus_${status}`)
}

function getProgress(task: DownloadSummary) {
  return {
    download: getByteProgress(task.downloadedBytes, task.totalBytes),
    upload: getByteProgress(task.storageUploadedBytes, task.totalBytes),
  }
}

// [spec: downloads/tasks/progress/upload-share-shown]
function getPrimaryProgress(
  task: Pick<DownloadSummary, 'status' | 'stage'>,
  progress: ReturnType<typeof getProgress>,
): { value: number; label: string } {
  return task.status === 'completed' || task.stage === 'uploading' ? progress.upload : progress.download
}

function getStageMetric(
  task: DownloadSummary,
  progress: { value: number; label: string },
  t: (key: string, options?: { count: number }) => string,
) {
  if (!task.monitoringSupported && task.status === 'submitted')
    return { icon: DownloadCloud, className: 'text-ink/72', label: t('downloadHandedOff') }
  if (task.status === 'running' && task.stage !== 'uploading') {
    return {
      icon: DownloadCloud,
      className: 'text-ink-2',
      label: [`${formatRate(task.downloadBps)}/s`, progress.label, peersLabel(task, t)].filter(Boolean).join(' · '),
    }
  }
  if (task.status === 'running' && task.stage === 'uploading') {
    return {
      icon: UploadCloud,
      className: 'text-ready',
      label: `${formatRate(task.storageUploadBps)}/s · ${progress.label}`,
    }
  }
  if (task.status === 'completed') {
    return {
      icon: CheckCircle2,
      className: 'text-ready',
      label: progress.label,
    }
  }
  return {
    icon: Gauge,
    className: 'text-ink/72',
    label: progress.label,
  }
}

function getByteProgress(doneBytes: number, totalBytes: number | null) {
  if (!totalBytes || totalBytes <= 0) return { value: 0, label: '0%' }
  const value = Math.min(100, Math.max(0, (doneBytes / totalBytes) * 100))
  return { value, label: `${value.toFixed(value >= 10 ? 0 : 1)}%` }
}

function formatRate(value: number) {
  if (value <= 0) return '0 B'
  return formatBytes(value).replace('Unknown size', '0 B')
}

function formatTaskSize(value: number | null, t: (key: string) => string) {
  return value ? formatBytes(value) : t('unknownSize')
}

function getWorkMeta(work: DownloadWork, t: (key: string) => string) {
  const parts =
    work.kind === 'film' || work.kind === 'series' || work.kind === 'episode'
      ? [t(work.kind === 'film' ? 'movie' : 'tv'), episodeLabel(work), work.year]
      : [work.creators.join(', '), work.year]
  const shown = parts.filter(Boolean)
  return shown.length > 0 ? shown.join(' / ') : null
}

function episodeLabel({ seasonNumber, episodeNumber }: DownloadWork) {
  if (seasonNumber === null) return null
  const season = `S${String(seasonNumber).padStart(2, '0')}`
  return episodeNumber === null ? season : `${season}E${String(episodeNumber).padStart(2, '0')}`
}

function getDisplayTitle(name: string) {
  return name
    .replace(/\.torrent$/i, '')
    .replace(/\[[^\]]*]/g, ' ')
    .replace(/\((19|20)\d{2}\)/g, ' ')
    .replace(/[._+]+/g, ' ')
    .replace(/\s+-\s+.+$/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function DownloadsSkeleton({ compact }: { compact?: boolean }) {
  return (
    <section className="grid gap-4 xl:grid-cols-2">
      {skeletonKeys.slice(0, compact ? 2 : skeletonKeys.length).map((key) => (
        <Skeleton key={key} className="h-64 rounded-lg" />
      ))}
    </section>
  )
}

function EmptyDownloads() {
  const { t } = useTranslation()
  const { isAdmin } = useAuth()
  const downloaderMissing = useDownloaderMissing(isAdmin)
  return (
    <Empty className="min-h-[360px] border">
      <EmptyHeader>
        <EmptyMedia variant="icon">
          <DownloadCloud />
        </EmptyMedia>
        <EmptyTitle>{t(downloaderMissing ? 'downloaderMissingTitle' : 'noDownloads')}</EmptyTitle>
        <EmptyDescription>{t(downloaderMissing ? 'downloaderMissingBody' : 'noDownloadsDescription')}</EmptyDescription>
      </EmptyHeader>
      {downloaderMissing ? (
        <EmptyContent>
          <DownloaderSetupLink />
        </EmptyContent>
      ) : null}
    </Empty>
  )
}

function EmptyFilteredDownloads() {
  const { t } = useTranslation()
  return (
    <Empty className="min-h-[280px] border">
      <EmptyHeader>
        <EmptyMedia variant="icon">
          <DownloadCloud />
        </EmptyMedia>
        <EmptyTitle>{t('noFilteredDownloads')}</EmptyTitle>
        <EmptyDescription>{t('noFilteredDownloadsDescription')}</EmptyDescription>
      </EmptyHeader>
    </Empty>
  )
}
