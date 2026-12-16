import type { MediaFilesRepo, SongsRepo } from '@server/modules/library'
import type { PlatformTrackIdMap } from '@server/modules/metadata'
import type { Events, Licensing, Platform } from '@server/modules/platform'
import type { Shelf } from '@server/modules/shelf'
import type { StorageDeps, StoredFileProxy } from '@server/modules/storage'
import type {
  Acquisition,
  DownloadReconciliationQueue,
  DownloadSourceContentGateway,
  MusicIndex,
  MusicPlatform,
  StreamBuffer,
} from '../ports'
import type { AcquisitionKind, AcquisitionKindDeps } from './kinds'

export type Deps = Acquisition &
  AcquisitionKindDeps &
  StorageDeps &
  Pick<Platform, 'leases' | 'siteSettings'> &
  Pick<Shelf, 'memberStateRepo' | 'playlistsRepo' | 'listedSongsRepo'> & {
    storedFileProxy: StoredFileProxy
    mediaFilesRepo: MediaFilesRepo
    songsRepo: SongsRepo
    mediaKinds: { acquisition: readonly AcquisitionKind[] }
    licensing: Licensing
    downloadReconciliationQueue?: DownloadReconciliationQueue
    streamBuffer: StreamBuffer
    downloadSourceContent: DownloadSourceContentGateway
    musicIndex: MusicIndex
    musicPlatforms: ReadonlyMap<string, MusicPlatform>
    platformTrackIds?: PlatformTrackIdMap
    events: Events
    defer?: (work: () => Promise<void>) => void
  }
