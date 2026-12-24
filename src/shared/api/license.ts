import type { EditionSummary } from '@shared/editions'
import type { InstanceClaim, InstanceLicense, LicenseSync } from '@shared/types/platform'
import type { OnboardingStatus } from '@shared/types/views'
import { apiRequest } from './client'

export async function getLicense() {
  return apiRequest<InstanceLicense>('/api/license', 'Failed to load the license.')
}

export async function syncLicense() {
  const sync = await apiRequest<LicenseSync>('/api/license/syncs', 'Failed to sync the license.', { method: 'POST' })
  return sync.license
}

export async function getEdition() {
  return apiRequest<EditionSummary>('/api/edition', 'Failed to load the edition.')
}

export async function getOnboardingStatus() {
  return apiRequest<OnboardingStatus>('/api/onboarding', 'Failed to load onboarding status.')
}

export async function startLicenseClaim() {
  return apiRequest<InstanceClaim>('/api/license/claims', 'Failed to start connecting the account.', {
    method: 'POST',
  })
}

export function licenseCertificateImageUrl(sha256: string): string {
  return `/api/license/certificate-image?v=${encodeURIComponent(sha256)}`
}
