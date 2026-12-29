import { type DownloadTaskGroup, downloadTaskGroup } from '@shared/download-task-groups'
import type { DownloadTaskStatus } from '@shared/types/acquisition'

// [spec: downloads/list/moving-first]
export function movingFirst<T extends { status: DownloadTaskStatus }>(tasks: readonly T[]): T[] {
  const inGroup = (group: DownloadTaskGroup) => (task: T) => downloadTaskGroup(task.status) === group
  const active = tasks.filter(inGroup('active'))
  const queued = tasks.filter(inGroup('queued'))
  return [...active, ...queued, ...tasks.filter((task) => !active.includes(task) && !queued.includes(task))]
}

export function transferPercent(movedBytes: number, totalBytes: number | null): number | null {
  return totalBytes ? Math.min(100, Math.floor((movedBytes / totalBytes) * 100)) : null
}

export function minutesLeft(movedBytes: number, totalBytes: number | null, bytesPerSecond: number): number | null {
  if (totalBytes === null || bytesPerSecond <= 0) return null
  return Math.max(1, Math.ceil(Math.max(0, totalBytes - movedBytes) / bytesPerSecond / 60))
}
