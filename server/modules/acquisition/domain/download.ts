import { generateUuidV7 } from '@server/kernel/domain/uuidv7'
import type { DownloadFailureCode, DownloadStatus } from '@shared/downloads'
import type { CreateDownloadInput, DownloadWorkLabel, LeftOutFile, WantedEpisodes } from '@shared/types/acquisition'
import type { HostedQueueReason } from '@shared/types/platform'

export interface DownloadSpec {
  sourceType: CreateDownloadInput['sourceType']
  uri: string
  title?: string
  category?: string
  targetSubdirectory?: string
  tags?: string[]
  targetFolder?: string
  stream?: { fileIdx: number }
  songKey?: string
  work?: DownloadWorkLabel
  /** [spec: requests/season-share-episodes] */
  episodes?: WantedEpisodes
  sizeBytes?: number
  acceptsShortFilm?: boolean
}

export interface DownloadRecord {
  id: string
  userId: string
  idempotencyKey: string
  requestHash: string
  resourceRef: string
  resourceKey: string
  downloaderId: string
  storageId: string | null
  infoHash: string | null
  spec: DownloadSpec
  status: DownloadStatus
  stage: 'downloading' | 'uploading' | null
  downloadedBytes: number
  storageUploadedBytes: number
  checkedBytes: number | null
  totalBytes: number | null
  downloadBps: number
  storageUploadBps: number
  connections: number | null
  seeders: number | null
  resultObjectId: string | null
  resultName: string | null
  resultTargetFolder: string | null
  error: string | null
  failureCode: DownloadFailureCode | null
  leftOutFiles: LeftOutFile[]
  suspensionCreatedAt: string | null
  cancellationCreatedAt: string | null
  downloaderNodeId: string | null
  queueReason: HostedQueueReason | null
  isAutoRouted: boolean
  requestId: string | null
  forUserId: string | null
  indexerId: string | null
  createdAt: string
  updatedAt: string
  completedAt: string | null
}

export type NewDownloadInput = Pick<
  DownloadRecord,
  | 'userId'
  | 'idempotencyKey'
  | 'requestHash'
  | 'resourceRef'
  | 'resourceKey'
  | 'downloaderId'
  | 'storageId'
  | 'infoHash'
  | 'spec'
  | 'isAutoRouted'
> &
  Partial<Pick<DownloadRecord, 'requestId' | 'forUserId' | 'indexerId'>> & { id?: string }

export function newDownloadRecord(input: NewDownloadInput, now = new Date()): DownloadRecord {
  const at = now.toISOString()
  return {
    ...input,
    id: input.id ?? generateUuidV7(now.getTime()),
    requestId: input.requestId ?? null,
    forUserId: input.forUserId ?? null,
    indexerId: input.indexerId ?? null,
    status: 'submitting',
    stage: null,
    downloadedBytes: 0,
    storageUploadedBytes: 0,
    checkedBytes: null,
    totalBytes: null,
    downloadBps: 0,
    storageUploadBps: 0,
    connections: null,
    seeders: null,
    resultObjectId: null,
    resultName: null,
    resultTargetFolder: null,
    error: null,
    failureCode: null,
    leftOutFiles: [],
    suspensionCreatedAt: null,
    cancellationCreatedAt: null,
    downloaderNodeId: null,
    queueReason: null,
    createdAt: at,
    updatedAt: at,
    completedAt: null,
  }
}
