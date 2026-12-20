import { INDEXER_SERVED_KINDS, type IndexerServedKind } from '@shared/types/acquisition'

export type IndexerReach = 'specialist' | 'aggregator' | 'public'

export interface IndexerCapabilities {
  kinds: IndexerServedKind[]
  reach: IndexerReach
  routed: boolean
  /** [spec: requests/share-outranks-torrent] */
  protocols?: string[]
  direct?: boolean
}

export function servedKinds(values: Iterable<string>): IndexerServedKind[] {
  const named = new Set(values)
  return INDEXER_SERVED_KINDS.filter((kind) => named.has(kind))
}

export function kindsOfCategories(ids: Iterable<number>): IndexerServedKind[] {
  const kinds: string[] = []
  for (const id of ids) {
    if (id >= 2000 && id < 3000) kinds.push('movie')
    else if (id >= 5000 && id < 6000) kinds.push('tv')
    else if (id === 3030) kinds.push('audiobook')
    else if (id >= 3000 && id < 4000) kinds.push('album', 'song')
    else if (id >= 7000 && id < 8000) kinds.push('ebook')
  }
  return servedKinds(kinds)
}

export type StandardSearch = 'movie' | 'tv' | 'music' | 'book'

export function kindsOfSearches(searches: Iterable<StandardSearch>): IndexerServedKind[] {
  const kinds: string[] = []
  for (const search of searches) {
    if (search === 'music') kinds.push('album', 'song')
    else if (search === 'book') kinds.push('ebook')
    else kinds.push(search)
  }
  return servedKinds(kinds)
}
