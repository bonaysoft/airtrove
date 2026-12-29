import { downloadTaskGroup } from '@shared/download-task-groups'
import type { DownloadFailureCode } from '@shared/downloads'
import type { DownloadTaskStatus, LeftOutFile } from '@shared/types/acquisition'
import type { HostedQueueReason } from '@shared/types/platform'
import { DRIVE_REAUTHORIZATION_MESSAGE } from '@shared/types/storage'
import { transferStage } from '@/shared/lib/transfer'

type Translate = (key: string, options?: Record<string, unknown>) => string

const CANCELED_BY_USER = 'Canceled by user.'

const CAUSES: ReadonlyArray<{ pattern: RegExp; key: string; value?: 'status' }> = [
  { pattern: /There is already a different file at this location/u, key: 'locationTaken' },
  {
    pattern: /capacity limit|storage-full|quota ?exceeded|drive is full|insufficient (?:storage|space)/iu,
    key: 'storageFull',
  },
  { pattern: new RegExp(`${DRIVE_REAUTHORIZATION_MESSAGE}|zpan-authorization`, 'u'), key: 'authorization' },
  { pattern: /The drive refused the operation/u, key: 'driveRefused' },
  { pattern: /The drive did not respond/u, key: 'driveSilent' },
  { pattern: /node-outdated|download node is too old/u, key: 'nodeOutdated' },
  { pattern: /canceled upload session/u, key: 'uploadCanceled' },
  { pattern: /storage rejected part \d+ with HTTP (\d{3})/u, key: 'partRefused', value: 'status' },
  {
    pattern: /^upload: (?:submit manifest|open upload challenge): .*TLS handshake timeout/u,
    key: 'instanceUnreachable',
  },
  { pattern: /no-matching-files/u, key: 'noMatchingFiles' },
  { pattern: /http source returned (404|410)/u, key: 'sourceGone', value: 'status' },
  { pattern: /http source returned (\d{3})/u, key: 'sourceStatus', value: 'status' },
  { pattern: /is already held by another task on this node/u, key: 'torrentHeld' },
  { pattern: /file name too long/u, key: 'fileNameTooLong' },
  { pattern: /torrent stalled: no metadata/u, key: 'metadata-timeout' },
  { pattern: /torrent stalled: no new bytes/u, key: 'stalled' },
  { pattern: /^not_claimed$/u, key: 'not-claimed' },
  { pattern: /^Paused longer than the pause limit/u, key: 'pausedTooLong' },
]

interface Outcome {
  status: DownloadTaskStatus
  stage?: 'downloading' | 'uploading' | null
  checkedBytes?: number | null
  failureCode: DownloadFailureCode | null
  leftOutFiles: LeftOutFile[]
}

export function downloadStatusText(
  { status, stage, checkedBytes = null }: Pick<Outcome, 'status' | 'stage' | 'checkedBytes'>,
  t: Translate,
): string {
  if (status === 'completed') return t('downloadStatusCompleted')
  const moving = transferStage({ stage, checkedBytes })
  return t(`downloadStatus_${status === 'running' && moving !== 'downloading' ? moving : status}`)
}

// [spec: downloads/tasks/progress/failure-reason-shown]
export function failureReason(
  { failureCode, leftOutFiles }: Pick<Outcome, 'failureCode' | 'leftOutFiles'>,
  message: string | null,
  t: Translate,
): string | null {
  const fake = leftOutFiles.find((file) => file.reason === 'far-shorter-than-film')
  if (fake) return t('downloadProbablyFake', { file: fake.fileMinutes, film: fake.filmMinutes })
  if (message === CANCELED_BY_USER) return null
  for (const { pattern, key, value } of message ? CAUSES : []) {
    const match = pattern.exec(message ?? '')
    if (match) return t(`downloadFailure_${key}`, value ? { [value]: match[1] } : undefined)
  }
  if (failureCode) return t(`downloadFailure_${failureCode}`)
  return message && (/"detail":"([^"]+)"/u.exec(message)?.[1] ?? message)
}

export function downloadNote(
  task: Outcome & { queueReason?: HostedQueueReason },
  message: string | null,
  endedOn: string | null,
  t: Translate,
): string | null {
  if (task.status === 'queued' && task.queueReason) return t(`downloadQueueReason_${task.queueReason}`)
  const group = downloadTaskGroup(task.status)
  if (group === 'failed') return failureReason(task, message, t)
  return group === 'completed' ? endedOn : null
}

export function failureMessage(message: string | null): string | null {
  return message === CANCELED_BY_USER ? null : message
}
