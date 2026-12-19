import type { ItemCardsRepo, LibraryKindDeps } from '@server/modules/library'
import type { FulfilmentTarget } from '@shared/fulfilment-rules'
import type { IndexerMediaKind, WantedEpisodes } from '@shared/types/acquisition'
import type { BookFormat } from '@shared/types/library'
import type { MediaSearchItem } from '@shared/types/metadata'
import type { StorageDirectories } from '@shared/types/storage'
import type { IndexerSearchInput } from '../../ports'
import type { ArchiveWork } from '../archive'

export type AcquisitionKindDeps = LibraryKindDeps & { itemCards: ItemCardsRepo }

export type TitleCardRead = (
  deps: AcquisitionKindDeps,
  title: { kind: 'movie' | 'tv'; tmdbId: number },
) => Promise<MediaSearchItem>

export interface SearchPlan {
  mediaKind: IndexerMediaKind
  target: FulfilmentTarget
  inputs: IndexerSearchInput[]
  unreleased: boolean
  display: { title: string; year: string | null; imageUrl: string | null }
  fileAs?: { mediaKey: string; songKey: string }
}

export interface SearchWanted {
  episode?: { number: number; episodeCount: number | null }
  bookFormat: BookFormat
}

export interface ArchiveSubjectInput {
  id: string
  resourceKey: string
  spec: { title?: string; category?: string; songKey?: string; episodes?: WantedEpisodes }
}

export interface AcquisitionKind {
  readonly id: 'video' | 'music' | 'book'
  archiveSubject(
    deps: AcquisitionKindDeps,
    subject: ArchiveSubjectInput,
    directories?: StorageDirectories | null,
  ): Promise<ArchiveWork | null>
  searchPlan(
    deps: AcquisitionKindDeps,
    work: { mediaKey: string; seasonNumber: number | null },
    wanted: SearchWanted,
  ): Promise<SearchPlan>
}
