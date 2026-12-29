import { downloadTaskGroup } from '@shared/download-task-groups'
import type { DownloadSummary, DownloadTaskStatus, DownloadWork, LeftOutFile } from '@shared/types/acquisition'
import {
  ArchiveRestore,
  BrushCleaning,
  Download,
  DownloadCloud,
  LoaderCircle,
  Pause,
  Play,
  RotateCcw,
  Trash2,
  X,
} from 'lucide-react'
import { useEffect, useRef } from 'react'
import { useTranslation } from 'react-i18next'
import { useSearchParams } from 'react-router'
import { toast } from 'sonner'
import { getTmdbLanguage } from '@/app/i18n'
import { useAuth } from '@/app/providers/auth'
import { AdminBar } from '@/features/admin/admin-ui'
import { DownloadPlayerDialog } from '@/features/downloads/download-player-dialog'
import { DownloaderSetupLink } from '@/features/downloads/downloader-missing-notice'
import { FilterBar, Segments } from '@/features/title/films-chrome'
import { downloadActionError, failureText } from '@/shared/lib/download-labels'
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
import { movingFirst } from '@/shared/lib/transfer'
import { Button } from '@/shared/ui/button'
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from '@/shared/ui/empty'
import {
  rowButtonClass,
  sizeLabel,
  TransferList,
  TransferRow,
  TransferSkeleton,
  TransferSpeeds,
  transferListClass,
} from '@/shared/ui/transfer-row'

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
      <AdminBar title={t('downloads')} />
      <FilterBar>
        <div className="x-scroller max-w-full overflow-x-auto [&_button]:whitespace-nowrap">
          <Segments
            label={t('status')}
            value={statusFilter}
            options={downloadStatusFilters.map((status) => ({
              value: status,
              label:
                status === 'all'
                  ? t('downloadFilterAll')
                  : status === 'running'
                    ? t('nodeTasksGroup_active')
                    : getStatusLabel(status, t),
              count: overview.counts[status],
            }))}
            onChange={changeStatusFilter}
          />
        </div>
        <span className="ml-auto text-[13px]">
          <TransferSpeeds downloadBps={overview.downloadBps} uploadBps={overview.storageUploadBps} />
        </span>
        {overview.counts.completed ? (
          <Button
            type="button"
            variant="ghost"
            className="h-[38px] shrink-0 rounded-[10px] text-ink-2"
            disabled={clearCompleted.isPending}
            onClick={handleClearCompleted}
          >
            {clearCompleted.isPending ? <LoaderCircle className="animate-spin" /> : <BrushCleaning />}
            {t('clearCompletedDownloads')}
          </Button>
        ) : null}
      </FilterBar>
      <main className="w-full min-w-0 max-w-[1240px] px-4 pt-4 pb-16 sm:px-[56px]">
        {downloads.error ? (
          <p role="alert" className="text-danger text-sm">
            {downloads.error instanceof Error ? downloads.error.message : t('downloadsLoadFailed')}
          </p>
        ) : null}
        {downloads.isLoading ? <TransferSkeleton /> : null}
        {!downloads.isLoading && !downloads.error && tasks.length === 0 ? (
          statusFilter === 'all' ? (
            <EmptyDownloads />
          ) : (
            <EmptyFilteredDownloads />
          )
        ) : null}
        {tasks.length > 0 ? (
          <TransferList className={transferListClass}>
            {movingFirst(tasks).map((task) => (
              <DownloadRow
                key={`${task.downloaderId}:${task.id}`}
                task={task}
                onPlay={() => changePlayer({ id: task.id })}
              />
            ))}
          </TransferList>
        ) : null}
        <div ref={loadMoreRef} className="min-h-1" />
        {downloads.isFetchingNextPage ? <TransferSkeleton /> : null}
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

function DownloadRow({ task, onPlay }: { task: DownloadSummary; onPlay: () => void }) {
  const { t } = useTranslation()
  const work = task.work ?? null
  const title = work?.title ?? getDisplayTitle(task.name)
  const retry = useRetryDownload()
  const remove = useRemoveDownload()
  const pause = usePauseDownload()
  const cancel = useCancelNodeTask()
  const group = downloadTaskGroup(task.status)
  const paused = task.status === 'paused'
  const { isAdmin } = useAuth()
  const fake = task.leftOutFiles.find((file) => file.reason === 'far-shorter-than-film')
  const handedOff = !task.monitoringSupported && task.status === 'submitted'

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

  const meta = [work ? getWorkMeta(work, t) : null, task.downloaderName]
  const play = isPlayable(task) ? (
    <button
      type="button"
      className={rowButtonClass}
      title={t('play')}
      aria-label={t('playTitle', { title })}
      onClick={onPlay}
    >
      <Play className="fill-current" aria-hidden="true" />
    </button>
  ) : null
  const settling = pause.isPending || cancel.isPending

  if (group === 'active' && !handedOff) {
    return (
      <TransferRow
        task={task}
        title={title}
        meta={meta}
        work={work}
        actions={
          <>
            {task.managementSupported ? (
              <button
                type="button"
                className={rowButtonClass}
                title={t(paused ? 'resumeDownload' : 'pauseDownload')}
                aria-label={t(paused ? 'resumeDownloadTitle' : 'pauseDownloadTitle', { title })}
                disabled={settling}
                onClick={handlePause}
              >
                {pause.isPending ? (
                  <LoaderCircle className="animate-spin" />
                ) : paused ? (
                  <Download aria-hidden="true" />
                ) : (
                  <Pause aria-hidden="true" />
                )}
              </button>
            ) : null}
            {paused && task.managementSupported ? (
              <button
                type="button"
                className={rowButtonClass}
                title={t('nodeTaskCancel')}
                aria-label={t('nodeTaskCancel')}
                disabled={settling}
                onClick={handleCancel}
              >
                <X aria-hidden="true" />
              </button>
            ) : null}
            {play}
          </>
        }
      />
    )
  }

  return (
    <>
      <TransferRow
        task={task}
        title={title}
        meta={[...meta, sizeLabel(task.totalBytes)]}
        work={work}
        outcomeHint={task.errorMessage ?? undefined}
        outcome={
          handedOff
            ? t('downloadHandedOff')
            : group === 'failed'
              ? fake
                ? t('downloadProbablyFake', { file: fake.fileMinutes, film: fake.filmMinutes })
                : (failureText(task.failureCode, task.errorMessage, t) ?? getStatusLabel(task.status, t))
              : task.queueReason && task.status === 'queued'
                ? t(`downloadQueueReason_${task.queueReason}`)
                : group === 'queued'
                  ? getStatusLabel(task.status, t)
                  : null
        }
        actions={
          group === 'failed' ? (
            <>
              {fake && isAdmin ? (
                <button
                  type="button"
                  className={rowButtonClass}
                  title={t('downloadStoreAnyway')}
                  aria-label={t('downloadStoreAnyway')}
                  disabled={retry.isPending || remove.isPending}
                  onClick={() => handleRetry(true)}
                >
                  <ArchiveRestore aria-hidden="true" />
                </button>
              ) : null}
              <button
                type="button"
                className={rowButtonClass}
                title={t('remove')}
                aria-label={t('removeDownloadTitle', { title })}
                disabled={remove.isPending || retry.isPending}
                onClick={handleRemove}
              >
                <Trash2 aria-hidden="true" />
              </button>
              <button
                type="button"
                className={rowButtonClass}
                title={t('retry')}
                aria-label={t('retryDownloadTitle', { title })}
                disabled={retry.isPending || remove.isPending}
                onClick={() => handleRetry()}
              >
                {retry.isPending ? <LoaderCircle className="animate-spin" /> : <RotateCcw aria-hidden="true" />}
              </button>
            </>
          ) : (
            play
          )
        }
      />
      {task.leftOutFiles.length ? <LeftOutFiles files={task.leftOutFiles} /> : null}
    </>
  )
}

function LeftOutFiles({ files }: { files: LeftOutFile[] }) {
  const { t } = useTranslation()
  return (
    <li className="px-3 py-2 pl-[52px] text-[12px]">
      <details>
        <summary className="cursor-pointer text-muted-foreground">
          {t('downloadLeftOutCount', { count: files.length })}
        </summary>
        <ul aria-label={t('downloadLeftOutTitle')} className="mt-2 space-y-1.5">
          {files.map((file) => (
            <li key={file.path} className="flex flex-col gap-0.5 sm:flex-row sm:items-baseline sm:gap-3">
              <span className="min-w-0 break-all font-mono text-xs">{file.path}</span>
              <span className="shrink-0 text-muted-foreground text-xs">
                {t(`downloadLeftOutReason_${file.reason}`)}
              </span>
            </li>
          ))}
        </ul>
      </details>
    </li>
  )
}

function getStatusLabel(status: DownloadTaskStatus, t: (key: string) => string) {
  return status === 'completed' ? t('downloadStatusCompleted') : t(`downloadStatus_${status}`)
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
