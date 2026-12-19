import type { DownloadTaskStatus, ShareTransferFailure } from './acquisition'
import type { RequestKind } from './common'
import type { BookFormat } from './library'

export interface MusicTrackRequest {
  id: string
  stage: RequestStage
}
export const REQUEST_STATUSES = ['pending', 'approved', 'completed', 'rejected'] as const

export const REQUEST_LIST_GROUPS = ['active', 'attention'] as const
export type RequestListGroup = (typeof REQUEST_LIST_GROUPS)[number]

export const REQUEST_FULFILMENT_STATES = ['waiting', 'failed'] as const
export type RequestFulfilmentState = (typeof REQUEST_FULFILMENT_STATES)[number]

export const REQUEST_METADATA_PROBLEMS = ['request-source-off', 'request-item-unknown'] as const
export type RequestMetadataProblem = (typeof REQUEST_METADATA_PROBLEMS)[number]

export function isRequestMetadataProblem(code: string | null | undefined): code is RequestMetadataProblem {
  return REQUEST_METADATA_PROBLEMS.some((problem) => problem === code)
}

export const FULFILMENT_MESSAGES = [
  ...REQUEST_METADATA_PROBLEMS,
  'no-release',
  'share-incomplete',
  'not-released',
  'not-aired',
  'no-indexer',
  'indexers-unreachable',
  'no-downloader',
  'no-storage',
  'start-failed',
  'filing-failed',
] as const
export type FulfilmentMessage = (typeof FULFILMENT_MESSAGES)[number]

export const REJECTION_REASONS = [
  'no-magnet',
  'wrong-title',
  'wrong-version',
  'wrong-season',
  'excluded-word',
  'too-few-seeders',
  'too-large',
  'tier-not-wanted',
  'dubbed',
  'no-chinese-subtitles',
  'format-not-wanted',
  'single-song',
] as const
export type RejectionReason = (typeof REJECTION_REASONS)[number]

export const REQUEST_COUNT_KEYS = ['active', 'completed', 'rejected', 'pending', 'attention'] as const
export type RequestCountKey = (typeof REQUEST_COUNT_KEYS)[number]
export type RequestCounts = Record<RequestCountKey, number>

export const REQUEST_STAGES = [
  'pending',
  'searching',
  'waiting',
  'failed',
  'downloading',
  'completed',
  'rejected',
] as const
export type RequestStage = (typeof REQUEST_STAGES)[number]
export type RequestStatus = (typeof REQUEST_STATUSES)[number]

export interface RequestDownload {
  id: string
  status: DownloadTaskStatus
  downloadedBytes: number
  totalBytes: number | null
}

export interface RequestSummary {
  id: string
  mediaKey: string
  kind: RequestKind
  seasonNumber: number | null
  bookFormat: BookFormat | null
  title: string
  year: string | null
  imageUrl: string | null
  status: RequestStatus
  stage: RequestStage
  rejectionReason: string | null
  requester: { id: string; name: string }
  download: RequestDownload | null
  subscriptionId: string | null
  fulfilmentMessage: FulfilmentMessage | null
  fulfilmentDetail: { found: number; rejections: RejectionReason[] } | null
  nextSearchAt: string | null
  nextAirDate: string | null
  release?: { title: string; grade: string | null } | null
  createdAt: string
  updatedAt: string
}

export type WeeklyQuotas = Record<RequestKind, number | null>

export const NO_WEEKLY_QUOTAS: WeeklyQuotas = { movie: null, tv: null, music: null, book: null }

export interface PlaylistRequests {
  requested: number
  remaining: number
}

export interface RequestAlreadyOpenProblem {
  openRequestId: string | null
}

export interface RequestQuotaProblem {
  kind: RequestKind
  limit: number
  retryAt: string | null
}

export interface OwnRequestPolicy {
  autoApprove: boolean
  weeklyQuotas: Partial<Record<RequestKind, OwnWeeklyQuota>>
}

export interface OwnWeeklyQuota {
  limit: number
  remaining: number
  retryAt: string | null
}

/** [spec: requests/manual-ingest-attempts] */
export const REQUEST_ATTEMPT_KINDS = ['share', 'share-download', 'download'] as const
export type RequestAttemptKind = (typeof REQUEST_ATTEMPT_KINDS)[number]
export const REQUEST_ATTEMPT_STATUSES = ['active', 'completed', 'failed', 'canceled'] as const
export type RequestAttemptStatus = (typeof REQUEST_ATTEMPT_STATUSES)[number]

export interface RequestAttempt {
  id: string
  kind: RequestAttemptKind
  releaseTitle: string
  storageName: string | null
  status: RequestAttemptStatus
  reason: ShareTransferFailure | null
  detail: string | null
  createdAt: string
  updatedAt: string
}

export interface RequestAttemptFailedProblem {
  reason: ShareTransferFailure | null
}
