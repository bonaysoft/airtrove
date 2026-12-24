import type { InterfaceLanguagePreference } from '@shared/types/identity'
import type { MemberMetadataPreferences } from '@shared/types/library'
import { apiRequest } from './client'

export function setInterfaceLanguage(preference: InterfaceLanguagePreference): Promise<InterfaceLanguagePreference> {
  return apiRequest<InterfaceLanguagePreference>('/api/account/interface-language', 'Failed to save your language.', {
    method: 'PUT',
    body: JSON.stringify(preference),
  })
}

export function getMemberMetadataPreferences(): Promise<MemberMetadataPreferences> {
  return apiRequest<MemberMetadataPreferences>(
    '/api/account/metadata-preferences',
    'Failed to load your display language.',
  )
}

export function setMemberMetadataPreferences(
  preferences: MemberMetadataPreferences,
): Promise<MemberMetadataPreferences> {
  return apiRequest<MemberMetadataPreferences>(
    '/api/account/metadata-preferences',
    'Failed to save your display language.',
    {
      method: 'PUT',
      body: JSON.stringify(preferences),
    },
  )
}
