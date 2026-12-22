import type { ArchivedFile } from '@server/kernel/domain/media-file'
import { ResourceUnavailableError, StaleWriteError } from '@server/kernel/errors'
import { hashSecret } from '@server/modules/identity'
import type { StorageConfig } from '@server/modules/storage'
import type { FilePlacement } from '../domain/checked-pieces'
import type { DownloadRecord, DownloadUploadRecord } from '../ports'
import type { Deps } from './deps'
import { downloadArchivedOf, downloadCompletedOf } from './download-events'
import { releaseDownloadStream } from './download-streams'

export const ENDED_STATUSES: ReadonlyArray<DownloadRecord['status']> = ['completed', 'canceled', 'failed']

const COMPLETE_ATTEMPTS = 5

export function archivedObjectKey(config: StorageConfig, { path }: Pick<FilePlacement, 'path'>): string {
  const prefix = config.prefix?.replace(/^\/+|\/+$/gu, '')
  return [prefix, path].filter(Boolean).join('/')
}

export async function archivedFileKey({ sourcePath }: Pick<FilePlacement, 'sourcePath'>): Promise<string> {
  return `manifest:${await hashSecret(sourcePath)}`
}

export const LOOKED_UP_REQUEST = 'looked-up'

const LEASE_POLL_MS = 1_000

export async function claimArchive(
  deps: Deps,
  downloadId: string,
  { leaseMs, waitMs = 0 }: { leaseMs: number; waitMs?: number },
): Promise<(() => Promise<void>) | null> {
  const key = `archive:${downloadId}`
  const owner = crypto.randomUUID()
  const deadline = Date.now() + waitMs
  while (true) {
    const now = Date.now()
    if (await deps.leases.acquire(key, owner, now, now + leaseMs)) {
      return () => deps.leases.release(key, owner, Date.now())
    }
    if (now + LEASE_POLL_MS > deadline) return null
    await new Promise((resolve) => setTimeout(resolve, LEASE_POLL_MS))
  }
}

export async function completeDownloadIfArchived(
  deps: Deps,
  userId: string,
  downloadId: string,
  bucket: string,
  now: number,
): Promise<boolean> {
  const uploads = await requireDownloadUploadsRepo(deps).listByDownload(downloadId)
  const live = uploads.filter((upload) => upload.status !== 'canceled')
  const archived = live
    .filter((upload) => upload.status === 'completed')
    .sort((a, b) => a.objectKey.localeCompare(b.objectKey, 'en', { numeric: true }) || a.id.localeCompare(b.id))
  const expected = Math.max(1, ...live.map((upload) => upload.fileCount))
  const [primary] = archived
  if (!primary || archived.length < expected) return false

  const archivedBytes = archived.reduce((sum, upload) => sum + upload.totalBytes, 0)
  for (let attempt = 0; attempt < COMPLETE_ATTEMPTS; attempt++) {
    const download = await deps.downloadsRepo.get(userId, downloadId)
    if (!download || ENDED_STATUSES.includes(download.status)) return false
    const completed = await deps.downloadsRepo.update(userId, download.id, download.updatedAt, {
      status: 'completed',
      stage: null,
      downloadedBytes: Math.max(download.downloadedBytes, archivedBytes),
      storageUploadedBytes: archivedBytes,
      totalBytes: archivedBytes,
      downloadBps: 0,
      storageUploadBps: 0,
      resultObjectId: primary.objectKey,
      resultName: primary.fileName,
      resultTargetFolder: bucket,
      completedAt: new Date(now).toISOString(),
    })
    if (!completed) continue
    await releaseDownloadStream(deps, completed)
    await deps.events.publish(downloadCompletedOf(completed))
    return true
  }
  throw new StaleWriteError()
}

export function requireDownloadUploadsRepo(deps: Deps) {
  if (!deps.downloadUploadsRepo) throw new ResourceUnavailableError('Download uploads repository is not configured.')
  return deps.downloadUploadsRepo
}

export async function publishArchivedFile(deps: Deps, download: DownloadRecord, upload: DownloadUploadRecord) {
  await deps.events.publish(downloadArchivedOf(archivedFile(download, upload)))
}

function archivedFile(download: DownloadRecord, upload: DownloadUploadRecord): ArchivedFile {
  return {
    downloadId: download.id,
    mediaKey: download.resourceKey,
    releaseTitle: download.spec.title ?? null,
    infoHash: download.infoHash,
    storageId: upload.storageId,
    objectKey: upload.objectKey,
    fileName: upload.fileName,
    contentType: upload.contentType,
    sizeBytes: upload.totalBytes,
    fileIdx: upload.fileIdx,
    category: download.spec.category ?? null,
  }
}
