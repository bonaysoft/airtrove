import { ResourceNotFoundError, ResourceUnavailableError } from '@server/kernel/errors'
import { openStoredFile, readEmbeddedTracks } from '@server/modules/storage'
import type { EmbeddedTrack } from '@shared/types/library'
import type { LibraryDeps } from './deps'

export async function listEmbeddedTracks(
  deps: LibraryDeps,
  credentialsSecret: string,
  fileId: string,
): Promise<EmbeddedTrack[]> {
  const file = await deps.mediaFilesRepo.get(fileId)
  if (!file) throw new ResourceNotFoundError('File not found.')
  const kept = await deps.embeddedTracksRepo.get(file.id)
  if (kept) return kept
  const opened = await openStoredFile(deps, credentialsSecret, {
    storageId: file.storageId,
    objectKey: file.key,
    located: true,
  })
  if (opened.kind === 'missing') throw new ResourceNotFoundError('The stored file is missing.')
  if (opened.kind === 'unsupported' || opened.kind === 'hls') return []
  let tracks: EmbeddedTrack[] | null
  try {
    tracks = await readEmbeddedTracks(opened, { name: file.fileName, sizeBytes: file.sizeBytes })
  } catch {
    throw new ResourceUnavailableError('Could not read the tracks inside the file from storage.')
  }
  if (tracks === null) return []
  await deps.embeddedTracksRepo.keep({ id: file.id, updatedAt: file.updatedAt }, tracks)
  return tracks
}
