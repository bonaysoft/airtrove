import type { ArchivedFile } from '@server/kernel/domain/media-file'
import { MetadataBusyError, ResourceConflictError, ResourceNotFoundError } from '@server/kernel/errors'
import { noteMetadataBusy } from '@server/modules/metadata'
import { defineEvent } from '@server/modules/platform'
import {
  type ArchivedFileStream,
  type HlsLink,
  openArchivedFile,
  openArchivedFilePart,
  openStoredFile,
  requireStorageGateway,
  resolveStorageConfig,
  type StoredFileAccess,
} from '@server/modules/storage'
import type { PlaybackRoute } from '@shared/types/storage'
import type { LibraryFileRecord } from '../ports'
import type { LibraryDeps } from './deps'
import { fileStoredObject } from './files'
import { kindOfDownload } from './kinds'

export async function fileArchivedFile(
  deps: LibraryDeps,
  credentialsSecret: string,
  file: ArchivedFile,
): Promise<LibraryFileRecord | null> {
  if (!kindOfDownload(deps.mediaKinds.library, file)) return null
  const { config } = await resolveStorageConfig(deps, credentialsSecret, file.storageId)
  const key = await requireStorageGateway(deps, config.kind).locateUpload(config, file.objectKey)
  if (!key) return null
  return fileStoredObject(
    deps,
    { from: 'download', file },
    { storageId: file.storageId, key, path: file.objectKey, name: file.fileName, sizeBytes: file.sizeBytes },
  )
}

export const fileFiled = defineEvent<{ fileId: string; downloadId: string }>('file.filed')

export async function fileDownloadedFile(
  deps: LibraryDeps,
  credentialsSecret: string,
  file: ArchivedFile,
): Promise<void> {
  try {
    const filed = await fileArchivedFile(deps, credentialsSecret, file)
    if (filed) await deps.events.publish(fileFiled({ fileId: filed.id, downloadId: file.downloadId }))
  } catch (error) {
    if (error instanceof MetadataBusyError) await noteMetadataBusy(deps, error, Date.now())
    console.warn(
      JSON.stringify({
        event: 'library_file.deferred',
        downloadId: file.downloadId,
        errorClass: error instanceof Error ? error.name : 'UnknownError',
      }),
    )
    throw error
  }
}

export async function removeLibraryFile(deps: LibraryDeps, fileId: string): Promise<void> {
  const removed = await deps.libraryCatalog.removeFile(fileId)
  if (!removed) throw new ResourceNotFoundError('Media file not found.')
  await deps.events.publish(fileRemoved({ fileId: removed.id, itemId: removed.itemId }))
}

export const fileRemoved = defineEvent<{ fileId: string; itemId: string }>('file.removed')

export async function openIndexedFile(
  deps: LibraryDeps,
  credentialsSecret: string,
  input: { fileId: string; range?: string; method: 'GET' | 'HEAD'; hls?: HlsLink; path?: readonly number[] },
): Promise<ArchivedFileStream> {
  const file = await deps.mediaFilesRepo.get(input.fileId)
  if (!file) throw new ResourceNotFoundError('File not found.')
  const opening = { ...input, storageId: file.storageId, objectKey: file.objectKey }
  return input.path && input.hls
    ? openArchivedFilePart(deps, credentialsSecret, { ...opening, path: input.path, hls: input.hls })
    : openArchivedFile(deps, credentialsSecret, opening)
}

const PLAYBACK_SAMPLE_RANGE = `bytes=0-${32 * 1024 * 1024 - 1}`

// [spec: cloud-drives/playback-line-sample]
export async function openPlaybackSample(
  deps: LibraryDeps,
  credentialsSecret: string,
  input: { storageId: string; route: PlaybackRoute },
): Promise<ArchivedFileStream> {
  const file = await deps.mediaFilesRepo.largestIn(input.storageId)
  if (!file) throw new ResourceNotFoundError('The library holds no file on this storage to test with.')
  const sample = await openArchivedFile(deps, credentialsSecret, {
    ...input,
    objectKey: file.objectKey,
    method: 'GET',
    range: PLAYBACK_SAMPLE_RANGE,
    hls: () => '',
  })
  if (sample.kind === 'playlist')
    throw new ResourceConflictError('This drive plays the file in many small parts, whose speed cannot be tested.')
  return sample
}

export async function storedFilePlayback(
  deps: LibraryDeps,
  credentialsSecret: string,
  storageId: string,
  key: string,
): Promise<StoredFileAccess> {
  const opened = await openStoredFile(deps, credentialsSecret, { storageId, objectKey: key, located: true })
  if (opened.kind === 'unsupported')
    throw new ResourceConflictError(`A ${opened.storage} storage cannot be played from.`)
  if (opened.kind === 'missing') throw new ResourceNotFoundError('The stored file is missing.')
  return opened
}
