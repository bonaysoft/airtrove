import type { AppPassword, CreatedAppPassword } from '@shared/types/identity'
import { apiPage, apiRequest, jsonBody } from './client'

export function listAppPasswords(page: number) {
  return apiPage<AppPassword>('/api/app-passwords', page, 'Failed to load app passwords.')
}

export function createAppPassword(name: string): Promise<CreatedAppPassword> {
  return apiRequest<CreatedAppPassword>('/api/app-passwords', 'Failed to create the app password.', jsonBody({ name }))
}

export function deleteAppPassword(id: string): Promise<void> {
  return apiRequest(`/api/app-passwords/${encodeURIComponent(id)}`, 'Failed to revoke the app password.', {
    method: 'DELETE',
  })
}
