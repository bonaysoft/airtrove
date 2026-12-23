import type { CatalogItemType, LibraryCatalog } from '@server/modules/library'
import type { RejectionSummary } from '@shared/fulfilment-rules'
import type { RequestKind } from '@shared/types/common'
import type { BookFormat } from '@shared/types/library'
import type {
  FulfilmentMessage,
  RequestCounts,
  RequestDownload,
  RequestFulfilmentState,
  RequestListGroup,
  RequestMetadataProblem,
  RequestStatus,
} from '@shared/types/requests'

export interface RequestActor {
  userId: string
  isAdmin: boolean
}

export interface RequestDisplay {
  title: string
  year: string | null
  imageUrl: string | null
}

export interface RequestDownloadRecord extends RequestDownload {
  userId: string
  title: string | null
  indexerId: string | null
  completedAt: number | null
}

export type RequestDescribed = 'described' | 'already-open' | 'gone'

export interface RequestAsked {
  workKey: string
  mediaKey: string
  seasonNumber: number | null
  bookFormat: BookFormat | null
  markOnDescribe: boolean
}

export interface RequestRow {
  id: string
  requestedByUserId: string
  requesterName: string
  itemId: string | null
  asked: RequestAsked | null
  status: RequestStatus
  rejectionReason: string | null
  download: RequestDownloadRecord | null
  subscriptionId: string | null
  sourceTrackId?: string
  fulfilment: RequestFulfilmentState | null
  fulfilmentMessage: string | null
  fulfilmentDetail: RejectionSummary | null
  lastSearchedAt: number | null
  nextSearchAt: number | null
  nextAirDate: string | null
  createdAt: number
  updatedAt: number
}

export interface RequestRecord extends Omit<RequestRow, 'download'> {
  itemType: CatalogItemType
  kind: RequestKind
  mediaKey: string
  seasonNumber: number | null
  bookFormat: BookFormat | null
  display: RequestDisplay
  download: RequestDownloadRecord | null
  downloadId: string | null
  release: { title: string; indexerId: string | null; grade: string | null } | null
}

export type NewRequestRow = {
  id: string
  requestedByUserId: string
  createdAt: number
  status: 'pending' | 'approved'
  subscriptionId: string | null
  sourceTrackId?: string
} & ({ itemId: string; asked?: never } | { asked: RequestAsked; itemId?: never })

export interface RequestTransition {
  status: RequestStatus
  rejectionReason?: string | null
  fulfilmentMessage?: RequestMetadataProblem
  nextSearchAt?: null
  itemId?: string
}

export interface RequestFulfilmentPatch {
  fulfilment: RequestFulfilmentState | null
  fulfilmentMessage: string | null
  fulfilmentDetail?: RejectionSummary | null
  lastSearchedAt: number | null
  nextSearchAt: number | null
  nextAirDate?: string | null
}

export interface RequestListInput {
  includeMetadataRefusals?: boolean
  requestedByUserId?: string
  status?: RequestStatus
  group?: RequestListGroup
  page: number
  pageSize: number
}

export interface RequestRows {
  create(input: NewRequestRow): Promise<RequestRow | null>
  get(id: string): Promise<RequestRow | null>
  findOpen(itemId: string): Promise<RequestRow | null>
  findOpenAsked(workKey: string): Promise<RequestRow | null>
  describe(id: string, itemId: string, now: number, nextSearchAt: number | null): Promise<RequestDescribed>
  completedForItem(itemId: string): Promise<RequestRow[]>
  list(input: RequestListInput): Promise<{ items: RequestRow[]; total: number }>
  counts(input: { requestedByUserId?: string }): Promise<RequestCounts>
  transition(
    id: string,
    from: RequestStatus,
    patch: RequestTransition,
    now: number,
    options?: { onlyUndescribed: true },
  ): Promise<RequestRow | null>
  setFulfilment(id: string, patch: RequestFulfilmentPatch, now: number, expectedUpdatedAt?: number): Promise<void>
  resumeFulfilment(
    message: FulfilmentMessage,
    now: number,
    nextSearchAt: number,
  ): Promise<Array<{ requestId: string; directSong: boolean }>>
  withdrawForSubscription(subscriptionId: string, now: number): Promise<string[]>
  withdrawForMember(userId: string, now: number): Promise<string[]>
  moveItem(fromItemId: string, toItemId: string, now: number): Promise<string[]>
  adoptForSubscription(subscriptionId: string, requestIds: readonly string[], now: number): Promise<void>
  listOpenForSubscription(subscriptionId: string): Promise<RequestRow[]>
  moveForSubscription(
    fromSubscriptionId: string,
    toSubscriptionId: string,
    requestIds: readonly string[],
    now: number,
  ): Promise<void>
  listDue(now: number, limit: number): Promise<RequestRow[]>
  listForRequester(
    requestedByUserId: string,
    works: { itemIds: readonly string[]; mediaKeys: readonly string[] },
    options?: { includeWithdrawn?: boolean },
  ): Promise<RequestRow[]>
  listForItems(
    viewerUserId: string,
    works: { itemIds: readonly string[]; mediaKeys: readonly string[] },
  ): Promise<RequestRow[]>
  listOpen(): Promise<RequestRow[]>
  listByDownloads(downloadIds: readonly string[]): Promise<RequestRow[]>
  listWithdrawnStillFetched(limit: number): Promise<string[]>
  listMadeSince(
    requestedByUserId: string,
    since: number,
  ): Promise<Array<{ itemId: string | null; workKey: string | null; createdAt: number }>>
  countMadeSinceByUser(since: number): Promise<Map<string, number>>
  keptItems(itemIds: readonly string[]): Promise<Set<string>>
  withdraw(id: string, requestedByUserId: string, now: number, statuses?: readonly RequestStatus[]): Promise<boolean>
}

export type RequestItems = Pick<LibraryCatalog, 'views' | 'itemIdsOf'>

export interface RequestsRepo {
  create(input: NewRequestRow): Promise<RequestRecord | null>
  get(id: string): Promise<RequestRecord | null>
  findOpen(itemId: string): Promise<RequestRecord | null>
  findOpenAsked(workKey: string): Promise<RequestRecord | null>
  describe(id: string, itemId: string, now: number, nextSearchAt: number | null): Promise<RequestDescribed>
  completedForItem(itemId: string): Promise<RequestRecord[]>
  list(input: RequestListInput): Promise<{ items: RequestRecord[]; total: number }>
  counts(input: { requestedByUserId?: string }): Promise<RequestCounts>
  transition(
    id: string,
    from: RequestStatus,
    patch: RequestTransition,
    now: number,
    options?: { onlyUndescribed: true },
  ): Promise<RequestRecord | null>
  setFulfilment(id: string, patch: RequestFulfilmentPatch, now: number, expectedUpdatedAt?: number): Promise<void>
  resumeFulfilment(
    message: FulfilmentMessage,
    now: number,
    nextSearchAt: number,
  ): Promise<Array<{ requestId: string; directSong: boolean }>>
  withdrawForSubscription(subscriptionId: string, now: number): Promise<string[]>
  withdrawForMember(userId: string, now: number): Promise<string[]>
  moveItem(fromItemId: string, toItemId: string, now: number): Promise<string[]>
  adoptForSubscription(subscriptionId: string, requestIds: readonly string[], now: number): Promise<void>
  listOpenForSubscription(subscriptionId: string): Promise<RequestRecord[]>
  moveForSubscription(
    fromSubscriptionId: string,
    toSubscriptionId: string,
    requestIds: readonly string[],
    now: number,
  ): Promise<void>
  listDue(now: number, limit: number): Promise<RequestRecord[]>
  listForRequester(
    requestedByUserId: string,
    mediaKeys: readonly string[],
    options?: { includeWithdrawn?: boolean },
  ): Promise<RequestRecord[]>
  listForItems(viewerUserId: string, mediaKeys: readonly string[]): Promise<RequestRecord[]>
  listOpenOfTypes(types: readonly CatalogItemType[]): Promise<RequestRecord[]>
  listByDownloads(downloadIds: readonly string[]): Promise<RequestRecord[]>
  listWithdrawnStillFetched(limit: number): Promise<string[]>
  listMadeSince(requestedByUserId: string, since: number): Promise<Array<{ kind: RequestKind; createdAt: number }>>
  countMadeSinceByUser(since: number): Promise<Map<string, number>>
  keptItems(itemIds: readonly string[]): Promise<Set<string>>
  withdraw(id: string, requestedByUserId: string, now: number, statuses?: readonly RequestStatus[]): Promise<boolean>
}

export interface Requests {
  requestsRepo: RequestsRepo
}
