import type { MusicCollectionSummary } from '@shared/types/shelf'
import type {
  ConnectorProviderSummary,
  ConnectorSummary,
  ConnectorSyncJobSummary,
  DoubanConnectorInput,
  ImportPolicy,
  MusicProfileConnectorInput,
  MusicProfileSummary,
} from '@shared/types/subscriptions'
import { apiEveryPage, apiPage, apiRequest, mergePatch } from './client'

export async function listConnectors() {
  return apiRequest<{ items: ConnectorSummary[] }>('/api/connectors', 'Failed to load connectors.')
}

export async function listConnectorProviders() {
  return apiRequest<{ items: ConnectorProviderSummary[] }>(
    '/api/connectors/providers',
    'Failed to load connector providers.',
  )
}

export async function saveDoubanConnector(input: DoubanConnectorInput) {
  return apiRequest<ConnectorSummary>('/api/connectors', 'Failed to save Douban connector.', {
    method: 'POST',
    body: JSON.stringify({ kind: 'douban', ...input }),
  })
}

export async function updateConnector(id: string, input: { enabled?: boolean; requestPolicy?: ImportPolicy }) {
  return apiRequest<ConnectorSummary>(`/api/connectors/${id}`, 'Failed to update connector.', {
    ...mergePatch(input),
  })
}

export async function deleteConnector(id: string) {
  return apiRequest<void>(`/api/connectors/${id}`, 'Failed to delete connector.', {
    method: 'DELETE',
  })
}

export async function syncConnector(id: string) {
  return apiRequest<ConnectorSyncJobSummary>('/api/connector-sync-jobs', 'Failed to sync connector.', {
    method: 'POST',
    body: JSON.stringify({ connectorId: id }),
    headers: { 'Idempotency-Key': crypto.randomUUID() },
  })
}

export async function findMusicProfiles(platform: string, q: string) {
  return apiRequest<{ items: MusicProfileSummary[] }>(
    `/api/music-profiles?${new URLSearchParams({ platform, q })}`,
    'Failed to find profiles.',
  )
}

export async function linkMusicProfile(input: MusicProfileConnectorInput) {
  return apiRequest<ConnectorSummary>('/api/connectors', 'Failed to link the profile.', {
    method: 'POST',
    body: JSON.stringify(input),
  })
}

export function listConnectorPlaylists(id: string): Promise<MusicCollectionSummary[]> {
  return apiEveryPage((page) =>
    apiPage<MusicCollectionSummary>(
      `/api/connectors/${id}/playlists`,
      page,
      'Failed to load connector playlists.',
      CONNECTOR_PLAYLISTS_PAGE_SIZE,
    ),
  )
}

const CONNECTOR_PLAYLISTS_PAGE_SIZE = 100

export async function saveConnectorPlaylistSelection(id: string, selectedPlaylistIds: string[]) {
  return apiRequest<{ selectedPlaylistIds: string[]; links: { syncJob: string } }>(
    `/api/connectors/${id}/playlist-selection`,
    'Failed to update playlist selection.',
    { method: 'PUT', body: JSON.stringify({ selectedPlaylistIds }) },
  )
}
