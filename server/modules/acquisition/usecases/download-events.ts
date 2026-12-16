import type { ArchivedFile } from '@server/kernel/domain/media-file'
import { defineEvent } from '@server/modules/platform'
import { parseMediaKey } from '@shared/media-key'
import { SOURCE_SONG_FILING_JOB_PREFIX } from '../domain/download'
import type { DownloadRecord } from '../ports'

export type ArchivedDownloadFile = {
  downloadId: string
  mediaKey: string
  releaseTitle: string | null
  infoHash: string | null
  storageId: string
  objectKey: string
  fileName: string
  contentType: string | null
  sizeBytes: number
  fileIdx: number | null
  category: string | null
}

export const downloadArchived = defineEvent<ArchivedDownloadFile>('download.archived')

export const downloadCompleted = defineEvent<{
  downloadId: string
  requestId: string | null
  releaseTitle: string | null
}>('download.completed')

export const downloadFailed = defineEvent<{
  downloadId: string
  requestId: string | null
  title: string
  error: string | null
}>('download.failed')

export function downloadArchivedOf(file: ArchivedFile): ReturnType<typeof downloadArchived> {
  return downloadArchived({ ...file, category: file.category ?? null })
}

export function downloadCompletedOf(download: Pick<DownloadRecord, 'id' | 'requestId' | 'spec'>) {
  return downloadCompleted({
    downloadId: download.id,
    requestId: download.requestId,
    releaseTitle: download.spec.title ?? null,
  })
}

export function downloadFailedOf(download: Pick<DownloadRecord, 'id' | 'requestId' | 'error' | 'spec' | 'resultName'>) {
  return downloadFailed({
    downloadId: download.id,
    requestId: download.requestId,
    title: download.spec.title ?? download.resultName ?? download.id,
    error: download.error,
  })
}

export function sourceSongFilingKey(mediaKey: string, downloadId: string): string | undefined {
  return parseMediaKey(mediaKey)?.resourceType === 'track' ? `${SOURCE_SONG_FILING_JOB_PREFIX}${downloadId}` : undefined
}
