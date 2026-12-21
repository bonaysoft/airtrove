import type { DownloadFailureCode } from '@shared/downloads'
import type { DownloadTaskStatus } from '@shared/types/acquisition'

type Translate = (key: string, options?: { count: number }) => string

// [spec: downloads/tasks/progress/failure-reason-shown]
export function failureText(failureCode: DownloadFailureCode | null, message: string | null, t: Translate) {
  return failureCode ? t(`downloadFailure_${failureCode}`) : message
}

// [spec: downloads/tasks/progress/connections-and-seeders-shown]
export function peersLabel(
  task: {
    status: DownloadTaskStatus
    stage?: 'downloading' | 'uploading' | null
    connections: number | null
    seeders: number | null
  },
  t: Translate,
) {
  if (task.status !== 'running' || task.stage === 'uploading' || task.connections === null) return null
  return [
    t('nodeTaskConnectionsValue', { count: task.connections }),
    task.seeders === null ? null : t('nodeTaskSeedersValue', { count: task.seeders }),
  ]
    .filter(Boolean)
    .join(' · ')
}
