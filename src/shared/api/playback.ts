import type { EmbeddedTrack, ExternalSubtitle, PlayerPreferences } from '@shared/types/library'
import type { ContinueWatching, PlaybackReport, PlaybackState, SeriesPlayback } from '@shared/types/shelf'
import { apiRequest, query } from './client'

export type PlaybackTitle =
  | { kind: 'movie'; tmdbId: number }
  | { kind: 'episode'; tmdbId: number; seasonNumber: number; episodeNumber: number }

function playbackPath(title: PlaybackTitle): string {
  if (title.kind === 'movie') return `/api/movie-playback-states/${encodeURIComponent(title.tmdbId)}`
  return `/api/series-playback-states/${encodeURIComponent(title.tmdbId)}/seasons/${encodeURIComponent(
    title.seasonNumber,
  )}/episodes/${encodeURIComponent(title.episodeNumber)}`
}

export function getPlayback(title: PlaybackTitle): Promise<PlaybackState> {
  return apiRequest<PlaybackState>(playbackPath(title), 'Failed to load where you were.')
}

export function getSeriesPlayback(tmdbId: number): Promise<SeriesPlayback> {
  return apiRequest<SeriesPlayback>(
    `/api/series-playback-states/${encodeURIComponent(tmdbId)}`,
    'Failed to load what you watched.',
  )
}

export function reportPlayback(
  title: PlaybackTitle,
  report: PlaybackReport,
  init?: Pick<RequestInit, 'keepalive'>,
): Promise<{ tracked: boolean; played: boolean }> {
  return apiRequest(playbackPath(title), 'Failed to save where you are.', {
    method: 'PUT',
    body: JSON.stringify(report),
    ...init,
  })
}

export function getContinueWatching(limit: number, language: string): Promise<ContinueWatching> {
  return apiRequest<ContinueWatching>(
    `/api/continue-watching${query({ limit, language })}`,
    'Failed to load where you left off.',
  )
}

export async function listFileSubtitles(fileId: string): Promise<ExternalSubtitle[]> {
  const response = await apiRequest<{ items: ExternalSubtitle[] }>(
    `/api/media-files/${encodeURIComponent(fileId)}/subtitles`,
    'Failed to load subtitles.',
  )
  return response.items
}

export async function listEmbeddedTracks(fileId: string): Promise<EmbeddedTrack[]> {
  const response = await apiRequest<{ items: EmbeddedTrack[] }>(
    `/api/media-files/${encodeURIComponent(fileId)}/embedded-tracks`,
    'Failed to load the tracks inside the file.',
  )
  return response.items
}

export function getPlayerPreferences(): Promise<PlayerPreferences> {
  return apiRequest<PlayerPreferences>('/api/account/player-preferences', 'Failed to load your player.')
}

export function setPlayerPreferences(preferences: PlayerPreferences): Promise<PlayerPreferences> {
  return apiRequest<PlayerPreferences>('/api/account/player-preferences', 'Failed to save your player.', {
    method: 'PUT',
    body: JSON.stringify(preferences),
  })
}
