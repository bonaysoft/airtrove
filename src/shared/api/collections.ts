import type { CollectionDetails, CollectionSummary } from '@shared/types/shelf'
import { apiPage, apiRequest, query } from './client'

export function listCollections(page: number) {
  return apiPage<CollectionSummary>('/api/collections', page, 'Failed to load the collections.')
}

export function getCollection(id: string, language: string): Promise<CollectionDetails> {
  return apiRequest(
    `/api/collections/${encodeURIComponent(id)}${query({ language })}`,
    'Failed to load the collection.',
  )
}

export function getTmdbCollection(tmdbCollectionId: number, language: string): Promise<CollectionDetails> {
  return apiRequest(`/api/tmdb-collections/${tmdbCollectionId}${query({ language })}`, 'Failed to load the collection.')
}
