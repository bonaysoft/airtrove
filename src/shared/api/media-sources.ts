import type {
  AppRuntimeConfig,
  MediaSourceDetails,
  MediaSourceHealth,
  MediaSourceInput,
  MediaSourceSummary,
} from '@shared/types/metadata'
import { apiRequest, jsonBody, mergePatch } from './client'

export async function getAppRuntimeConfig() {
  return apiRequest<AppRuntimeConfig>('/api/config', 'Failed to load runtime configuration.', {
    cache: 'no-store',
  })
}

export async function listMediaSources() {
  return apiRequest<{ items: MediaSourceSummary[] }>('/api/media-sources', 'Failed to load media sources.')
}

export async function createMediaSource(input: MediaSourceInput) {
  return apiRequest<MediaSourceSummary>('/api/media-sources', 'Failed to create media source.', jsonBody(input))
}

export async function getMediaSource(id: string) {
  return apiRequest<MediaSourceDetails>(`/api/media-sources/${id}`, 'Failed to load media source.')
}

export async function updateMediaSource(id: string, input: MediaSourceInput) {
  return apiRequest<MediaSourceSummary>(`/api/media-sources/${id}`, 'Failed to update media source.', {
    ...mergePatch(input),
  })
}

export async function deleteMediaSource(id: string) {
  return apiRequest<void>(`/api/media-sources/${id}`, 'Failed to delete media source.', {
    method: 'DELETE',
  })
}

export async function checkMediaSourceHealth(id: string) {
  return apiRequest<MediaSourceHealth>(`/api/media-sources/${id}/health`, 'Failed to check media source health.', {
    method: 'GET',
    cache: 'no-store',
  })
}
