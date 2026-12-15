import type { Notifications } from '@server/modules/notifications'
import type { Events, Platform } from '@server/modules/platform'
import type { StorageDeps } from '@server/modules/storage'
import type {
  LibraryFileRecord,
  LibraryVideoItems,
  StoredObject,
  TrackLyricsRepo,
  UnidentifiedFilesRepo,
} from '../ports'
import { type FileSource, type LibraryKind, type LibraryKindDeps, locateFile } from './kinds'

export type FilingDeps = LibraryKindDeps & { mediaKinds: { library: readonly LibraryKind[] } }

export type StorageScanDeps = FilingDeps &
  StorageDeps &
  Pick<Platform, 'jobsRepo' | 'jobQueue' | 'secretSealer'> &
  Notifications & {
    events: Events
    libraryVideoItems: LibraryVideoItems
    unidentifiedFilesRepo: UnidentifiedFilesRepo
    trackLyricsRepo: TrackLyricsRepo
  }

export async function fileStoredObject(
  deps: FilingDeps,
  source: FileSource,
  object: StoredObject,
): Promise<LibraryFileRecord | null> {
  const placement = await locateFile(deps.mediaKinds.library, deps, source)
  return placement ? deps.libraryCatalog.file(placement, object) : null
}
