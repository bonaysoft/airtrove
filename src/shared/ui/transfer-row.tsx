import { downloadTaskGroup } from '@shared/download-task-groups'
import type { DownloadTaskStatus, DownloadWork } from '@shared/types/acquisition'
import { ArrowDown, ArrowUp, BookOpen, ChevronDown, Clapperboard, Disc3 } from 'lucide-react'
import { type ReactNode, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { peersLabel } from '@/shared/lib/download-labels'
import { downloadStatusText } from '@/shared/lib/download-outcome'
import { formatSize, formatSizeOf, formatSpeed } from '@/shared/lib/format-size'
import { minutesLeft, transferMovedBytes, transferPercent, transferStage } from '@/shared/lib/transfer'
import { cn } from '@/shared/lib/utils'
import { Skeleton } from '@/shared/ui/skeleton'

export interface TransferTask {
  status: DownloadTaskStatus
  stage?: 'downloading' | 'uploading' | null
  downloadedBytes: number
  storageUploadedBytes: number
  checkedBytes: number | null
  totalBytes: number | null
  downloadBps: number
  storageUploadBps: number
  connections: number | null
  seeders: number | null
}

type Work = Pick<DownloadWork, 'kind' | 'imageUrl'> | null

export function TransferArt({ work, className }: { work: Work; className?: string }) {
  const square = work?.kind === 'album' || work?.kind === 'song'
  const [brokenUrl, setBrokenUrl] = useState<string | null>(null)
  const Icon = square ? Disc3 : work?.kind === 'book' ? BookOpen : Clapperboard
  return (
    <span
      aria-hidden="true"
      className={cn(
        'relative block w-6 shrink-0 overflow-hidden rounded-[4px] bg-glass',
        square ? 'aspect-square' : 'aspect-[2/3]',
        className,
      )}
    >
      {work?.imageUrl && work.imageUrl !== brokenUrl ? (
        <img
          src={work.imageUrl}
          alt=""
          loading="lazy"
          onError={() => setBrokenUrl(work.imageUrl)}
          className="absolute inset-0 size-full object-cover"
        />
      ) : (
        <span className="absolute inset-0 grid place-items-center text-ink-3">
          <Icon className="size-1/2" strokeWidth={1.6} />
        </span>
      )}
    </span>
  )
}

const STAGE_LABEL = {
  downloading: 'transferDownload',
  checking: 'transferCheck',
  uploading: 'transferUpload',
} as const

// [spec: downloads/tasks/progress/both-transfers-shown]
// [spec: downloads/tasks/progress/check-shown]
export function TransferProgress({ task, name }: { task: TransferTask; name: string }) {
  const { t } = useTranslation()
  const stage = transferStage(task)
  const uploading = stage === 'uploading'
  const running = task.status === 'running'
  const moved = transferMovedBytes(task)
  const percent = transferPercent(moved, task.totalBytes)
  const minutes =
    running && stage !== 'checking'
      ? minutesLeft(moved, task.totalBytes, uploading ? task.storageUploadBps : task.downloadBps)
      : null
  const layers = [
    {
      label: t('transferDownload'),
      percent: stage === 'downloading' ? percent : 100,
      className: 'bg-in-flight',
    },
    ...(stage === 'checking' ? [{ label: t('transferCheck'), percent, className: 'bg-ready/50' }] : []),
    {
      label: t('transferUpload'),
      percent: uploading ? percent : 0,
      className: 'bg-ready',
    },
  ]
  return (
    <div className="min-w-0">
      <div className={cn('relative h-1 overflow-hidden rounded-full bg-ink/10', !running && 'opacity-50')}>
        {layers.map((layer) => (
          <span
            key={layer.label}
            role="progressbar"
            aria-label={`${name} · ${layer.label}`}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={layer.percent ?? undefined}
            className={cn(
              'absolute inset-y-0 left-0 rounded-full transition-[width] duration-700 ease-out-quint motion-reduce:transition-none',
              layer.className,
            )}
            style={{ width: `${layer.percent ?? 0}%` }}
          />
        ))}
      </div>
      <p className="mt-1 flex justify-between gap-3 whitespace-nowrap text-[12px] text-ink-3 leading-4 tabular-nums">
        <span className="truncate">
          {percent === null || task.totalBytes === null ? (
            t('transferFindingFiles')
          ) : (
            <>
              <span className="text-ink-2">
                {t(STAGE_LABEL[stage])} {percent}%
              </span>
              {` · ${formatSizeOf(moved, task.totalBytes)}`}
            </>
          )}
        </span>
        {minutes === null ? null : (
          <span>
            {minutes < 90
              ? t('transferMinutesLeft', { count: minutes })
              : t('transferHoursLeft', { count: Math.round(minutes / 60) })}
          </span>
        )}
      </p>
    </div>
  )
}

export function CurrentSpeed({ task }: { task: TransferTask }) {
  const { t } = useTranslation()
  const stage = transferStage(task)
  if (task.status !== 'running' || stage === 'checking')
    return <span className="text-ink-3">{downloadStatusText(task, t)}</span>
  const uploading = stage === 'uploading'
  return (
    <TransferSpeeds
      downloadBps={uploading ? null : task.downloadBps}
      uploadBps={uploading ? task.storageUploadBps : null}
    />
  )
}

const GROUP_TONE = { active: 'text-in-flight', queued: 'text-ink-3', completed: 'text-ready', failed: 'text-danger' }

// [spec: downloads/tasks/showing/status-apart-from-reason]
export function TransferStatus({ task }: { task: Pick<TransferTask, 'status' | 'stage' | 'checkedBytes'> }) {
  const { t } = useTranslation()
  const tone = task.status === 'canceled' ? 'text-ink-3' : GROUP_TONE[downloadTaskGroup(task.status)]
  return <span className={tone}>{downloadStatusText(task, t)}</span>
}

function TransferNote({ note, message }: { note: string; message: string | null }) {
  const { t } = useTranslation()
  if (!message || message === note)
    return <p className={cn('wrap-anywhere', message === null && 'line-clamp-2')}>{note}</p>
  return (
    <details className="group">
      <summary
        title={t('downloadOriginalMessage')}
        className="flex cursor-pointer list-none items-start gap-1 [&::-webkit-details-marker]:hidden"
      >
        <span className="line-clamp-2 min-w-0 wrap-anywhere">{note}</span>
        <ChevronDown
          aria-hidden="true"
          className="mt-0.5 size-3 shrink-0 text-ink-3 transition-transform group-open:rotate-180"
        />
      </summary>
      <p className="mt-1 wrap-anywhere font-mono text-[11px] text-ink-3">{message}</p>
    </details>
  )
}

export function TransferRow({
  task,
  title,
  meta,
  work,
  still = false,
  note = null,
  message = null,
  actions,
  onOpen,
}: {
  task: TransferTask
  title: string
  meta: ReadonlyArray<string | null | undefined>
  work: Work
  still?: boolean
  note?: string | null
  message?: string | null
  actions?: ReactNode
  onOpen?: () => void
}) {
  const { t } = useTranslation()
  const moving = !still
  const titleClass = 'block max-w-full truncate text-left font-semibold text-[14px] text-ink leading-5'
  return (
    <li
      aria-label={title}
      className={cn(
        'relative grid grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-x-3 gap-y-1.5 px-3 py-2',
        actions === undefined
          ? '@min-[640px]:grid-cols-[auto_minmax(0,1fr)_minmax(0,300px)_92px]'
          : '@min-[640px]:grid-cols-[auto_minmax(0,1fr)_minmax(0,300px)_92px_68px]',
        '@min-[640px]:gap-x-4',
        onOpen && 'transition-colors hover:bg-glass',
      )}
    >
      <TransferArt work={work} />
      <div className="min-w-0">
        {onOpen ? (
          <button
            type="button"
            onClick={onOpen}
            className={cn(titleClass, 'after:absolute after:inset-0 after:content-[""]')}
          >
            {title}
          </button>
        ) : (
          <b className={titleClass}>{title}</b>
        )}
        <p className="truncate text-[12px] text-ink-3 leading-4 tabular-nums">
          {[...meta, moving ? peersLabel(task, t) : null].filter(Boolean).join(' · ')}
        </p>
      </div>
      {moving ? (
        <>
          <div className="@max-[640px]:col-span-2 @max-[640px]:col-start-2 @max-[640px]:row-start-2">
            <TransferProgress task={task} name={title} />
          </div>
          <span className="whitespace-nowrap text-right text-[13px] tabular-nums @max-[640px]:hidden">
            <CurrentSpeed task={task} />
          </span>
          <span
            className={cn(
              'flex items-center gap-1 text-[13px]',
              actions === undefined ? '@min-[640px]:hidden' : 'justify-end',
            )}
          >
            <span className="mr-1 whitespace-nowrap tabular-nums @min-[640px]:hidden">
              <CurrentSpeed task={task} />
            </span>
            <span className="relative z-10 flex gap-1">{actions}</span>
          </span>
        </>
      ) : (
        <>
          <div className="flex gap-2 @max-[640px]:col-span-2 @max-[640px]:col-start-2 @max-[640px]:row-start-2 @min-[640px]:contents">
            <span className="shrink-0 text-[12px] leading-4 @min-[640px]:col-start-4 @min-[640px]:row-start-1 @min-[640px]:text-right">
              <TransferStatus task={task} />
            </span>
            {note ? (
              <div className="min-w-0 text-[12px] text-ink-2 leading-4 @min-[640px]:col-start-3 @min-[640px]:row-start-1">
                <TransferNote note={note} message={message} />
              </div>
            ) : null}
          </div>
          {actions === undefined ? null : (
            <span className="relative z-10 flex justify-end gap-1 @min-[640px]:col-start-5 @min-[640px]:row-start-1">
              {actions}
            </span>
          )}
        </>
      )}
    </li>
  )
}

export function TransferList({ children, className }: { children: ReactNode; className?: string }) {
  return <ul className={cn('@container divide-y divide-line', className)}>{children}</ul>
}

export const transferListClass = 'overflow-hidden rounded-xl border border-line bg-ground-raise'

export function TransferSkeleton() {
  return (
    <div role="status" className={cn(transferListClass, 'divide-y divide-line')}>
      {['first', 'second', 'third', 'fourth'].map((key) => (
        <div key={key} className="flex items-center gap-4 px-3 py-2">
          <Skeleton className="h-9 w-6 rounded-[4px]" />
          <Skeleton className="h-3.5 w-1/4" />
          <Skeleton className="ml-auto h-1 w-1/3" />
        </div>
      ))}
    </div>
  )
}

export function TransferSpeeds({ downloadBps, uploadBps }: { downloadBps: number | null; uploadBps: number | null }) {
  const { t } = useTranslation()
  const speeds = [
    { key: 'transferDownload', Icon: ArrowDown, bps: downloadBps, tone: 'text-in-flight' },
    { key: 'transferUpload', Icon: ArrowUp, bps: uploadBps, tone: 'text-ready' },
  ]
  return (
    <span className="inline-flex max-w-full flex-wrap items-center gap-x-2.5 tabular-nums">
      {speeds.map(({ key, Icon, bps, tone }) =>
        bps === null ? null : (
          <span
            key={key}
            className={cn('inline-flex items-center gap-0.5 whitespace-nowrap', bps > 0 ? tone : 'text-ink-3')}
          >
            <Icon className="size-3.5 shrink-0" strokeWidth={2} aria-hidden="true" />
            <span className="sr-only">{t(key)} </span>
            {formatSpeed(bps)}
          </span>
        ),
      )}
    </span>
  )
}

export function sizeLabel(totalBytes: number | null): string | null {
  return totalBytes ? formatSize(totalBytes) : null
}

export const rowButtonClass =
  'grid size-8 place-items-center rounded-lg text-ink-2 transition-colors hover:bg-glass-hover hover:text-ink disabled:pointer-events-none disabled:opacity-40 [&_svg]:size-4'
