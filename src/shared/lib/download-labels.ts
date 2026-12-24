import type { DownloadFailureCode } from '@shared/downloads'
import type { DownloadTaskStatus } from '@shared/types/acquisition'
import { ApiError } from '@/shared/api'

type Translate = (key: string, options?: { count: number }) => string
type MessageTranslate = (key: string, options?: { name: string }) => string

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

export function downloadActionError(error: unknown, fallback: string, t: MessageTranslate): string {
  if (error instanceof ApiError && error.problemType === 'downloader-not-set-up') return t('downloaderMissingTitle')
  if (error instanceof ApiError && error.problemType === 'storage-full') {
    const problem = error.problem as
      | { storageName?: unknown; usedBytes?: unknown; totalBytes?: unknown; releaseBytes?: unknown }
      | undefined
    const storageName = typeof problem?.storageName === 'string' ? problem.storageName.trim() : ''
    if (storageName) {
      const { usedBytes, totalBytes, releaseBytes } = problem ?? {}
      if (
        typeof releaseBytes === 'number' &&
        typeof usedBytes === 'number' &&
        typeof totalBytes === 'number' &&
        usedBytes < totalBytes
      ) {
        return t('downloadStorageInsufficientSpace', { name: storageName })
      }
      return t('downloadStorageFull', { name: storageName })
    }
  }
  return error instanceof Error ? error.message : fallback
}
