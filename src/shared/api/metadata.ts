import { backgroundTaskRunSchema } from '@shared/background-tasks'
import type {
  MetadataSample,
  MetadataSampleProvider,
  SubtitleCoverage,
  SubtitleMissingItem,
  SubtitlePreferences,
  SubtitlePreferencesPatch,
  SubtitleSource,
  SubtitleSourcePatch,
} from '@shared/types/library'
import type {
  MetadataAddon,
  MetadataAddonId,
  MetadataAddonPatch,
  MetadataPreferences,
  MetadataPreferencesPatch,
  SubtitleSourceId,
} from '@shared/types/metadata'
import { apiRequest, mergePatch } from './client'

export async function listMetadataAddons() {
  return apiRequest<{ items: MetadataAddon[] }>('/api/metadata/addons', 'Failed to load metadata providers.')
}

export async function updateMetadataAddon(id: MetadataAddonId, patch: MetadataAddonPatch) {
  return apiRequest<MetadataAddon>(`/api/metadata/addons/${id}`, 'Failed to update the metadata provider.', {
    ...mergePatch(patch),
  })
}

export async function readMetadataSample(provider: MetadataSampleProvider, language: string) {
  const query = new URLSearchParams({ language })
  return apiRequest<MetadataSample>(`/api/metadata/samples/${provider}?${query}`, 'Failed to read a sample.', {
    cache: 'no-store',
  })
}

export async function getMetadataPreferences() {
  return apiRequest<MetadataPreferences>('/api/metadata/preferences', 'Failed to load metadata preferences.')
}

export async function updateMetadataPreferences(patch: MetadataPreferencesPatch) {
  return apiRequest<MetadataPreferences>('/api/metadata/preferences', 'Failed to save metadata preferences.', {
    ...mergePatch(patch),
  })
}

export async function refreshMetadataNow() {
  return backgroundTaskRunSchema.parse(
    await apiRequest('/api/metadata/refreshes', 'Failed to start a metadata refresh.', { method: 'POST' }),
  )
}

export async function getSubtitlePreferences() {
  return apiRequest<SubtitlePreferences>('/api/metadata/subtitles/preferences', 'Failed to load subtitle settings.')
}

export async function updateSubtitlePreferences(patch: SubtitlePreferencesPatch) {
  return apiRequest<SubtitlePreferences>('/api/metadata/subtitles/preferences', 'Failed to save subtitle settings.', {
    ...mergePatch(patch),
  })
}

export async function listSubtitleSources() {
  return apiRequest<{ items: SubtitleSource[] }>(
    '/api/metadata/subtitles/sources',
    'Failed to load subtitle sources.',
    {
      cache: 'no-store',
    },
  )
}

export async function updateSubtitleSource(id: SubtitleSourceId, patch: SubtitleSourcePatch) {
  return apiRequest<SubtitleSource>(`/api/metadata/subtitles/sources/${id}`, 'Failed to update the subtitle source.', {
    ...mergePatch(patch),
  })
}

export async function getSubtitleCoverage() {
  return apiRequest<SubtitleCoverage>('/api/metadata/subtitles/coverage', 'Failed to load subtitle coverage.', {
    cache: 'no-store',
  })
}

export async function listMissingSubtitles(page: number, pageSize = 20) {
  const query = new URLSearchParams({ page: String(page), pageSize: String(pageSize) })
  return apiRequest<{
    items: SubtitleMissingItem[]
    pagination: { page: number; pageSize: number; totalItems: number; totalPages: number }
  }>(`/api/metadata/subtitles/missing?${query}`, 'Failed to load the titles missing subtitles.', { cache: 'no-store' })
}

export async function searchMissingSubtitlesAgain() {
  return backgroundTaskRunSchema.parse(
    await apiRequest('/api/metadata/subtitles/searches', 'Failed to start a subtitle search.', { method: 'POST' }),
  )
}
