import type { LocalDownload, MusicSourceHealthCheck, MusicSourceSummary } from '@shared/types/acquisition'
import { apiRequest, jsonBody, mergePatch, query } from './client'

export async function listMusicSources() {
  return apiRequest<{ items: MusicSourceSummary[] }>('/api/music-sources', 'Failed to load music sources.')
}

export async function updateMusicSource(id: string, input: { enabled?: boolean; priority?: number }) {
  return apiRequest<MusicSourceSummary>(`/api/music-sources/${id}`, 'Failed to update the music source.', {
    ...mergePatch(input),
  })
}

export async function deleteMusicSource(id: string) {
  return apiRequest<void>(`/api/music-sources/${id}`, 'Failed to remove the music source.', { method: 'DELETE' })
}

export async function checkMusicSourceHealth(id: string) {
  return apiRequest<MusicSourceHealthCheck>(`/api/music-sources/${id}/health`, 'Failed to check the music source.', {
    cache: 'no-store',
  })
}

export interface MusicIndex {
  url: string | null
  status: 'connected' | 'error' | 'unconfigured'
  sources: Array<{ id: string; name: string; connected: boolean }>
}

export interface MusicIndexTrack {
  source: string
  id: string
  title: string
  artists: string[]
  album: string | null
  durationMs: number | null
}

export function getMusicIndex() {
  return apiRequest<MusicIndex>('/api/music-index', 'Could not check the music index.', { cache: 'no-store' })
}

export function connectMusicSource(platform: string) {
  return apiRequest<MusicSourceSummary>(
    '/api/music-index/connections',
    'Could not add the music source.',
    jsonBody({ platform }),
  )
}

export function searchMusicIndex(q: string) {
  return apiRequest<{ items: MusicIndexTrack[] }>(`/api/music-index-tracks${query({ q })}`, 'Music search failed.', {
    cache: 'no-store',
  })
}

export function requestIndexTrack(q: string, { source, id }: MusicIndexTrack) {
  return apiRequest('/api/music-index-requests', 'Could not request the song.', jsonBody({ q, source, id }))
}

export function downloadIndexTrack(q: string, { source, id }: MusicIndexTrack) {
  return apiRequest<LocalDownload>(
    '/api/music-index-downloads',
    'Could not download the song.',
    jsonBody({ q, source, id }),
  )
}
