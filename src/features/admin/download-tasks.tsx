import { type DownloadTaskGroup, downloadTaskGroup } from '@shared/download-task-groups'
import type {
  AdminDownloadTask,
  AdminDownloadTaskDetails,
  AdminDownloadTaskLive,
  AdminDownloadTaskWatch,
  DownloaderSummary,
} from '@shared/types/acquisition'
import { useQuery } from '@tanstack/react-query'
import { type ReactNode, useEffect } from 'react'
import { useTranslation } from 'react-i18next'
import { Link } from 'react-router'
import { toast } from 'sonner'
import { AdminGlyph } from '@/features/admin/admin-glyphs'
import { nodeName, taskName } from '@/features/admin/admin-nodes'
import { adminButtonClass, adminButtonLightClass, spokenDay } from '@/features/admin/admin-ui'
import { listMembers } from '@/shared/api'
import { downloadActionError, failureText } from '@/shared/lib/download-labels'
import { episodeWatchPath } from '@/shared/lib/episode-play'
import { formatSize } from '@/shared/lib/format-size'
import { useDownloaders } from '@/shared/lib/hooks/use-downloader-queries'
import { useIsMobile } from '@/shared/lib/hooks/use-mobile'
import {
  useCancelNodeTask,
  useNodeTask,
  useNodeTasks,
  usePauseNodeTask,
  useRemoveNodeTask,
  useResumeNodeTask,
  useRetryNodeTask,
} from '@/shared/lib/hooks/use-node-task-queries'
import { queryKeys } from '@/shared/lib/query-keys'
import { cn } from '@/shared/lib/utils'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from '@/shared/ui/dropdown-menu'
import { Sheet, SheetContent, SheetTitle } from '@/shared/ui/sheet'
import { TransferProgress, TransferSpeeds } from '@/shared/ui/transfer-progress'

export interface TaskFilters {
  group: DownloadTaskGroup | null
  downloaderId: string | null
  requesterId: string | null
  selected: string | null
}

const GROUPS: Array<DownloadTaskGroup | null> = [null, 'active', 'queued', 'completed', 'failed']

export function TasksTab({
  filters,
  onChange,
}: {
  filters: TaskFilters
  onChange: (next: Partial<TaskFilters>) => void
}) {
  const { t } = useTranslation()
  const isMobile = useIsMobile()
  const query = {
    group: filters.group ?? undefined,
    downloaderId: filters.downloaderId ?? undefined,
    requesterId: filters.requesterId ?? undefined,
  }
  const tasks = useNodeTasks(query)
  const nodes = useDownloaders()
  const members = useQuery({ queryKey: queryKeys.members.root, queryFn: listMembers })
  const pages = tasks.data?.pages ?? []
  const items = pages.flatMap((page) => page.items)
  const counts = pages[0]?.counts
  const selectedId = filters.selected ?? (isMobile ? null : (items[0]?.id ?? null))

  useEffect(() => {
    if (tasks.error) toast.error(tasks.error instanceof Error ? tasks.error.message : t('nodeTasksLoadFailed'))
  }, [tasks.error, t])

  const nodeOptions = (nodes.data ?? []).map((node) => ({ value: node.id, label: nodeName(node, t) }))
  const memberOptions = (members.data ?? []).map((member) => ({ value: member.id, label: member.name }))

  return (
    <>
      <div className="mt-2 mb-3.5 flex flex-wrap items-center gap-2.5">
        <div className="max-w-full overflow-x-auto">
          <fieldset
            aria-label={t('nodeTasksGroups')}
            className="m-0 min-w-0 border-0 inline-flex rounded-[10px] bg-glass p-[3px]"
          >
            {GROUPS.map((group) => (
              <button
                key={group ?? 'all'}
                type="button"
                aria-pressed={filters.group === group}
                onClick={() => onChange({ group, selected: null })}
                className="h-8 whitespace-nowrap rounded-lg px-3.5 font-semibold text-[14px] text-ink-2 aria-pressed:bg-glass-hover aria-pressed:text-ink"
              >
                {t(`nodeTasksGroup_${group ?? 'all'}`)}
                {counts ? (
                  <em className="ml-1.5 font-medium text-ink-3 not-italic tabular-nums">{counts[group ?? 'all']}</em>
                ) : null}
              </button>
            ))}
          </fieldset>
        </div>
        <FilterMenu
          label={t('nodeTasksNode')}
          value={filters.downloaderId}
          options={nodeOptions}
          onChange={(downloaderId) => onChange({ downloaderId, selected: null })}
        />
        <FilterMenu
          label={t('nodeTasksRequester')}
          value={filters.requesterId}
          options={memberOptions}
          onChange={(requesterId) => onChange({ requesterId, selected: null })}
        />
      </div>
      <div className="grid items-start gap-[18px] lg:grid-cols-[minmax(0,1fr)_320px] xl:grid-cols-[minmax(0,1fr)_380px]">
        <div className="@container overflow-hidden rounded-2xl border border-line bg-ground-raise">
          {tasks.isLoading ? <p className="px-4 py-6 text-[14px] text-ink-3">{t('loading')}</p> : null}
          {tasks.isSuccess && items.length === 0 ? (
            <p className="px-4 py-6 text-[14px] text-ink-3">{t('nodeTasksEmpty')}</p>
          ) : null}
          <ul>
            {items.map((task) => (
              <TaskRow
                key={task.id}
                task={task}
                selected={task.id === selectedId}
                onSelect={() => onChange({ selected: task.id })}
              />
            ))}
          </ul>
          {tasks.hasNextPage ? (
            <div className="border-line border-t p-3 text-center">
              <button
                type="button"
                className={adminButtonClass}
                disabled={tasks.isFetchingNextPage}
                onClick={() => void tasks.fetchNextPage()}
              >
                {t('loadMore')}
              </button>
            </div>
          ) : null}
        </div>
        {isMobile ? (
          <Sheet open={selectedId !== null} onOpenChange={(open) => (open ? null : onChange({ selected: null }))}>
            <SheetContent side="bottom" className="max-h-[85vh] overflow-y-auto bg-ground-raise p-[18px]">
              <SheetTitle className="sr-only">{t('nodeTasksDetail')}</SheetTitle>
              {selectedId ? <TaskDetail id={selectedId} nodes={nodes.data ?? []} /> : null}
            </SheetContent>
          </Sheet>
        ) : selectedId ? (
          <aside
            aria-label={t('nodeTasksDetail')}
            className="sticky top-5 rounded-2xl border border-line bg-ground-raise p-[18px]"
          >
            <TaskDetail id={selectedId} nodes={nodes.data ?? []} />
          </aside>
        ) : null}
      </div>
    </>
  )
}

function FilterMenu({
  label,
  value,
  options,
  onChange,
}: {
  label: string
  value: string | null
  options: Array<{ value: string; label: string }>
  onChange: (value: string | null) => void
}) {
  const { t } = useTranslation()
  const current = options.find((option) => option.value === value)
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        className={cn(
          'inline-flex h-[38px] items-center gap-2 rounded-[10px] bg-glass pr-3 pl-3.5 font-medium text-[14px] text-ink-2',
          value && 'bg-glass-hover text-ink',
        )}
      >
        {label}：{current?.label ?? t('nodeTasksAll')}
        <AdminGlyph name="chevd" className="size-3.5" />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start">
        <DropdownMenuRadioGroup value={value ?? ''} onValueChange={(next) => onChange(next ? String(next) : null)}>
          <DropdownMenuRadioItem value="">{t('nodeTasksAll')}</DropdownMenuRadioItem>
          {options.map((option) => (
            <DropdownMenuRadioItem key={option.value} value={option.value}>
              {option.label}
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

function TaskRow({ task, selected, onSelect }: { task: AdminDownloadTask; selected: boolean; onSelect: () => void }) {
  const meta = [task.request?.grade, task.totalBytes ? formatSize(task.totalBytes) : null, task.downloaderName]
    .filter(Boolean)
    .join(' · ')
  return (
    <li className="border-line border-t first:border-t-0">
      <button
        type="button"
        aria-pressed={selected}
        onClick={onSelect}
        className="grid w-full grid-cols-[36px_minmax(0,1fr)] items-center gap-x-3.5 gap-y-2.5 px-4 py-3 text-left hover:bg-glass aria-pressed:bg-glass-hover @min-[640px]:grid-cols-[36px_minmax(0,1fr)_minmax(0,320px)] @min-[640px]:gap-x-5"
      >
        <Poster url={task.work?.imageUrl ?? null} className="h-[54px] w-9 rounded-[5px]" />
        <div className="min-w-0">
          <b className="block truncate font-semibold text-[14px] text-ink">{taskName(task)}</b>
          <span className="mt-0.5 block truncate text-[12px] text-ink-2">{meta}</span>
          {task.work ? (
            <code className="mt-1 block truncate font-medium font-mono text-[11px] text-ink-3">{task.name}</code>
          ) : null}
        </div>
        <div className="col-start-2 min-w-0 @min-[640px]:col-start-3">
          {downloadTaskGroup(task.status) === 'active' ? (
            <TransferProgress task={task} name={taskName(task)} />
          ) : (
            <TaskOutcome task={task} />
          )}
        </div>
      </button>
    </li>
  )
}

function TaskOutcome({ task }: { task: AdminDownloadTask }) {
  const { t, i18n } = useTranslation()
  const group = downloadTaskGroup(task.status)
  const status = task.status === 'canceled' ? 'canceled' : group
  return (
    <p className={cn('text-[12px] @min-[640px]:text-right', STATUS_TONE[group])}>
      {t(`nodeTaskStatus_${status}`)}
      {group === 'completed' ? (
        <span className="text-ink-3"> · {spokenDay(task.completedAt ?? task.updatedAt, t, i18n.language)}</span>
      ) : null}
    </p>
  )
}

function Poster({ url, className }: { url: string | null; className: string }) {
  return url ? (
    <img src={url} alt="" className={cn('object-cover', className)} />
  ) : (
    <span className={cn('bg-glass', className)} aria-hidden="true" />
  )
}

const STATUS_TONE: Record<DownloadTaskGroup, string> = {
  active: 'text-in-flight',
  queued: 'text-ink-3',
  completed: 'text-ready',
  failed: 'text-danger',
}

function TaskDetail({ id, nodes }: { id: string; nodes: DownloaderSummary[] }) {
  const { t, i18n } = useTranslation()
  const detail = useNodeTask(id)
  const task = detail.data
  if (!task) {
    return <p className="text-[14px] text-ink-3">{detail.error ? t('nodeTaskLoadFailed') : t('loading')}</p>
  }
  const group = downloadTaskGroup(task.status)
  const node = nodes.find((item) => item.id === task.downloaderId)
  const meta = [task.request?.grade, task.totalBytes ? formatSize(task.totalBytes) : null].filter(Boolean).join(' · ')
  const statusKey =
    group === 'active'
      ? task.status === 'paused' || task.status === 'pausing'
        ? 'paused'
        : 'active'
      : group === 'failed' && task.status === 'canceled'
        ? 'canceled'
        : group
  return (
    <div className="flex flex-col gap-3.5">
      <div className="flex gap-3">
        <Poster url={task.work?.imageUrl ?? null} className="h-[78px] w-[52px] shrink-0 rounded-md" />
        <div className="min-w-0">
          <b className="block font-semibold text-[15px] text-ink wrap-anywhere">{taskName(task)}</b>
          <small className="mt-1 block text-[12px] text-ink-3">
            <span className={STATUS_TONE[group]}>● {t(`nodeTaskStatus_${statusKey}`)}</span>
            {meta ? ` · ${meta}` : null}
          </small>
          <small className="mt-1 block text-[12px] text-ink-3">
            {t('nodeTaskRequestedBy', {
              name: task.requester.name,
              when: spokenDay(task.createdAt, t, i18n.language),
            })}
          </small>
        </div>
      </div>
      {group === 'active' ? (
        <TransferProgress task={task} name={taskName(task)} className="rounded-xl bg-glass p-3" />
      ) : null}
      {task.error ? (
        <p className="text-[13px] text-danger" title={task.error}>
          {failureText(task.failureCode, task.error, t)}
        </p>
      ) : null}
      <dl className="grid grid-cols-[84px_minmax(0,1fr)] gap-x-3 gap-y-2 text-[13px]">
        <Row label={t('nodeTaskRelease')}>
          <code className="font-medium font-mono text-[12px]">{task.name}</code>
        </Row>
        {task.infoHash ? (
          <Row label={t('nodeTaskInfoHash')}>
            <code className="font-medium font-mono text-[12px]">{task.infoHash}</code>
          </Row>
        ) : null}
        {task.pieces ? (
          <Row label={t('nodeTaskPieces')}>
            {t('nodeTaskPiecesValue', { count: task.pieces.count, size: formatSize(task.pieces.length) })}
          </Row>
        ) : null}
        {task.request?.indexer ? <Row label={t('nodeTaskSource')}>{task.request.indexer}</Row> : null}
        <Row label={t('nodeTaskNode')}>{node ? nodeName(node, t) : task.downloaderName}</Row>
        {task.live ? (
          <Row label={t('nodeTaskConnections')}>
            {[
              t('nodeTaskConnectionsValue', { count: task.live.connections }),
              task.live.seeders === null ? null : t('nodeTaskSeedersValue', { count: task.live.seeders }),
            ]
              .filter(Boolean)
              .join(' · ')}
          </Row>
        ) : null}
        {task.storage || task.destination ? (
          <Row label={t('nodeTaskDestination')}>
            {[task.storage?.name, task.destination].filter(Boolean).join(' / ')}
          </Row>
        ) : null}
      </dl>
      {task.live ? (
        <LiveFiles live={task.live} />
      ) : task.files.length > 0 ? (
        <div>
          <h5 className="mb-1.5 font-semibold text-[12px] text-ink-3">{t('nodeTaskFiles')}</h5>
          {task.files.map((file) => (
            <div key={file.path} className="flex justify-between gap-2.5 border-line border-t py-1.5 text-[12px]">
              <code className="truncate font-medium font-mono">{file.path}</code>
              <span className="flex-none text-ink-3">{formatSize(file.sizeBytes)}</span>
            </div>
          ))}
        </div>
      ) : null}
      {task.live && task.live.seeders !== null ? <LivePeers live={task.live} /> : null}
      <TaskActions task={task} />
    </div>
  )
}

function percentOf(part: number, whole: number): number {
  return whole > 0 ? Math.floor((Math.min(part, whole) / whole) * 100) : 0
}

function LiveFiles({ live }: { live: AdminDownloadTaskLive }) {
  const { t } = useTranslation()
  if (live.files.length === 0) return null
  return (
    <section aria-label={t('nodeTaskFiles')}>
      <h5 className="mb-1.5 font-semibold text-[12px] text-ink-3">{t('nodeTaskFiles')}</h5>
      {live.files.map((file) => {
        const percent = percentOf(file.completedBytes, file.sizeBytes)
        return (
          <div key={file.path} className="border-line border-t py-1.5 text-[12px]">
            <div className="flex justify-between gap-2.5">
              <code className="truncate font-medium font-mono">{file.path.split('/').at(-1)}</code>
              <span className="flex-none text-ink-3">
                {t('nodeTaskFileProgress', {
                  done: formatSize(file.completedBytes),
                  size: formatSize(file.sizeBytes),
                  percent,
                })}
              </span>
            </div>
            <div
              className="mt-1 h-1 overflow-hidden rounded-full bg-glass"
              role="progressbar"
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={percent}
              aria-label={file.path}
            >
              <div className="h-full bg-in-flight" style={{ width: `${percent}%` }} />
            </div>
          </div>
        )
      })}
    </section>
  )
}

function LivePeers({ live }: { live: AdminDownloadTaskLive }) {
  const { t } = useTranslation()
  return (
    <section aria-label={t('nodeTaskPeers')}>
      <h5 className="mb-1.5 font-semibold text-[12px] text-ink-3">
        {t('nodeTaskPeers')} · {live.peers.length}
      </h5>
      {live.peers.length === 0 ? (
        <p className="text-[12px] text-ink-3">{t('nodeTaskPeersEmpty')}</p>
      ) : (
        live.peers.map((peer) => (
          <div key={peer.address} className="flex justify-between gap-2.5 border-line border-t py-1.5 text-[12px]">
            <span className="min-w-0">
              <code className="block truncate font-medium font-mono">{peer.address}</code>
              <small className="block text-ink-3">{peer.client ?? t('nodeTaskPeerUnknownClient')}</small>
            </span>
            <span className="flex-none text-right text-ink-3">
              <TransferSpeeds downloadBps={peer.downloadBps} uploadBps={peer.uploadBps} />
              <small className="block">{Math.floor(peer.progress * 100)}%</small>
            </span>
          </div>
        ))
      )}
    </section>
  )
}

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <>
      <dt className="text-ink-3">{label}</dt>
      <dd className="m-0 break-all text-ink">{children}</dd>
    </>
  )
}

function TaskActions({ task }: { task: AdminDownloadTaskDetails }) {
  const { t } = useTranslation()
  const cancel = useCancelNodeTask()
  const retry = useRetryNodeTask()
  const remove = useRemoveNodeTask()
  const pause = usePauseNodeTask()
  const resume = useResumeNodeTask()
  const group = downloadTaskGroup(task.status)
  const run = (mutation: { mutateAsync: (id: string) => Promise<unknown> }, done: string) => () => {
    mutation.mutateAsync(task.id).then(
      () => toast.success(t(done)),
      (error: unknown) => toast.error(downloadActionError(error, t('nodeTaskActionFailed'), t)),
    )
  }
  const pending = cancel.isPending || retry.isPending || remove.isPending || pause.isPending || resume.isPending
  const buttons: ReactNode[] = []
  if (task.watch) {
    buttons.push(
      <Link key="watch" to={watchPath(task.watch)} className={adminButtonLightClass}>
        <AdminGlyph name="play" />
        {t('nodeTaskWatch')}
      </Link>,
    )
  }
  if (task.pausable) {
    buttons.push(
      <button
        key="pause"
        type="button"
        className={adminButtonClass}
        disabled={pending}
        onClick={run(pause, 'nodeTaskPaused')}
      >
        {t('nodeTaskPause')}
      </button>,
    )
  }
  if (task.status === 'paused') {
    buttons.push(
      <button
        key="resume"
        type="button"
        className={adminButtonClass}
        disabled={pending}
        onClick={run(resume, 'nodeTaskResumed')}
      >
        {t('nodeTaskResume')}
      </button>,
    )
  }
  if (group === 'active' || group === 'queued') {
    buttons.push(
      <button
        key="cancel"
        type="button"
        className={cn(adminButtonClass, 'text-danger')}
        disabled={pending}
        onClick={run(cancel, 'nodeTaskCanceled')}
      >
        {t('nodeTaskCancel')}
      </button>,
    )
  }
  if (group === 'failed') {
    if (task.request) {
      buttons.push(
        <Link key="change" to={`/admin/requests?tab=all&pick=${task.request.id}`} className={adminButtonLightClass}>
          <AdminGlyph name="search" />
          {t('nodeTaskChangeRelease')}
        </Link>,
      )
    }
    buttons.push(
      <button
        key="retry"
        type="button"
        className={adminButtonClass}
        disabled={pending}
        onClick={run(retry, 'nodeTaskRetried')}
      >
        <AdminGlyph name="refresh" />
        {t('nodeTaskRetry')}
      </button>,
    )
  }
  if (group === 'completed' || group === 'failed') {
    buttons.push(
      <button
        key="remove"
        type="button"
        className={adminButtonClass}
        disabled={pending}
        onClick={run(remove, 'nodeTaskRemoved')}
      >
        {t('nodeTaskRemove')}
      </button>,
    )
  }
  return buttons.length > 0 ? <div className="mt-1 flex flex-wrap gap-2">{buttons}</div> : null
}

function watchPath(watch: AdminDownloadTaskWatch): string {
  return watch.kind === 'movie'
    ? `/watch/movie/${watch.tmdbId}`
    : episodeWatchPath(watch.tmdbId, watch.seasonNumber, watch.episodeNumber)
}
