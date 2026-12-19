import type { Env } from '@server/env'
import type {
  AcquisitionKindDeps,
  DownloadRecord,
  FulfilmentSearchOutcome,
  SearchPlan,
  WantedSong,
} from '@server/modules/acquisition'
import type { CatalogKey, MediaFilesRepo } from '@server/modules/library'
import type { FulfilmentRules, FulfilmentTarget, RejectionSummary, ReleasePick } from '@shared/fulfilment-rules'
import type { IndexerSearchItem, WantedEpisodes } from '@shared/types/acquisition'
import type { RequestKind as RequestQuotaKind } from '@shared/types/common'
import type { BookFormat } from '@shared/types/library'
import type { FulfilmentMessage } from '@shared/types/requests'
import type { RequestFulfilmentPatch, RequestRecord } from '../../ports'

export type RequestKindDeps = AcquisitionKindDeps & { mediaFilesRepo: MediaFilesRepo }

export interface RequestTarget {
  mediaKey: string
  seasonNumber?: number
  bookFormat?: BookFormat
  albumKey?: string
  sourceTrackId?: string
}

export type FulfilmentOutcome =
  | { kind: 'started'; downloadIds: string[]; transferIds?: string[] }
  | { kind: 'waiting'; message: FulfilmentMessage }
  | { kind: 'failed'; message: FulfilmentMessage }
  | { kind: 'skipped' }

export interface Found {
  plan: SearchPlan
  outcome: FulfilmentSearchOutcome<ReleasePick & { resolvedMagnet?: string; transfer?: boolean }>
  /** [spec: requests/share-outranks-torrent] */
  transferable: Array<ReleasePick & { transfer: true }>
  /** [spec: requests/cross-disk-instant] */
  crossDisk: Array<ReleasePick & { transfer: true }>
  /** [spec: requests/share-falls-back] */
  normal?: () => Promise<Found>
}

export type { WantedSong }

/** [spec: requests/season-share-episodes] */
export interface SeasonShares {
  transferable: ReleasePick[]
  crossDisk: ReleasePick[]
  readable: IndexerSearchItem[]
  origins: Map<IndexerSearchItem, string>
}

export interface SearchOptions {
  shares?: IndexerSearchItem[]
  origins?: Map<IndexerSearchItem, string>
  /** [spec: requests/season-pack-waits] */
  packs?: boolean
}

export interface RequestView {
  deps: RequestKindDeps
  request: RequestRecord
  rules: FulfilmentRules
  now: number
  interval: number
  downloads(): Promise<DownloadRecord[]>
  note(patch: RequestFulfilmentPatch): Promise<void>
  completeIfHeld(): Promise<boolean>
}

export interface FulfilmentRun extends RequestView {
  env: Env
  search(plan: SearchPlan, rules?: FulfilmentRules, options?: SearchOptions): Promise<Found>
  find(plans: readonly SearchPlan[]): Promise<Found>
  start(found: Found, attempt: string, episodes?: WantedEpisodes): Promise<DownloadRecord>
  /** [spec: requests/season-share-episodes] */
  seasonShares(plan: SearchPlan, wanted: WantedEpisodes): Promise<SeasonShares | null>
  transferEpisodes(
    pick: ReleasePick,
    route: 'same-disk' | 'cross-disk',
    shares: SeasonShares,
    episodes: WantedEpisodes,
  ): Promise<{ transferId: string; episodeNumbers: number[] } | null>
  transfer(found: Found): Promise<{ transferId: string }>
  instantTransfer(found: Found): Promise<{ transferId: string } | null>
  take(found: Found): Promise<FulfilmentOutcome>
  settle(
    outcome: { kind: 'waiting' | 'failed'; message: FulfilmentMessage },
    nextSearchAt: number | null,
    detail?: RejectionSummary | null,
  ): Promise<FulfilmentOutcome>
}

export interface RequestKind {
  readonly id: 'video' | 'music' | 'book'
  readonly requestKinds: readonly RequestQuotaKind[]
  readonly preview: { requestKind: RequestQuotaKind; mediaKey: string | null }
  requestedItem(target: RequestTarget): CatalogKey | null
  describeRequested(deps: RequestKindDeps, target: RequestTarget): Promise<string>
  alsoCompletedBy(request: RequestRecord): CatalogKey[]
  requestPlans(deps: RequestKindDeps, request: RequestRecord): Promise<SearchPlan[]>
  fulfil(run: FulfilmentRun): Promise<FulfilmentOutcome>
  followUp(run: FulfilmentRun): Promise<FulfilmentOutcome>
  followUpAt(view: RequestView): Promise<number | null>
  downloadCategory(request: RequestRecord, releaseTitle: string, target: FulfilmentTarget | null): string | null
}
