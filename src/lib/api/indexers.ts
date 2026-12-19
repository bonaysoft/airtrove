import type { IngestMethod } from '@shared/ingest-plan'
import type {
  DownloadSearchTarget,
  IndexerDetails,
  IndexerHealth,
  IndexerInput,
  IndexerSummary,
  IngestAttempt,
  IngestDestinationSummary,
  ReleaseFull,
  Torrent,
  TorrentFull,
} from '@shared/types/acquisition'
import { apiRequest, jsonBody, mergePatch, query } from './client'

export async function searchIndexerOnce(
  input: {
    mediaKey?: string
    query: string
    searchType?: 'search' | 'audiosearch' | 'booksearch'
    categories?: number[]
    target?: DownloadSearchTarget
    protocol?: 'cloudshare'
  },
  signal?: AbortSignal,
) {
  const response = await apiRequest<{ items: ReleaseFull[] }>(
    `/api/torrents${query({
      mediaKey: input.mediaKey,
      q: input.query,
      target: input.target,
      protocol: input.protocol,
      view: 'full',
      page: 1,
      pageSize: 50,
    })}`,
    'Failed to search indexers.',
    signal ? { signal } : undefined,
  )
  return { results: response.items }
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
  method: IngestMethod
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
