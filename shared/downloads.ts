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

export const DOWNLOAD_RESOURCE_KINDS = ['release'] as const
export type DownloadResourceKind = (typeof DOWNLOAD_RESOURCE_KINDS)[number]

export const DOWNLOAD_STAGES = ['downloading', 'uploading'] as const
export type DownloadStage = (typeof DOWNLOAD_STAGES)[number]
