import type { LibraryKind, LibraryVideoItems, MediaFilesRepo, SongsRepo } from '@server/modules/library'
import type { Events, Licensing, Platform } from '@server/modules/platform'
import type { Shelf } from '@server/modules/shelf'
import type { StorageDeps, StoredFileProxy } from '@server/modules/storage'
import type { Acquisition, DownloadReconciliationQueue, DownloadSourceContentGateway, StreamBuffer } from '../ports'
import type { AcquisitionKind, AcquisitionKindDeps } from './kinds'

export type Deps = Acquisition &
  AcquisitionKindDeps &
  StorageDeps &
  Pick<Platform, 'leases' | 'siteSettings'> &
  Pick<Shelf, 'memberStateRepo' | 'playlistsRepo' | 'listedSongsRepo'> & {
    storedFileProxy: StoredFileProxy
    mediaFilesRepo: MediaFilesRepo
    songsRepo: SongsRepo
    libraryVideoItems?: LibraryVideoItems
    mediaKinds: { library: readonly LibraryKind[]; acquisition: readonly AcquisitionKind[] }
    licensing: Licensing
    downloadReconciliationQueue?: DownloadReconciliationQueue
    streamBuffer?: StreamBuffer
    downloadSourceContent: DownloadSourceContentGateway
    events: Events
    defer?: (work: () => Promise<void>) => void
  }
