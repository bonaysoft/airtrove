import type {
  MusicSourceHealthCheck,
  MusicSourcePlatformSummary,
  MusicSourceProxy,
  MusicSourceSummary,
} from '@shared/types/acquisition'
import type { MusicSourceSignIn } from '@shared/types/subscriptions'
import { apiRequest, mergePatch } from './client'

export async function listMusicSources() {
  return apiRequest<{ items: MusicSourceSummary[] }>('/api/music-sources', 'Failed to load music sources.')
}

export async function listMusicSourcePlatforms() {
  return apiRequest<{ items: MusicSourcePlatformSummary[] }>(
    '/api/music-source-platforms',
    'Failed to load music services.',
  )
}

export async function updateMusicSource(id: string, input: { enabled?: boolean; priority?: number }) {
  return apiRequest<MusicSourceSummary>(`/api/music-sources/${id}`, 'Failed to update the music source.', {
    ...mergePatch(input),
  })
}

export async function deleteMusicSource(id: string) {
  return apiRequest<void>(`/api/music-sources/${id}`, 'Failed to remove the music source.', { method: 'DELETE' })
}

export async function getMusicSourceProxy(id: string) {
  return apiRequest<MusicSourceProxy>(`/api/music-sources/${id}/proxy`, 'Failed to load the proxy.', {
    cache: 'no-store',
  })
}

export async function replaceMusicSourceProxy(id: string, url: string) {
  return apiRequest<MusicSourceProxy>(`/api/music-sources/${id}/proxy`, 'Failed to save the proxy.', {
    method: 'PUT',
    body: JSON.stringify({ url }),
  })
}

export async function deleteMusicSourceProxy(id: string) {
  return apiRequest<void>(`/api/music-sources/${id}/proxy`, 'Failed to remove the proxy.', { method: 'DELETE' })
}

export async function checkMusicSourceHealth(id: string) {
  return apiRequest<MusicSourceHealthCheck>(`/api/music-sources/${id}/health`, 'Failed to check the music source.', {
    cache: 'no-store',
  })
}

type SignInResource = MusicSourceSignIn['attempt'] & {
  source: MusicSourceSignIn['source']
  links: Record<string, string>
}

function signInResult(resource: SignInResource): MusicSourceSignIn {
  const { source, links: _links, ...attempt } = resource
  return { attempt, source }
}

export async function startMusicSourceSignIn(platform: string, method: string, input: Record<string, string> = {}) {
  const response = await apiRequest<SignInResource>('/api/music-source-sign-ins', 'Failed to start the sign-in.', {
    method: 'POST',
    body: JSON.stringify({ platform, method, input }),
  })
  return signInResult(response)
}

export async function getMusicSourceSignIn(id: string) {
  return signInResult(
    await apiRequest<SignInResource>(`/api/music-source-sign-ins/${id}`, 'Failed to load the sign-in.'),
  )
}

export async function submitMusicSourceChallengeResponse(id: string, input: Record<string, string>) {
  await apiRequest(`/api/music-source-sign-ins/${id}/challenge-response`, 'Failed to continue the sign-in.', {
    method: 'PUT',
    body: JSON.stringify({ input }),
  })
  return getMusicSourceSignIn(id)
}
