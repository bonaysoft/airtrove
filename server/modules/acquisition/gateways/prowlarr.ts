import type { IndexerSearchItem } from '@shared/types/acquisition'
import { type IndexerGateway, IndexerSearchError, type IndexerSearchInput } from '../ports'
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

export const prowlarrIndexerGateway: IndexerGateway = {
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
    indexer: item.indexer || '',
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
