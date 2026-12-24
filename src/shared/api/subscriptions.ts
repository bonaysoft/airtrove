import type {
  FilmMatchCorrection,
  FilmMatchSource,
  Subscription,
  SubscriptionInput,
  SubscriptionSubject,
} from '@shared/types/subscriptions'
import { ApiError, apiPage, apiRequest, mergePatch } from './client'

const path = (subjectKey: string) => `/api/subscriptions/${encodeURIComponent(subjectKey)}`

export function listSubscriptions(subject: SubscriptionSubject, page: number) {
  return apiPage<Subscription>(`/api/subscriptions?subject=${subject}`, page, 'Failed to load what you follow.')
}

export async function getSubscription(subjectKey: string): Promise<Subscription | null> {
  try {
    return await apiRequest<Subscription>(path(subjectKey), 'Failed to load the follow.')
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) return null
    throw error
  }
}

export function followSubject(subjectKey: string, input: SubscriptionInput = {}) {
  return apiRequest<Subscription>(path(subjectKey), 'Failed to follow.', {
    method: 'PUT',
    body: JSON.stringify(input),
  })
}

export function unfollowSubject(subjectKey: string): Promise<void> {
  return apiRequest(path(subjectKey), 'Failed to stop following.', { method: 'DELETE' })
}

export function markSubscriptionSeen(subjectKey: string): Promise<void> {
  return apiRequest(`${path(subjectKey)}/seen-marker`, 'Failed to clear the new works.', { method: 'PUT' })
}

export function changeSubscription(subjectKey: string, input: SubscriptionInput) {
  return apiRequest<Subscription>(path(subjectKey), 'Failed to change the follow.', mergePatch(input))
}

export function correctFilmMatch(source: FilmMatchSource, sourceId: string, mediaKey: string | null) {
  return apiRequest<FilmMatchCorrection>(
    `/api/film-matches/${encodeURIComponent(source)}/${encodeURIComponent(sourceId)}`,
    'Failed to change the title.',
    { method: 'PUT', body: JSON.stringify({ mediaKey }) },
  )
}
