import type { DownloadStage, DownloadStatus } from '@shared/downloads'
import type { TaskProgress } from '@shared/node-channel'

const NOT_CLAIMED = 'not_claimed'

export type NodeFailureOutcome = 'waiting' | 'failed'

export function nodeFailureOutcome(reason: string | undefined): NodeFailureOutcome {
  return reason === NOT_CLAIMED ? 'waiting' : 'failed'
}

const KEPT_STATUSES: readonly DownloadStatus[] = ['pausing', 'paused']

export function progressState(
  reported: TaskProgress['stage'],
  current: { status: DownloadStatus; stage: DownloadStage | null },
): { status: DownloadStatus; stage: DownloadStage | null } {
  if (reported === 'queued') {
    return { status: KEPT_STATUSES.includes(current.status) ? current.status : 'queued', stage: null }
  }
  return {
    status: KEPT_STATUSES.includes(current.status) ? current.status : 'running',
    stage: reported ?? current.stage ?? 'downloading',
  }
}
