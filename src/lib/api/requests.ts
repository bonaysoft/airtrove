import type { IngestAttempt } from '@shared/types/acquisition'
import type { BookFormat } from '@shared/types/library'
import type {
  OwnRequestPolicy,
  RequestCounts,
  RequestListGroup,
  RequestStatus,
  RequestSummary,
} from '@shared/types/requests'
import { apiRequest, jsonBody, query } from './client'

export interface RequestPage {
  items: RequestSummary[]
  total: number
  counts: RequestCounts
}

export async function listRequests(input: {
  status?: RequestStatus
  group?: RequestListGroup
  requestedByUserId?: string
  page: number
  pageSize: number
}): Promise<RequestPage> {
  const result = await apiRequest<{
    items: Array<Omit<RequestSummary, 'download'> & { download?: RequestSummary['download'] }>
    pagination: { totalItems: number }
    counts: RequestCounts
  }>(`/api/requests${query({ ...input, include: 'download' })}`, 'Failed to load requests.')
  return {
    items: result.items.map((item) => ({ ...item, download: item.download ?? null })),
    total: result.pagination.totalItems,
    counts: result.counts,
  }
}

export function createRequest(
  input: {
    mediaKey: string
    seasonNumber?: number
    bookFormat?: BookFormat
  },
  language: string,
) {
  const init = jsonBody(input)
  init.headers = { 'Accept-Language': language }
  return apiRequest<RequestSummary>('/api/requests', 'Failed to submit the request.', init)
}

export function getOwnRequestPolicy(): Promise<OwnRequestPolicy> {
  return apiRequest<OwnRequestPolicy>('/api/request-policy', 'Failed to load your request policy.')
}

export function withdrawRequest(id: string): Promise<void> {
  return apiRequest(`/api/requests/${encodeURIComponent(id)}`, 'Failed to withdraw the request.', {
    method: 'DELETE',
  })
}

export function removeRequest(id: string): Promise<void> {
  return apiRequest(`/api/requests/${encodeURIComponent(id)}`, 'Failed to remove the request.', {
    method: 'DELETE',
  })
}

export function approveRequest(id: string) {
  return apiRequest<RequestSummary>(
    `/api/requests/${encodeURIComponent(id)}/approval`,
    'Failed to approve the request.',
    { method: 'PUT' },
  )
}

export function rejectRequest(id: string, reason: string) {
  return apiRequest<RequestSummary>(
    `/api/requests/${encodeURIComponent(id)}/rejection`,
    'Failed to reject the request.',
    { method: 'PUT', body: JSON.stringify(reason ? { reason } : {}) },
  )
}

export function cancelRequest(id: string): Promise<void> {
  return apiRequest(`/api/requests/${encodeURIComponent(id)}/cancellation`, 'Failed to cancel the request.', {
    method: 'PUT',
  })
}

export function searchRequestNow(id: string): Promise<void> {
  return apiRequest(`/api/requests/${encodeURIComponent(id)}/fulfilment`, 'Failed to search for the request.', {
    method: 'DELETE',
  })
}

// [spec: requests/manual-ingest-chosen-only]
export function createRequestAttempt(
  requestId: string,
  input: { releaseId: string; storageId: string },
): Promise<IngestAttempt> {
  const init = jsonBody(input)
  init.headers = { 'Idempotency-Key': crypto.randomUUID() }
  return apiRequest(`/api/requests/${encodeURIComponent(requestId)}/attempts`, 'Failed to bring in the release.', init)
}

// [spec: requests/manual-ingest-attempts]
export async function listRequestAttempts(requestId: string): Promise<IngestAttempt[]> {
  return (
    await apiRequest<{ items: IngestAttempt[] }>(
      `/api/requests/${encodeURIComponent(requestId)}/attempts`,
      'Failed to load the attempts.',
    )
  ).items
}
