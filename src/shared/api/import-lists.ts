import type {
  ImportListFrequency,
  ImportListInput,
  ImportListSummary,
  ImportListSyncSummary,
  ImportPolicy,
  TraktDeviceLogin,
} from '@shared/types/subscriptions'
import { apiPage, apiRequest, mergePatch } from './client'

export function listImportLists(page: number) {
  return apiPage<ImportListSummary>('/api/import-lists', page, 'Failed to load lists.')
}

export async function addImportList(input: ImportListInput) {
  return apiRequest<ImportListSummary>('/api/import-lists', 'Failed to add the list.', {
    method: 'POST',
    body: JSON.stringify(input),
  })
}

export async function updateImportList(id: string, input: { frequency?: ImportListFrequency; policy?: ImportPolicy }) {
  return apiRequest<ImportListSummary>(`/api/import-lists/${id}`, 'Failed to update the list.', mergePatch(input))
}

export async function deleteImportList(id: string) {
  return apiRequest<void>(`/api/import-lists/${id}`, 'Failed to remove the list.', { method: 'DELETE' })
}

export async function syncImportList(id: string) {
  return apiRequest<ImportListSyncSummary>(`/api/import-lists/${id}/syncs`, 'Failed to sync the list.', {
    method: 'POST',
  })
}

export function getImportListSync(id: string, syncId: string) {
  return apiRequest<ImportListSyncSummary>(`/api/import-lists/${id}/syncs/${syncId}`, 'Failed to check list sync.')
}

export async function startTraktLogin() {
  return apiRequest<TraktDeviceLogin>('/api/trakt-logins', 'Failed to start the Trakt sign-in.', { method: 'POST' })
}

export async function getTraktLogin(id: string) {
  return apiRequest<TraktDeviceLogin>(`/api/trakt-logins/${id}`, 'Failed to check the Trakt sign-in.')
}
