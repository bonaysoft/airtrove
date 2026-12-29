import { type DownloadTaskGroup, downloadTaskGroup } from '@shared/download-task-groups'
import type { DownloadTaskStatus } from '@shared/types/acquisition'

const GROUP_ORDER: readonly DownloadTaskGroup[] = ['active', 'queued', 'failed', 'completed']

export function movingFirst<T extends { status: DownloadTaskStatus }>(tasks: readonly T[]): T[] {
  return GROUP_ORDER.flatMap((group) => tasks.filter((task) => downloadTaskGroup(task.status) === group))
}

export function transferPercent(movedBytes: number, totalBytes: number | null): number | null {
  return totalBytes ? Math.min(100, Math.floor((movedBytes / totalBytes) * 100)) : null
}

export function minutesLeft(movedBytes: number, totalBytes: number | null, bytesPerSecond: number): number | null {
  if (totalBytes === null || bytesPerSecond <= 0) return null
  return Math.max(1, Math.ceil(Math.max(0, totalBytes - movedBytes) / bytesPerSecond / 60))
}
