import type { ReleaseSearchAsked, ReleaseSearchEvent } from '@shared/fulfilment-rules'
import {
  type DownloadSearchTarget,
  type IndexerAddonManifest,
  type IndexerDetails,
  type IndexerHealth,
  type IndexerInput,
  type IndexerSummary,
  type IngestAttempt,
  type IngestDestinationSummary,
  RELEASE_SEARCH_STREAM_TYPE,
  type Torrent,
  type TorrentFull,
} from '@shared/types/acquisition'
import { ApiError, apiRequest, apiResponse, jsonBody, mergePatch, query } from './client'

/** [spec: requests/manual-search-same-plan] [spec: indexing/search/manual-streamed] */
export async function streamReleaseSearch(
  input: { mediaKey: string; target?: DownloadSearchTarget; season?: number; protocol?: 'cloudshare' },
  onProgress: (event: Extract<ReleaseSearchEvent, { type: 'progress' }>) => void,
  signal?: AbortSignal,
): Promise<{ search?: ReleaseSearchAsked }> {
  const fallback = 'Failed to search indexers.'
  const response = await apiResponse(
    `/api/torrents${query({
      mediaKey: input.mediaKey,
      target: input.target,
      season: input.season,
      protocol: input.protocol,
      view: 'full',
    })}`,
    fallback,
    { headers: { Accept: RELEASE_SEARCH_STREAM_TYPE }, ...(signal ? { signal } : {}) },
  )
  if (!response.body) throw new ApiError(fallback, 502)
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  for (;;) {
    const { done, value } = await reader.read()
    buffer += decoder.decode(value, { stream: !done })
    const lines = buffer.split('\n')
    buffer = lines.pop() ?? ''
    for (const line of lines) {
      if (!line.trim()) continue
      const event = JSON.parse(line) as ReleaseSearchEvent
      if (event.type === 'progress') onProgress(event)
      else if (event.type === 'done') return event.search ? { search: event.search } : {}
      else throw new ApiError(event.detail, event.status, { ...event, type: event.problemType })
    }
    if (done) throw new ApiError('The search ended before it finished.', 502)
  }
}

// [spec: requests/manual-ingest-methods]
export async function listIngestDestinations() {
  return (
    await apiRequest<{ items: IngestDestinationSummary[] }>('/api/ingest-destinations', 'Failed to load storages.')
  ).items
}

/** [spec: requests/manual-ingest-without-request] */
export function createIngestAttempt(input: {
  releaseId: string
  storageId: string
  mediaKey: string
}): Promise<IngestAttempt> {
  const init = jsonBody(input)
  init.headers = { 'Idempotency-Key': crypto.randomUUID() }
  return apiRequest('/api/ingest-attempts', 'Failed to bring in the release.', init)
}

export async function getTorrentResourceRef(self: string, context?: Pick<TorrentFull, 'mediaKey' | 'downloadTarget'>) {
  return apiRequest<Torrent & { resourceRef: string; resourceRefExpiresAt: string }>(
    `${self}${query({ mediaKey: context?.mediaKey, target: context?.downloadTarget ?? undefined })}`,
    'Failed to load torrent.',
  )
}

export async function listIndexers() {
  return apiRequest<{ items: IndexerSummary[] }>('/api/indexers', 'Failed to load indexers.')
}

/** [spec: indexing/anynab/added-by-url] */
export async function readIndexerAddon(url: string, indexerId?: string, signal?: AbortSignal) {
  return apiRequest<IndexerAddonManifest>(
    `/api/indexers/addon-manifest${query({ url, indexerId })}`,
    'Failed to read the addon.',
    signal ? { signal } : undefined,
  )
}

export async function createIndexer(input: IndexerInput) {
  return apiRequest<IndexerSummary>('/api/indexers', 'Failed to create indexer.', jsonBody(input))
}

export async function getIndexer(id: string) {
  return apiRequest<IndexerDetails>(`/api/indexers/${id}`, 'Failed to load indexer.')
}

export async function updateIndexer(id: string, input: Partial<IndexerInput>) {
  return apiRequest<IndexerSummary>(`/api/indexers/${id}`, 'Failed to update indexer.', {
    ...mergePatch(input),
  })
}

export async function deleteIndexer(id: string) {
  return apiRequest<void>(`/api/indexers/${id}`, 'Failed to delete indexer.', {
    method: 'DELETE',
  })
}

export async function checkIndexerHealth(id: string) {
  return apiRequest<IndexerHealth>(`/api/indexers/${id}/health`, 'Failed to check indexer health.', {
    method: 'GET',
    cache: 'no-store',
  })
}
