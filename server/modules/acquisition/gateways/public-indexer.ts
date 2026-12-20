import type { IndexerSearchItem } from '@shared/types/acquisition'
import type { ZodType } from 'zod'
import type { IndexerCapabilities } from '../domain/indexer-capabilities'
import { type IndexerGateway, IndexerSearchError, type IndexerSearchInput } from '../ports'

export const EVERY_KIND: IndexerCapabilities['kinds'] = ['movie', 'tv', 'album', 'song', 'ebook', 'audiobook']

export function declared(kinds: IndexerCapabilities['kinds'], reach: IndexerCapabilities['reach']) {
  const capabilities: IndexerCapabilities = { kinds, reach, routed: false, protocols: ['torrent'] }
  return async () => capabilities
}

export function publicIndexerGateway(
  search: (endpoint: string, input: IndexerSearchInput) => Promise<IndexerSearchItem[]>,
  probeQuery: string,
  capabilities: IndexerGateway['capabilities'],
): IndexerGateway {
  return {
    capabilities,
    search: (config, input) => search(config.endpoint, input),
    async probe(config) {
      await search(config.endpoint, { query: probeQuery })
    },
    matchesDownloadUrl: () => false,
    resolveDownloadSource: async () => null,
  }
}

export async function readIndexerJson<T>(url: URL, source: string, schema: ZodType<T>): Promise<T> {
  let response: Response
  try {
    response = await fetch(url, {
      headers: { Accept: 'application/json', 'User-Agent': 'Airtrove' },
      signal: AbortSignal.timeout(10_000),
    })
  } catch (error) {
    throw new IndexerSearchError(`${source} search request failed.`, { cause: error })
  }
  if (!response.ok) throw new IndexerSearchError(`${source} search failed: ${response.status}`)

  let payload: unknown
  try {
    payload = await response.json()
  } catch (error) {
    throw new IndexerSearchError(`${source} search returned invalid JSON.`, { cause: error })
  }
  const parsed = schema.safeParse(payload)
  if (!parsed.success) throw new IndexerSearchError(`${source} search returned an invalid payload.`)
  return parsed.data
}

export function supportsVideoSearch(input: IndexerSearchInput, kind: 'movie' | 'tv'): boolean {
  if (input.searchType && input.searchType !== 'search') return false
  if (input.kind && input.kind !== kind) return false
  const categoryStart = kind === 'movie' ? 2000 : 5000
  return !input.categories?.length || input.categories.some((id) => id >= categoryStart && id < categoryStart + 1000)
}

export function torrentInfoHash(value: string): string | null {
  const hash = value.trim().toUpperCase()
  if (/^[0-9A-F]{40}$/.test(hash)) return hash.toLowerCase()
  if (!/^[A-Z2-7]{32}$/.test(hash)) return null

  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'
  let bits = 0
  let buffer = 0
  let hex = ''
  for (const digit of hash) {
    buffer = (buffer << 5) | alphabet.indexOf(digit)
    bits += 5
    if (bits >= 8) {
      bits -= 8
      hex += ((buffer >>> bits) & 0xff).toString(16).padStart(2, '0')
    }
  }
  return hex
}

export function torrentMagnet(infoHash: string, title: string): string {
  return `magnet:?xt=urn:btih:${infoHash}&dn=${encodeURIComponent(title)}`
}

export function publicRelease(
  item: Pick<IndexerSearchItem, 'title' | 'indexer'> & { infoHash: string; magnetUrl: string } & Partial<
      Pick<
        IndexerSearchItem,
        'size' | 'seeders' | 'leechers' | 'publishDate' | 'downloadUrl' | 'infoUrl' | 'categoryIds' | 'imdbId'
      >
    >,
): IndexerSearchItem {
  return {
    id: item.infoHash,
    downloadTarget: null,
    fileName: null,
    files: null,
    protocol: 'torrent',
    size: null,
    seeders: null,
    leechers: null,
    publishDate: null,
    downloadUrl: null,
    infoUrl: null,
    categories: [],
    categoryIds: [],
    indexerFlags: [],
    imdbId: null,
    tmdbId: null,
    tvdbId: null,
    ...item,
  }
}

export function releaseDate(value: string | number | undefined): string | null {
  if (value === undefined) return null
  const date = new Date(value)
  return Number.isFinite(date.getTime()) ? date.toISOString() : null
}
