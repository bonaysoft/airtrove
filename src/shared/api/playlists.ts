import type { PlaylistRequests } from '@shared/types/requests'
import type { PlaylistDetails, PlaylistKind, PlaylistOrder, PlaylistSummary, PlaylistTitle } from '@shared/types/shelf'
import type { PlaylistPage } from '@shared/types/views'
import { apiPage, apiRequest, mergePatch, query } from './client'

export interface PlaylistListFilter {
  kind: PlaylistKind
  orderBy: PlaylistOrder
}

export function listPlaylists(page: number, filter: PlaylistListFilter) {
  return apiPage<PlaylistSummary>(
    `/api/playlists${query({ kind: filter.kind, orderBy: filter.orderBy })}`,
    page,
    'Failed to load the playlists.',
  )
}

export function getPlaylist(id: string): Promise<PlaylistPage> {
  return apiRequest(`/api/playlists/${encodeURIComponent(id)}`, 'Failed to load the playlist.')
}

export function createPlaylist(input: { name: string; titles?: PlaylistTitle[] }): Promise<PlaylistDetails> {
  return apiRequest('/api/playlists', 'Failed to create the playlist.', {
    method: 'POST',
    body: JSON.stringify({ name: input.name, titles: input.titles ?? [] }),
  })
}

export function deletePlaylist(id: string): Promise<void> {
  return apiRequest(`/api/playlists/${encodeURIComponent(id)}`, 'Failed to delete the playlist.', { method: 'DELETE' })
}

export function addPlaylistTitles(id: string, titles: PlaylistTitle[]): Promise<PlaylistDetails> {
  return apiRequest(`/api/playlists/${encodeURIComponent(id)}/entries`, 'Failed to add to the playlist.', {
    method: 'POST',
    body: JSON.stringify({ titles }),
  })
}

export function movePlaylistEntry(id: string, entryId: string, position: number): Promise<PlaylistDetails> {
  return apiRequest(
    `/api/playlists/${encodeURIComponent(id)}/entries/${encodeURIComponent(entryId)}`,
    'Failed to move the entry.',
    mergePatch({ position }),
  )
}

export function removePlaylistEntry(id: string, entryId: string): Promise<void> {
  return apiRequest(
    `/api/playlists/${encodeURIComponent(id)}/entries/${encodeURIComponent(entryId)}`,
    'Failed to remove the entry.',
    { method: 'DELETE' },
  )
}

export function requestPlaylist(id: string): Promise<PlaylistRequests> {
  return apiRequest(`/api/playlists/${encodeURIComponent(id)}/requests`, 'Failed to request the playlist.', {
    method: 'POST',
  })
}
