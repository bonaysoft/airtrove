import type { IndexerSearchItem } from '@shared/types/acquisition'
import {
  type IndexerCapabilities,
  kindsOfCategories,
  kindsOfSearches,
  type StandardSearch,
  servedKinds,
} from '../domain/indexer-capabilities'
import { type IndexerGateway, IndexerSearchError, type IndexerSearchInput } from '../ports'
import { capabilitiesCache } from './capabilities-cache'
import {
  applyProwlarrBaseUrl,
  isProwlarrProxyDownloadUrl,
  resolveProwlarrProxyDownloadUrl,
  stripProwlarrApiKey,
  withProwlarrApiKey,
} from './download-source'

interface ProwlarrSearchItem {
  guid?: string
  title?: string
  fileName?: string
  indexer?: string
  size?: number
  seeders?: number
  leechers?: number
  files?: number
  protocol?: string
  publishDate?: string
  downloadUrl?: string
  magnetUrl?: string
  infoUrl?: string
  infoHash?: string
  categories?: Array<{ id?: number | string; name?: string }>
  indexerFlags?: string[]
  imdbId?: number | string
  tmdbId?: number | string
  tvdbId?: number | string
}

const prowlarrProbeTimeoutMs = 10_000
const prowlarrSearchTimeoutMs = 120_000
const cache = capabilitiesCache()

interface ProwlarrCategory {
  id?: number
  subCategories?: ProwlarrCategory[] | null
}

interface ProwlarrIndexer {
  enable?: boolean
  protocol?: string | number
  capabilities?: {
    categories?: ProwlarrCategory[] | null
    tvSearchParams?: unknown[] | null
    movieSearchParams?: unknown[] | null
    musicSearchParams?: unknown[] | null
    bookSearchParams?: unknown[] | null
  } | null
}

export const prowlarrIndexerGateway: IndexerGateway = {
  capabilities(config, refresh) {
    const apiKey = config.credentials.apiKey
    if (!apiKey) return Promise.reject(new IndexerSearchError('Prowlarr API key is missing.'))
    return cache.read([config.endpoint, apiKey], refresh, () => readProwlarrCapabilities(config.endpoint, apiKey))
  },

  async search(config, input) {
    const apiKey = config.credentials.apiKey
    if (!apiKey) throw new IndexerSearchError('Prowlarr API key is missing.')
    return searchProwlarr(config.endpoint, apiKey, input)
  },

  async probe(config) {
    const apiKey = config.credentials.apiKey
    if (!apiKey) throw new Error('Prowlarr API key is missing.')

    const response = await fetch(new URL('/api/v1/system/status', normalizeBaseUrl(config.endpoint)), {
      headers: {
        'X-Api-Key': apiKey,
        Accept: 'application/json',
      },
      signal: AbortSignal.timeout(prowlarrProbeTimeoutMs),
    })
    if (!response.ok) {
      throw new Error(`Prowlarr request failed with status ${response.status}.`)
    }
  },

  matchesDownloadUrl(config, uri) {
    return isProwlarrProxyDownloadUrl(uri) && getUrlHost(config.endpoint) === getUrlHost(uri)
  },

  async resolveDownloadSource(config, uri, asMagnet) {
    const apiKey = config.credentials.apiKey
    if (!apiKey) throw new Error('Prowlarr API key is missing.')

    try {
      return await resolveProwlarrProxyDownloadUrl(withProwlarrApiKey(uri, apiKey), asMagnet)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      throw new Error(`Prowlarr download URL request failed: ${message}`, { cause: error })
    }
  },
}

export async function readProwlarrCapabilities(baseUrl: string, apiKey: string): Promise<IndexerCapabilities> {
  let payload: unknown
  try {
    const response = await fetch(new URL('/api/v1/indexer', normalizeBaseUrl(baseUrl)), {
      headers: { 'X-Api-Key': apiKey, Accept: 'application/json' },
      signal: AbortSignal.timeout(prowlarrProbeTimeoutMs),
    })
    if (!response.ok) throw new IndexerSearchError(`Prowlarr indexers request failed: ${response.status}`)
    payload = await response.json()
  } catch (error) {
    throw new IndexerSearchError('Prowlarr capabilities request failed.', { cause: error })
  }
  if (!Array.isArray(payload)) throw new IndexerSearchError('Prowlarr returned an invalid indexer list.')
  const searches: StandardSearch[] = []
  const categories: number[] = []
  for (const indexer of payload as ProwlarrIndexer[]) {
    if (!indexer?.enable || (indexer.protocol !== 'torrent' && indexer.protocol !== 2)) continue
    const caps = indexer.capabilities
    if (caps?.movieSearchParams?.length) searches.push('movie')
    if (caps?.tvSearchParams?.length) searches.push('tv')
    if (caps?.musicSearchParams?.length) searches.push('music')
    if (caps?.bookSearchParams?.length) searches.push('book')
    const walk = (list: ProwlarrCategory[] | null | undefined) => {
      for (const category of list ?? []) {
        if (typeof category?.id === 'number') categories.push(category.id)
        walk(category?.subCategories)
      }
    }
    walk(caps?.categories)
  }
  return {
    kinds: servedKinds([...kindsOfSearches(searches), ...kindsOfCategories(categories)]),
    reach: 'aggregator',
    routed: false,
    protocols: ['torrent'],
  }
}

export async function searchProwlarr(
  baseUrl: string,
  apiKey: string,
  input: IndexerSearchInput,
): Promise<IndexerSearchItem[]> {
  const url = new URL('/api/v1/search', normalizeBaseUrl(baseUrl))
  url.searchParams.set('query', input.query)
  url.searchParams.set('type', input.searchType ?? 'search')
  url.searchParams.set('indexerIds', '-2')
  for (const category of input.categories ?? []) {
    url.searchParams.append('categories', String(category))
  }

  let response: Response
  try {
    response = await fetch(url, {
      headers: {
        'X-Api-Key': apiKey,
        Accept: 'application/json',
      },
      signal: AbortSignal.timeout(prowlarrSearchTimeoutMs),
    })
  } catch (error) {
    throw new IndexerSearchError('Prowlarr search request failed.', { cause: error })
  }

  if (!response.ok) {
    throw new IndexerSearchError(`Prowlarr search failed: ${response.status}`)
  }

  let payload: unknown
  try {
    payload = await response.json()
  } catch (error) {
    throw new IndexerSearchError('Prowlarr search returned invalid JSON.', { cause: error })
  }
  if (!Array.isArray(payload) || !payload.every((item) => typeof item === 'object' && item !== null)) {
    throw new IndexerSearchError('Prowlarr search returned an invalid payload.')
  }
  return (payload as ProwlarrSearchItem[]).map((item) => toIndexerSearchItem(item, normalizeBaseUrl(baseUrl)))
}

function toIndexerSearchItem(item: ProwlarrSearchItem, baseUrl: string): IndexerSearchItem {
  const resolved = resolveDownloadFields(item, baseUrl)
  const id = item.guid || item.infoHash || resolved.magnetUrl || resolved.downloadUrl || crypto.randomUUID()
  return {
    id,
    downloadTarget: null,
    title: item.title || 'Untitled release',
    fileName: item.fileName || null,
    indexer: '',
    ...(item.indexer?.trim() ? { origin: { name: item.indexer.trim(), url: null } } : {}),
    size: typeof item.size === 'number' ? item.size : null,
    seeders: typeof item.seeders === 'number' ? item.seeders : null,
    leechers: typeof item.leechers === 'number' ? item.leechers : null,
    files: typeof item.files === 'number' ? item.files : null,
    protocol: item.protocol || null,
    publishDate: item.publishDate || null,
    downloadUrl: resolved.downloadUrl,
    magnetUrl: resolved.magnetUrl,
    infoUrl: item.infoUrl || null,
    infoHash: item.infoHash || null,
    categories: item.categories?.flatMap((category) => (category.name ? [category.name] : [])) || [],
    categoryIds: item.categories?.flatMap((category) => parseCategoryId(category.id) ?? []) || [],
    indexerFlags: item.indexerFlags || [],
    imdbId: parsePositiveNumber(item.imdbId),
    tmdbId: parsePositiveNumber(item.tmdbId),
    tvdbId: parsePositiveNumber(item.tvdbId),
  }
}

function parseCategoryId(value: number | string | undefined): number | null {
  const parsed = typeof value === 'string' ? Number(value) : value
  return typeof parsed === 'number' && Number.isInteger(parsed) && parsed > 0 ? parsed : null
}

function resolveDownloadFields(item: ProwlarrSearchItem, baseUrl: string) {
  if (item.magnetUrl?.startsWith('magnet:')) {
    return {
      downloadUrl: sanitizeDownloadUrl(item.downloadUrl),
      magnetUrl: item.magnetUrl,
    }
  }

  const proxyUrl = [item.magnetUrl, item.downloadUrl].find((value) => value && isProwlarrProxyDownloadUrl(value))
  if (proxyUrl) return { downloadUrl: stripProwlarrApiKey(applyProwlarrBaseUrl(proxyUrl, baseUrl)), magnetUrl: null }

  if (item.downloadUrl) {
    return {
      downloadUrl: item.downloadUrl,
      magnetUrl: null,
    }
  }

  return {
    downloadUrl: null,
    magnetUrl: null,
  }
}

function sanitizeDownloadUrl(value: string | undefined): string | null {
  if (!value) return null
  return isProwlarrProxyDownloadUrl(value) ? null : value
}

function normalizeBaseUrl(baseUrl: string): string {
  return baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`
}

function parsePositiveNumber(value: number | string | undefined): number | null {
  const parsed = typeof value === 'string' ? Number(value) : value
  return typeof parsed === 'number' && Number.isFinite(parsed) && parsed > 0 ? parsed : null
}

function getUrlHost(value: string) {
  try {
    return new URL(value).host
  } catch {
    return null
  }
}
