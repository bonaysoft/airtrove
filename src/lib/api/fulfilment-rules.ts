import type { FulfilmentRules } from '@shared/fulfilment-rules'
import type { IndexerActivity } from '@shared/types/acquisition'
import { apiRequest } from './client'

export function getFulfilmentRules() {
  return apiRequest<FulfilmentRules>('/api/fulfilment-rules', 'Failed to load the rules.')
}

export function saveFulfilmentRules(rules: FulfilmentRules) {
  return apiRequest<FulfilmentRules>('/api/fulfilment-rules', 'Failed to save the rules.', {
    method: 'PUT',
    body: JSON.stringify(rules),
  })
}

export async function listIndexerActivity(): Promise<IndexerActivity[]> {
  return (await apiRequest<{ items: IndexerActivity[] }>('/api/indexer-activity', 'Failed to load activity.')).items
}
