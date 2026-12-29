import type { DownloadTaskStatus } from '@shared/types/acquisition'
import { ArrowDown, ArrowUp, Check } from 'lucide-react'
import { Fragment } from 'react'
import { useTranslation } from 'react-i18next'
import { peersLabel } from '@/shared/lib/download-labels'
import { formatSizeOf, formatSpeed } from '@/shared/lib/format-size'
import { minutesLeft, transferPercent } from '@/shared/lib/transfer'
import { cn } from '@/shared/lib/utils'

export interface TransferTask {
  status: DownloadTaskStatus
  stage?: 'downloading' | 'uploading' | null
  downloadedBytes: number
  storageUploadedBytes: number
  totalBytes: number | null
  downloadBps: number
  storageUploadBps: number
  connections: number | null
  seeders: number | null
}

type LaneState = 'waiting' | 'moving' | 'done'

// [spec: downloads/tasks/progress/both-transfers-shown]
export function TransferProgress({ task, name, className }: { task: TransferTask; name: string; className?: string }) {
  const { t } = useTranslation()
  const uploading = task.stage === 'uploading'
  const lanes = [
    {
      key: 'download',
      Icon: ArrowDown,
      label: t('transferDownload'),
      state: (uploading ? 'done' : 'moving') as LaneState,
      percent: uploading ? 100 : transferPercent(task.downloadedBytes, task.totalBytes),
      bps: task.downloadBps,
    },
    {
      key: 'upload',
      Icon: ArrowUp,
      label: t('transferUpload'),
      state: (uploading ? 'moving' : 'waiting') as LaneState,
      percent: uploading ? transferPercent(task.storageUploadedBytes, task.totalBytes) : 0,
      bps: task.storageUploadBps,
    },
  ]
  return (
    <div className={cn('min-w-0 text-[12px] text-ink-2 tabular-nums', className)}>
      <div className="grid grid-cols-[auto_auto_minmax(32px,1fr)_auto] items-center gap-x-2 gap-y-1">
        {lanes.map(({ key, Icon, label, state, percent, bps }) => (
          <Fragment key={key}>
            <Icon
              className={cn('size-3.5', state === 'moving' ? 'text-in-flight' : 'text-ink-3')}
              strokeWidth={2}
              aria-hidden="true"
            />
            <span className={cn('whitespace-nowrap', state === 'moving' ? 'text-ink' : 'text-ink-3')}>{label}</span>
            <span
              role="progressbar"
              aria-label={`${name} · ${label}`}
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={percent ?? undefined}
              className="block h-1 overflow-hidden rounded-sm bg-ink/12"
            >
              <i
                className={cn('block h-full rounded-sm', state === 'done' ? 'bg-ready' : 'bg-in-flight')}
                style={{ width: `${percent ?? 0}%` }}
              />
            </span>
            <span className="min-w-[106px] whitespace-nowrap text-right">
              {state === 'done' ? (
                <span className="inline-flex items-center gap-1 text-ready">
                  <Check className="size-3" strokeWidth={2} aria-hidden="true" />
                  {t('transferDone')}
                </span>
              ) : state === 'waiting' ? (
                <span className="text-ink-3">{t('transferWaiting')}</span>
              ) : (
                [
                  percent === null ? null : `${percent}%`,
                  task.status === 'running' ? formatSpeed(bps) : t(`downloadStatus_${task.status}`),
                ]
                  .filter(Boolean)
                  .join(' · ')
              )}
            </span>
          </Fragment>
        ))}
      </div>
      <TransferFacts task={task} />
    </div>
  )
}

function TransferFacts({ task }: { task: TransferTask }) {
  const { t } = useTranslation()
  const uploading = task.stage === 'uploading'
  const moved = uploading ? task.storageUploadedBytes : task.downloadedBytes
  const minutes =
    task.status === 'running'
      ? minutesLeft(moved, task.totalBytes, uploading ? task.storageUploadBps : task.downloadBps)
      : null
  const facts = [
    task.totalBytes ? formatSizeOf(moved, task.totalBytes) : null,
    minutes === null ? null : t('overviewEta', { count: minutes }),
    peersLabel(task, t),
  ].filter(Boolean)
  return facts.length > 0 ? <p className="mt-1.5 text-ink-3 leading-snug">{facts.join(' · ')}</p> : null
}

export function TransferSpeeds({ downloadBps, uploadBps }: { downloadBps: number | null; uploadBps: number | null }) {
  const { t } = useTranslation()
  const speeds = [
    { key: 'transferDownload', Icon: ArrowDown, bps: downloadBps },
    { key: 'transferUpload', Icon: ArrowUp, bps: uploadBps },
  ]
  return (
    <span className="inline-flex max-w-full flex-wrap items-center gap-x-2 tabular-nums">
      {speeds.map(({ key, Icon, bps }) =>
        bps === null ? null : (
          <span key={key} className="inline-flex items-center gap-0.5 whitespace-nowrap">
            <Icon className="size-3.5 shrink-0" strokeWidth={2} aria-hidden="true" />
            <span className="sr-only">{t(key)} </span>
            {formatSpeed(bps)}
          </span>
        ),
      )}
    </span>
  )
}
