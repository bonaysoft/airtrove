import {
  announcing,
  type LiveEventsGateway,
  membersListening,
  publishLive,
  resetLiveListeners,
} from '@server/modules/platform'
import type { LiveDownloadProgress } from '@shared/types/platform'
import type { DownloadersRepo, DownloadRecord, DownloadsRepo } from '../ports'

export const PROGRESS_EVENT_INTERVAL_MS = 5_000

const PROGRESS_FIELDS = [
  'stage',
  'downloadedBytes',
  'storageUploadedBytes',
  'checkedBytes',
  'totalBytes',
  'downloadBps',
  'storageUploadBps',
  'connections',
  'seeders',
] as const satisfies ReadonlyArray<keyof LiveDownloadProgress>
const PROGRESS_PATCH_FIELDS: ReadonlySet<string> = new Set<string>([...PROGRESS_FIELDS, 'status'])

const progressSentAt = new Map<string, number>()

export function resetLiveEventThrottle() {
  progressSentAt.clear()
  resetLiveListeners()
}

export function withLiveDownloads(repo: DownloadsRepo, live: LiveEventsGateway | undefined): DownloadsRepo {
  if (!live) return repo
  const seen = new Map<string, Pick<DownloadRecord, 'status'>>()
  const remember = (record: DownloadRecord | null) => {
    if (record) seen.set(record.id, { status: record.status })
    return record
  }
  const changed = (id: string) => publishLive(live, { type: 'download.changed', id }, 'members', Date.now())

  const reads = {
    get: async (userId: string, id: string) => remember(await repo.get(userId, id)),
    findById: async (id: string) => remember(await repo.findById(id)),
    getAssigned: async (downloaderId: string, id: string) => remember(await repo.getAssigned(downloaderId, id)),
  }
  const announced = announcing(
    repo,
    ['create', 'update', 'delete', 'failUnfinished'] as const,
    async (method, args, result) => {
      if (method === 'create') {
        if (result) await changed((args[0] as DownloadRecord).id)
        return
      }
      if (method === 'delete') {
        if (result) await changed(args[1] as string)
        return
      }
      if (method === 'failUnfinished') {
        for (const record of result as DownloadRecord[]) await changed(record.id)
        return
      }
      const updated = result as DownloadRecord | null
      if (!updated) return
      const before = seen.get(updated.id)
      remember(updated)
      const patch = args[3] as Partial<DownloadRecord>
      const progressOnly =
        before?.status === updated.status && Object.keys(patch).every((key) => PROGRESS_PATCH_FIELDS.has(key))
      if (!progressOnly) {
        progressSentAt.delete(updated.id)
        await changed(updated.id)
        return
      }
      const now = Date.now()
      if (!membersListening(now)) return
      if (now - (progressSentAt.get(updated.id) ?? 0) < PROGRESS_EVENT_INTERVAL_MS) return
      progressSentAt.set(updated.id, now)
      await publishLive(
        live,
        {
          type: 'download.progress',
          id: updated.id,
          stage: updated.stage,
          downloadedBytes: updated.downloadedBytes,
          storageUploadedBytes: updated.storageUploadedBytes,
          checkedBytes: updated.checkedBytes,
          totalBytes: updated.totalBytes,
          downloadBps: updated.downloadBps,
          storageUploadBps: updated.storageUploadBps,
          connections: updated.connections,
          seeders: updated.seeders,
        },
        'members',
        now,
      )
    },
  )
  return { ...announced, ...reads }
}

export function withLiveDownloaders(repo: DownloadersRepo, live: LiveEventsGateway | undefined): DownloadersRepo {
  if (!live) return repo
  return announcing(
    repo,
    [
      'create',
      'update',
      'delete',
      'setHealth',
      'recordNodePresence',
      'bindNode',
      'provisionHosted',
      'revokeHosted',
    ] as const,
    async (method, args, result) => {
      if (!result && method !== 'recordNodePresence') return
      const id =
        result && typeof result === 'object' && 'id' in result
          ? (result as { id: string }).id
          : method === 'bindNode'
            ? (args[0] as { downloaderId: string }).downloaderId
            : (args[0] as string)
      await publishLive(live, { type: 'downloader.changed', id }, 'admins', Date.now())
    },
  )
}
