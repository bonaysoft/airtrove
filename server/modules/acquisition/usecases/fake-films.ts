import { readVideoLengthMs, type StorageConfig, type StorageGateway, storedFileAccess } from '@server/modules/storage'
import type { LeftOutFile, ProbableFake } from '@shared/types/acquisition'
import type { StorageDirectories } from '@shared/types/storage'
import { type ArchivePlacement, type ArchiveWork, planArchive } from './archive'

export function fakeAmong(leftOut: LeftOutFile[]): ProbableFake | null {
  for (const { reason, fileMinutes, filmMinutes } of leftOut) {
    if (reason === 'far-shorter-than-film' && fileMinutes !== undefined && filmMinutes !== undefined)
      return { fileMinutes, filmMinutes }
  }
  return null
}

export function describeFake({ fileMinutes, filmMinutes }: ProbableFake): string {
  return `The video runs ${fileMinutes} minutes, but the film runs ${filmMinutes}, so it is probably a fake`
}

export interface SavedFilm {
  gateway: StorageGateway
  config: StorageConfig
  work: ArchiveWork
  placements: ArchivePlacement[]
  directories?: StorageDirectories | null
  keyOf(placement: ArchivePlacement): string
}

// [spec: downloads/tasks/archive/fake-film-saved-by-drive]
export async function refusedOnceSaved(film: SavedFilm): Promise<LeftOutFile[] | null> {
  const { work, placements, directories } = film
  if (!work.isLengthChecked) return null
  const files = await Promise.all(
    placements.map(async (placement) => {
      const { sourcePath, sizeBytes, fileIdx } = placement
      const durationMs = await savedLengthMs(film, placement)
      return { path: sourcePath, sizeBytes, fileIdx, ...(durationMs ? { durationMs } : {}) }
    }),
  )
  const { leftOut } = planArchive(files, work, directories)
  return fakeAmong(leftOut) ? leftOut : null
}

async function savedLengthMs(
  { gateway, config, keyOf }: SavedFilm,
  placement: ArchivePlacement,
): Promise<number | null> {
  const { fileName: name, sizeBytes } = placement
  try {
    const access = await storedFileAccess(gateway, config, keyOf(placement))
    return access && (await readVideoLengthMs(access, { name, sizeBytes }))
  } catch (error) {
    const errorClass = error instanceof Error ? error.name : 'UnknownError'
    console.warn(JSON.stringify({ event: 'archive.saved-length.unread', storageKind: config.kind, errorClass }))
    return null
  }
}
