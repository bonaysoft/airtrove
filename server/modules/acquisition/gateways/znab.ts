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
import { resolveProwlarrProxyDownloadUrl } from './download-source'

const probeTimeoutMs = 10_000
const searchTimeoutMs = 120_000
const API_KEY_PARAMS = ['apikey', 'jackett_apikey']
const NZB_API_KEY_PARAMS = [...API_KEY_PARAMS, 'r']

export interface ZnabDialect {
  name: 'Torznab' | 'Newznab'
  defaultProtocol: 'torrent' | 'usenet'
}

export const TORZNAB: ZnabDialect = { name: 'Torznab', defaultProtocol: 'torrent' }
/** [spec: indexing/indexers/newznab] */
export const NEWZNAB: ZnabDialect = { name: 'Newznab', defaultProtocol: 'usenet' }

function znabIndexerGateway(dialect: ZnabDialect): IndexerGateway {
  return {
    capabilities(config, refresh) {
      return discover(dialect, config.endpoint, config.credentials.apiKey ?? '', refresh)
    },
    async search(config, input) {
      return searchZnab(config.endpoint, config.credentials.apiKey ?? '', input, dialect)
    },

    async probe(config) {
      const url = apiUrl(dialect, config.endpoint, config.credentials.apiKey ?? '')
      url.searchParams.set('t', 'caps')
      const response = await fetch(url, { signal: AbortSignal.timeout(probeTimeoutMs) })
      if (!response.ok) throw new Error(`${dialect.name} request failed with status ${response.status}.`)
      const body = await response.text()
      const error = /<error\b[^>]*description="([^"]*)"/i.exec(body)
      if (error) throw new Error(decodeXml(error[1] ?? `${dialect.name} error.`))
      if (!/<caps\b/i.test(body)) throw new Error(`The endpoint did not answer like a ${dialect.name} indexer.`)
      await cache.keep(
        [dialect.name, config.endpoint, config.credentials.apiKey ?? ''],
        readZnabCapabilities(body, dialect),
      )
    },

    // [spec: indexing/indexers/usenet-never-picked]
    matchesDownloadUrl(config, uri) {
      if (dialect.defaultProtocol === 'usenet') return false
      return hostOf(config.endpoint) !== null && hostOf(config.endpoint) === hostOf(uri)
    },

    async resolveDownloadSource(config, uri, asMagnet) {
      try {
        return await resolveProwlarrProxyDownloadUrl(keyed(config.credentials.apiKey, uri), asMagnet)
      } catch (error) {
        const message = error instanceof Error ? error.message.replace(/Prowlarr/g, dialect.name) : String(error)
        throw new Error(`${dialect.name} download URL request failed: ${message}`, { cause: error })
      }
    },
  }
}

export const torznabIndexerGateway = znabIndexerGateway(TORZNAB)
/** [spec: indexing/indexers/newznab] */
export const newznabIndexerGateway = znabIndexerGateway(NEWZNAB)

function keyed(apiKey: string | undefined, uri: string): string {
  const url = new URL(uri)
  if (apiKey) url.searchParams.set(url.pathname.includes('/dl/') ? 'jackett_apikey' : 'apikey', apiKey)
  return url.toString()
}

export async function searchZnab(
  endpoint: string,
  apiKey: string,
  input: IndexerSearchInput,
  dialect: ZnabDialect = TORZNAB,
): Promise<IndexerSearchItem[]> {
  const url = apiUrl(dialect, endpoint, apiKey)
  const type = input.searchType === 'audiosearch' ? 'music' : input.searchType === 'booksearch' ? 'book' : 'search'
  url.searchParams.set('t', type)
  url.searchParams.set('q', input.query)
  if (input.categories?.length) url.searchParams.set('cat', input.categories.join(','))
  return requestFeed(dialect, url)
}

const cache = capabilitiesCache()

export function readZnabCapabilities(body: string, dialect: ZnabDialect = TORZNAB): IndexerCapabilities {
  const searches = [...body.matchAll(/<(movie|tv|music|audio|book)-search\b([^>]*)>/gi)].flatMap(([, mode, attrs]) =>
    /\bavailable=["']yes["']/i.test(attrs ?? '') ? [(mode === 'audio' ? 'music' : mode) as StandardSearch] : [],
  )
  const categories = [...body.matchAll(/<(?:category|subcat)\b[^>]*\bid=["'](\d+)["']/gi)].map(([, id]) => Number(id))
  return {
    kinds: servedKinds([...kindsOfSearches(searches), ...kindsOfCategories(categories)]),
    reach: 'aggregator',
    routed: false,
    protocols: [dialect.defaultProtocol],
  }
}

function discover(dialect: ZnabDialect, endpoint: string, key: string, refresh = false) {
  return cache.read([dialect.name, endpoint, key], refresh, async () => {
    const url = apiUrl(dialect, endpoint, key)
    url.searchParams.set('t', 'caps')
    let body: string
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(probeTimeoutMs) })
      if (!response.ok) throw new IndexerSearchError(`${dialect.name} capabilities failed: ${response.status}`)
      body = await response.text()
    } catch (error) {
      throw new IndexerSearchError(`${dialect.name} capabilities request failed.`, { cause: error })
    }
    if (!/<caps\b/i.test(body) || /<error\b/i.test(body)) throw new IndexerSearchError('Invalid capabilities')
    return readZnabCapabilities(body, dialect)
  })
}

async function requestFeed(dialect: ZnabDialect, url: URL) {
  let response: Response
  try {
    response = await fetch(url, { signal: AbortSignal.timeout(searchTimeoutMs) })
  } catch (error) {
    throw new IndexerSearchError(`${dialect.name} search request failed.`, { cause: error })
  }
  if (!response.ok) throw new IndexerSearchError(`${dialect.name} search failed: ${response.status}`)
  const body = await response.text()
  const error = /<error\b[^>]*description="([^"]*)"/i.exec(body)
  if (error) throw new IndexerSearchError(`${dialect.name} search failed: ${decodeXml(error[1] ?? '')}`)
  return parseZnabFeed(body, dialect)
}

export function parseZnabFeed(xml: string, dialect: ZnabDialect = TORZNAB): IndexerSearchItem[] {
  const items: IndexerSearchItem[] = []
  for (const match of xml.matchAll(/<item\b[^>]*>([\s\S]*?)<\/item>/gi)) {
    const body = match[1] ?? ''
    const attrs = new Map<string, string[]>()
    for (const attr of body.matchAll(/<(?:torznab|newznab):attr\b([^>]*)\/?>/gi)) {
      const name = /\bname="([^"]*)"/i.exec(attr[1] ?? '')?.[1]?.toLowerCase()
      const value = /\bvalue="([^"]*)"/i.exec(attr[1] ?? '')?.[1]
      if (name && value !== undefined) attrs.set(name, [...(attrs.get(name) ?? []), decodeXml(value)])
    }
    const attr = (name: string) => attrs.get(name)?.[0]
    const enclosureTag = /<enclosure\b[^>]*>/i.exec(body)?.[0] ?? ''
    const enclosure = /\burl="([^"]*)"/i.exec(enclosureTag)?.[1]
    const link = enclosure ? decodeXml(enclosure) : text(body, 'link')
    // [spec: indexing/indexers/usenet-releases-read]
    const nzb = /\btype="application\/x-nzb"/i.test(enclosureTag)
    const protocol = nzb ? 'usenet' : dialect.defaultProtocol
    if ((attr('protocol')?.toLowerCase() || protocol) !== protocol) continue
    const usenet = protocol === 'usenet'
    const magnetAttr = attr('magneturl')
    const magnetUrl = magnetAttr?.startsWith('magnet:') ? magnetAttr : link?.startsWith('magnet:') ? link : null
    const downloadUrl =
      link && !link.startsWith('magnet:') ? stripApiKey(link, usenet ? NZB_API_KEY_PARAMS : API_KEY_PARAMS) : null
    const seeders = number(attr('seeders'))
    const peers = number(attr('peers'))
    const title = text(body, 'title') ?? 'Untitled release'
    const guid = text(body, 'guid')
    const grabs = number(attr('grabs'))
    const group = attr('group')
    const poster = attr('poster')
    items.push({
      id: guid ?? attr('infohash') ?? magnetUrl ?? downloadUrl ?? crypto.randomUUID(),
      downloadTarget: null,
      title,
      fileName: attr('filename') ?? null,
      indexer: '',
      ...originOf(text(body, 'jackettindexer') ?? attr('source')),
      size: number(attr('size')) ?? number(text(body, 'size')),
      seeders,
      leechers: peers !== null && seeders !== null ? Math.max(0, peers - seeders) : null,
      files: number(attr('files')),
      protocol,
      publishDate: (usenet ? dateOf(attr('usenetdate') ?? null) : null) ?? dateOf(text(body, 'pubDate')),
      downloadUrl,
      magnetUrl,
      infoUrl: text(body, 'comments'),
      infoHash: attr('infohash') ?? null,
      categories: [],
      categoryIds: (attrs.get('category') ?? []).flatMap((value) => number(value) ?? []),
      indexerFlags: [],
      imdbId: number(attr('imdbid') ?? attr('imdb')),
      tmdbId: number(attr('tmdbid')),
      tvdbId: number(attr('tvdbid')),
      ...(usenet && grabs !== null ? { grabs } : {}),
      ...(usenet && group ? { group } : {}),
      ...(usenet && poster ? { poster } : {}),
    })
  }
  return items
}

function apiUrl(dialect: ZnabDialect, endpoint: string, apiKey: string): URL {
  const base = endpoint.endsWith('/') ? endpoint : `${endpoint}/`
  const url = /\/api\/?$/.test(endpoint) ? new URL(endpoint) : new URL('api', base)
  if (apiKey) url.searchParams.set('apikey', apiKey)
  // [spec: indexing/indexers/usenet-releases-read]
  if (dialect.defaultProtocol === 'usenet') url.searchParams.set('extended', '1')
  return url
}

function text(body: string, tag: string): string | null {
  const match = new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)</${tag}>`, 'i').exec(body)
  if (!match) return null
  const value = (match[1] ?? '').replace(/^<!\[CDATA\[([\s\S]*)\]\]>$/, '$1').trim()
  return value ? decodeXml(value) : null
}

function number(value: string | null | undefined): number | null {
  if (value === null || value === undefined || value === '') return null
  const parsed = Number(value.replace(/^tt/i, ''))
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null
}

function dateOf(value: string | null): string | null {
  if (!value) return null
  const time = Date.parse(value)
  return Number.isNaN(time) ? null : new Date(time).toISOString()
}

function stripApiKey(value: string, params: readonly string[]): string {
  try {
    const url = new URL(value)
    for (const key of params) url.searchParams.delete(key)
    return url.toString()
  } catch {
    return value
  }
}

function hostOf(value: string): string | null {
  try {
    return new URL(value).host
  } catch {
    return null
  }
}

function decodeXml(value: string): string {
  return value
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, code: string) => String.fromCodePoint(Number(code)))
    .replace(/&amp;/g, '&')
}

// [spec: indexing/anynab/searched-manually]
function originOf(name: string | null | undefined): { origin: { name: string; url: null } } | Record<string, never> {
  const trimmed = name?.trim()
  return trimmed ? { origin: { name: trimmed, url: null } } : {}
}
