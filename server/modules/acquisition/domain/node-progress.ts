import type { DownloadProgress, TaskProgress, TaskProgressFromOlderNode } from '@shared/node-channel'
import type { DownloadRecord } from './download'
import { progressState } from './node-task-events'

export interface NodeProgress {
  downloadId: string
  stage?: 'downloading' | 'uploading' | 'queued'
  downloadedBytes?: number
  storageUploadedBytes?: number
  checkedBytes?: number
  totalBytes?: number
  downloadBps?: number
  storageUploadBps?: number
  connections?: number
  seeders?: number | null
}

function length(value: string): number | undefined {
  const n = Number(value)
  return n > 0 ? n : undefined
}

// [spec: downloads/tasks/progress/progress-stored]
export function progressOfNotification(progress: DownloadProgress): NodeProgress {
  return {
    downloadId: progress.airtrove.downloadId,
    stage: progress.airtrove.stage,
    downloadedBytes: length(progress.completedLength),
    storageUploadedBytes: length(progress.airtrove.storageUploadedLength),
    ...(progress.airtrove.checkedLength === undefined ? {} : { checkedBytes: Number(progress.airtrove.checkedLength) }),
    totalBytes: length(progress.totalLength),
    downloadBps: Number(progress.downloadSpeed),
    storageUploadBps: Number(progress.airtrove.storageUploadSpeed),
    connections: Number(progress.connections),
    seeders: progress.numSeeders === undefined ? null : Number(progress.numSeeders),
  }
}

// workaround: https://github.com/bonaysoft/airtrove/issues/869
export function progressOfTaskProgress(frame: TaskProgress | TaskProgressFromOlderNode): NodeProgress {
  const { type: _type, ...progress } = frame
  return progress
}

function count(value: number | undefined, current: number): number
function count(value: number | undefined, current: number | null): number | null
function count(value: number | undefined, current: number | null): number | null {
  return typeof value === 'number' && value >= 0 ? Math.trunc(value) : current
}

// [spec: downloads/tasks/progress/progress-stored]
export function progressPatch(
  current: DownloadRecord,
  progress: NodeProgress,
  nodeId: string | null,
): Partial<DownloadRecord> {
  return {
    ...progressState(progress.stage, current),
    ...(current.downloaderNodeId === null && nodeId ? { downloaderNodeId: nodeId } : {}),
    ...(current.error !== null ? { error: null } : {}),
    downloadedBytes: count(progress.downloadedBytes, current.downloadedBytes),
    storageUploadedBytes: count(progress.storageUploadedBytes, current.storageUploadedBytes),
    checkedBytes: count(progress.checkedBytes, null),
    totalBytes: count(progress.totalBytes, current.totalBytes),
    downloadBps: count(progress.downloadBps, current.downloadBps),
    storageUploadBps: count(progress.storageUploadBps, current.storageUploadBps),
    connections: count(progress.connections, current.connections),
    seeders:
      progress.seeders === undefined
        ? current.seeders
        : progress.seeders === null
          ? null
          : count(progress.seeders, null),
  }
}
