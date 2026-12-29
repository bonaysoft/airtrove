import type { DownloadFile, DownloadPage, DownloadWorkLabel, LocalDownload } from '@shared/types/acquisition'
import { apiRequest, jsonBody, query } from './client'

export interface DownloadOverview {
  counts: { all: number; running: number; paused: number; completed: number; failed: number; canceled: number }
  downloadBps: number
  storageUploadBps: number
}

export function getDownloadOverview(): Promise<DownloadOverview> {
  return apiRequest<DownloadOverview>('/api/download-overview', 'Failed to load the download overview.')
}

export async function listDownloadTasks(input: {
  status?: string
  page: number
  pageSize: number
  include?: 'work'
  language?: string
}): Promise<DownloadPage> {
  const result = await apiRequest<{
    items: Array<
      Omit<
        DownloadPage['items'][number],
        | 'downloadedBytes'
        | 'storageUploadedBytes'
        | 'checkedBytes'
        | 'totalBytes'
        | 'downloadBps'
        | 'storageUploadBps'
        | 'connections'
        | 'seeders'
        | 'errorMessage'
      > & {
        progress: Pick<
          DownloadPage['items'][number],
          | 'downloadedBytes'
          | 'storageUploadedBytes'
          | 'checkedBytes'
          | 'totalBytes'
          | 'downloadBps'
          | 'storageUploadBps'
          | 'connections'
          | 'seeders'
        >
        result: { objectId: string | null } | null
        error: string | null
      }
    >
    pagination: { page: number; pageSize: number; totalItems: number }
  }>(`/api/downloads${query(input)}`, 'Failed to load downloads.')
  return {
    items: result.items.map((item) => {
      const { progress, result, error, ...download } = item
      return {
        ...download,
        ...progress,
        errorMessage: error,
        outputObjectId: result?.objectId ?? null,
      }
    }),
    page: result.pagination.page,
    pageSize: result.pagination.pageSize,
    total: result.pagination.totalItems,
  }
}

export function createDownload(input: {
  resourceRef: string
  downloaderId?: undefined
  storageId?: undefined
}): Promise<LocalDownload>
export function createDownload(input: {
  resourceRef: string
  downloaderId?: string
  storageId?: string
  requestId?: string
  work?: DownloadWorkLabel
}): Promise<unknown>
export function createDownload(input: {
  resourceRef: string
  downloaderId?: string
  storageId?: string
  requestId?: string
  work?: DownloadWorkLabel
}): Promise<unknown> {
  const init = jsonBody(input)
  if (input.downloaderId !== undefined || input.storageId !== undefined) {
    init.headers = { 'Idempotency-Key': crypto.randomUUID() }
  }
  return apiRequest('/api/downloads', 'Failed to submit download.', init)
}

export function deleteDownloadTask(id: string): Promise<void> {
  return apiRequest(`/api/downloads/${encodeURIComponent(id)}`, 'Failed to remove the download.', { method: 'DELETE' })
}

export function pauseDownloadTask(id: string): Promise<unknown> {
  return apiRequest(`/api/downloads/${encodeURIComponent(id)}/suspension`, 'Failed to pause the download.', {
    method: 'PUT',
  })
}

export function resumeDownloadTask(id: string): Promise<unknown> {
  return apiRequest(`/api/downloads/${encodeURIComponent(id)}/suspension`, 'Failed to resume the download.', {
    method: 'DELETE',
  })
}

export function retryDownloadTask(id: string, input: { acceptsShortFilm?: boolean } = {}): Promise<unknown> {
  return apiRequest(
    `/api/downloads/${encodeURIComponent(id)}/retries`,
    'Failed to retry the download.',
    jsonBody(input),
  )
}

export async function listDownloadFiles(id: string): Promise<DownloadFile[]> {
  const result = await apiRequest<{ items: DownloadFile[] }>(
    `/api/downloads/${encodeURIComponent(id)}/files`,
    'Failed to load the download files.',
  )
  return result.items
}
