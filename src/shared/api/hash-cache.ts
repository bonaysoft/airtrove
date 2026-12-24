import type { HashCacheSettings } from '@shared/types/platform'
import { apiRequest, mergePatch } from './client'

export async function getHashCacheSettings() {
  return apiRequest<HashCacheSettings>('/api/hash-cache-settings', 'Failed to load the hash cache settings.')
}

export async function updateHashCacheSettings(patch: Pick<HashCacheSettings, 'isReporting'>) {
  return apiRequest<HashCacheSettings>(
    '/api/hash-cache-settings',
    'Failed to save the hash cache settings.',
    mergePatch(patch),
  )
}
