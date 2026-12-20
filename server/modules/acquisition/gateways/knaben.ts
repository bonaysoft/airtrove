import type { IndexerSearchItem } from '@shared/types/acquisition'
import { type IndexerGateway, IndexerSearchError, type IndexerSearchInput } from '../ports'
import { declared, EVERY_KIND } from './public-indexer'

const KNABEN_SEARCH_TIMEOUT_MS = 15_000
const KNABEN_PROBE_TIMEOUT_MS = 10_000
const KNABEN_DEFAULT_SIZE = 50

interface KnabenSearchHit {
  id?: string
  title?: string
  hash?: string
  infoHash?: string
  magnetUrl?: string | null
  link?: string | null
  details?: string | null
  bytes?: number
  seeders?: number
  peers?: number
  date?: string | null
  tracker?: string | null
  cachedOrigin?: string | null
  category?: string | string[] | null
  categoryId?: number[] | null
}

interface KnabenSearchResponse {
  hits?: unknown
}

export const knabenIndexerGateway: IndexerGateway = {
  capabilities: declared(EVERY_KIND, 'public'),

  async search(config, input) {
    return searchKnaben(config.endpoint, input)
  },

  async probe(config) {
    const endpoint = config.endpoint
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({
        query: 'ubuntu',
        size: 1,
        hide_unsafe: true,
        hide_xxx: true,
      }),
      signal: AbortSignal.timeout(KNABEN_PROBE_TIMEOUT_MS),
    })

    if (response.status === 429) {
      throw new Error('Knaben request rate limited (429).')
    }
    if (!response.ok) {
      throw new Error(`Knaben request failed with status ${response.status}.`)
    }
    const payload = (await response.json()) as KnabenSearchResponse
    if (!Array.isArray(payload?.hits)) {
      throw new Error('Knaben health probe returned an invalid payload.')
    }
  },

  matchesDownloadUrl() {
    return false
  },

  async resolveDownloadSource() {
    return null
  },
}

export async function searchKnaben(endpoint: string, input: IndexerSearchInput): Promise<IndexerSearchItem[]> {
  const categories = mapToKnabenCategories(input)
  const body: Record<string, unknown> = {
    query: input.query,
    search_field: 'title',
    order_by: 'seeders',
    order_direction: 'desc',
    size: KNABEN_DEFAULT_SIZE,
    hide_unsafe: true,
    hide_xxx: true,
  }
  if (categories.length > 0) {
    body.categories = categories
  }

  let response: Response
  try {
    response = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(KNABEN_SEARCH_TIMEOUT_MS),
    })
  } catch (error) {
    throw new IndexerSearchError('Knaben search request failed.', { cause: error })
  }

  if (response.status === 429) {
    throw new IndexerSearchError('Knaben search rate limited: 429')
  }
  if (!response.ok) {
    throw new IndexerSearchError(`Knaben search failed: ${response.status}`)
  }

  let payload: unknown
  try {
    payload = await response.json()
  } catch (error) {
    throw new IndexerSearchError('Knaben search returned invalid JSON.', { cause: error })
  }

  if (!payload || typeof payload !== 'object' || !Array.isArray((payload as KnabenSearchResponse).hits)) {
    throw new IndexerSearchError('Knaben search returned an invalid payload.')
  }

  const hits = (payload as { hits: unknown[] }).hits.filter(
    (item): item is KnabenSearchHit => typeof item === 'object' && item !== null,
  )
  return hits.map(toIndexerSearchItem)
}

function mapToKnabenCategories(input: IndexerSearchInput): number[] {
  const result = new Set<number>()
  for (const category of input.categories ?? []) {
    if (category === 3030) {
      result.add(1002000)
    } else if (category >= 3000 && category < 4000) {
      result.add(1000000)
    } else if (category >= 7000 && category < 8000) {
      result.add(9000000)
    } else if (category >= 2000 && category < 3000) {
      result.add(3000000)
    } else if (category >= 5000 && category < 6000) {
      result.add(2000000)
    }
  }
  if (result.size === 0) {
    if (input.searchType === 'audiosearch') result.add(1000000)
    else if (input.searchType === 'booksearch') result.add(9000000)
  }
  return [...result]
}

function toIndexerSearchItem(hit: KnabenSearchHit): IndexerSearchItem {
  const title = hit.title?.trim() || 'Untitled release'
  const infoHash = normalizeHash(hit.hash || hit.infoHash)
  const magnetUrl = resolveMagnetUrl(hit.magnetUrl, infoHash, title)
  const downloadUrl = hit.link && !hit.link.startsWith('magnet:') ? hit.link : null
  const id = hit.id || infoHash || magnetUrl || downloadUrl || crypto.randomUUID()
  const tracker = hit.tracker?.trim() || hit.cachedOrigin?.trim() || null

  return {
    id,
    downloadTarget: null,
    title,
    fileName: null,
    indexer: tracker ? `Knaben (${tracker})` : 'Knaben',
    size: typeof hit.bytes === 'number' && Number.isFinite(hit.bytes) && hit.bytes >= 0 ? hit.bytes : null,
    seeders: typeof hit.seeders === 'number' && Number.isFinite(hit.seeders) ? hit.seeders : null,
    leechers: typeof hit.peers === 'number' && Number.isFinite(hit.peers) ? hit.peers : null,
    files: null,
    protocol: 'torrent',
    publishDate: hit.date || null,
    downloadUrl,
    magnetUrl,
    infoUrl: hit.details || null,
    infoHash,
    categories: normalizeCategories(hit.category),
    categoryIds: Array.isArray(hit.categoryId)
      ? hit.categoryId.filter((value): value is number => typeof value === 'number' && Number.isInteger(value))
      : [],
    indexerFlags: [],
    imdbId: null,
    tmdbId: null,
    tvdbId: null,
  }
}

function normalizeHash(value: string | undefined): string | null {
  const trimmed = value?.trim()
  return trimmed ? trimmed.toLowerCase() : null
}

function resolveMagnetUrl(magnetUrl: string | null | undefined, infoHash: string | null, title: string): string | null {
  if (magnetUrl?.startsWith('magnet:')) return magnetUrl
  if (!infoHash) return null
  return `magnet:?xt=urn:btih:${infoHash}&dn=${encodeURIComponent(title)}`
}

function normalizeCategories(value: string | string[] | null | undefined): string[] {
  if (!value) return []
  if (Array.isArray(value)) return value.filter((item): item is string => typeof item === 'string' && item.length > 0)
  return value.trim() ? [value.trim()] : []
}
