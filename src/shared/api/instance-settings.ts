import type { InstanceSettings, InstanceSettingsPatch, InstanceVersion } from '@shared/types/platform'
import { apiRequest, mergePatch } from './client'

export async function getInstanceSettings() {
  return apiRequest<InstanceSettings>('/api/instance-settings', 'Failed to load the instance settings.')
}

export async function getInstanceVersion() {
  return apiRequest<InstanceVersion>('/api/version', 'Failed to load the instance version.')
}

export async function updateInstanceSettings(patch: InstanceSettingsPatch) {
  return apiRequest<InstanceSettings>(
    '/api/instance-settings',
    'Failed to save the instance settings.',
    mergePatch(patch),
  )
}
