import type { StremioAddonInstall } from '@shared/types/views'
import { apiRequest } from './client'

export async function getStremioAddon() {
  return apiRequest<StremioAddonInstall>('/api/stremio-addon', 'Failed to load the Stremio link.')
}

export async function resetStremioAddonToken() {
  return apiRequest<StremioAddonInstall>('/api/stremio-addon/tokens', 'Failed to reset the Stremio link.', {
    method: 'POST',
  })
}
