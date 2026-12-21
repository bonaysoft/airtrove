import type { FailureCode } from './node-channel.gen'

export const DOWNLOAD_STATUSES = [
  'queued',
  'submitting',
  'submissionUnknown',
  'submitted',
  'running',
  'pausing',
  'paused',
  'resuming',
  'completed',
  'failed',
  'canceled',
] as const
export type DownloadStatus = (typeof DOWNLOAD_STATUSES)[number]

export const FINISHED_DOWNLOAD_STATUSES = [
  'completed',
  'failed',
  'canceled',
] as const satisfies readonly DownloadStatus[]

export function isDownloadFinished(status: DownloadStatus): boolean {
  return (FINISHED_DOWNLOAD_STATUSES as readonly DownloadStatus[]).includes(status)
}

export const DOWNLOAD_STAGES = ['downloading', 'uploading'] as const
export type DownloadStage = (typeof DOWNLOAD_STAGES)[number]

const FAILURE_CODES: Record<FailureCode, true> = {
  'metadata-timeout': true,
  stalled: true,
  'source-unreachable': true,
  'storage-rejected': true,
  'disk-full': true,
  'not-claimed': true,
  internal: true,
}

export type DownloadFailureCode = FailureCode
export const DOWNLOAD_FAILURE_CODES = Object.keys(FAILURE_CODES) as [DownloadFailureCode, ...DownloadFailureCode[]]
