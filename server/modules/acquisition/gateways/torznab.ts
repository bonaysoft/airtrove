import type { IndexerSearchItem } from '@shared/types/acquisition'
import { type IndexerGateway, IndexerSearchError, type IndexerSearchInput } from '../ports'
import { resolveProwlarrProxyDownloadUrl } from './download-source'

const probeTimeoutMs = 10_000
const searchTimeoutMs = 120_000
const API_KEY_PARAMS = ['apikey', 'jackett_apikey']

export const torznabIndexerGateway: IndexerGateway = {
  supportsBatches: true,
  skipsBroadFallback(config) {
    return routing.get(config.endpoint)?.enabled === true
  },
  async search(config, input, satisfied) {
    const key = config.credentials.apiKey ?? ''
    if ((input.intent || input.broadFallback) && (await supportsRouting(config.endpoint, key))) {
      if (input.broadFallback) return []
      return routedSearch(apiUrl(config.endpoint, key), input, satisfied)
    }
    return searchTorznab(config.endpoint, key, input)
  },

  async probe(config) {
    const url = apiUrl(config.endpoint, config.credentials.apiKey ?? '')
    url.searchParams.set('t', 'caps')
    const response = await fetch(url, { signal: AbortSignal.timeout(probeTimeoutMs) })
    if (!response.ok) throw new Error(`Torznab request failed with status ${response.status}.`)
    const body = await response.text()
    const error = /<error\b[^>]*description="([^"]*)"/i.exec(body)
    if (error) throw new Error(decodeXml(error[1] ?? 'Torznab error.'))
    if (!/<caps\b/i.test(body)) throw new Error('The endpoint did not answer like a Torznab indexer.')
    remember(config.endpoint, body)
  },

  matchesDownloadUrl(config, uri) {
    return hostOf(config.endpoint) !== null && hostOf(config.endpoint) === hostOf(uri)
  },

  async resolveDownloadSource(config, uri) {
    try {
      return await resolveProwlarrProxyDownloadUrl(keyed(config.credentials.apiKey, uri))
    } catch (error) {
      const message = error instanceof Error ? error.message.replace(/Prowlarr/g, 'Torznab') : String(error)
      throw new Error(`Torznab download URL request failed: ${message}`, { cause: error })
    }
  },

  fileUrl(config, uri) {
    return keyed(config.credentials.apiKey, uri)
  },
}

function keyed(apiKey: string | undefined, uri: string): string {
  const url = new URL(uri)
  if (apiKey) url.searchParams.set(url.pathname.includes('/dl/') ? 'jackett_apikey' : 'apikey', apiKey)
  return url.toString()
}

export async function searchTorznab(
  endpoint: string,
  apiKey: string,
  input: IndexerSearchInput,
): Promise<IndexerSearchItem[]> {
  const url = apiUrl(endpoint, apiKey)
  const type = input.searchType === 'audiosearch' ? 'music' : input.searchType === 'booksearch' ? 'book' : 'search'
  url.searchParams.set('t', type)
  url.searchParams.set('q', input.query)
  if (input.categories?.length) url.searchParams.set('cat', input.categories.join(','))
  return (await requestFeed(url)).items
}

const routing = new Map<string, { enabled: boolean; until: number }>()
function remember(endpoint: string, body: string) {
  const enabled = /<routing\b[^>]*\bversion=["']1["']/i.test(body)
  if (routing.size >= 128) routing.delete(routing.keys().next().value!)
  routing.set(endpoint, { enabled, until: Date.now() + 300_000 })
  return enabled
}
async function supportsRouting(endpoint: string, key: string) {
  const known = routing.get(endpoint)
  if (known && known.until > Date.now()) return known.enabled
  const url = apiUrl(endpoint, key)
  url.searchParams.set('t', 'caps')
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(probeTimeoutMs) })
    if (response.status === 404 || response.status === 405) return remember(endpoint, '')
    if (!response.ok) throw new IndexerSearchError(`Torznab capabilities failed: ${response.status}`)
    return remember(endpoint, await response.text())
  } catch (error) {
    throw new IndexerSearchError('Torznab capabilities request failed.', { cause: error })
  }
}

async function routedSearch(url: URL, input: IndexerSearchInput, satisfied?: (items: IndexerSearchItem[]) => boolean) {
  const intent = input.intent!
  const params = url.searchParams
  params.set('t', 'search')
  params.set('q', input.query)
  switch (intent.kind) {
    case 'movie':
    case 'tv':
      params.set('t', intent.kind === 'movie' ? 'movie' : 'tvsearch')
      params.set('q', intent.title)
      if (intent.kind === 'tv' && intent.season !== undefined) {
        params.set('season', String(intent.season))
        if (intent.episode !== undefined) params.set('ep', String(intent.episode))
      }
      break
    case 'album':
    case 'song':
      params.set('t', 'music')
      params.delete('q')
      if (intent.artist) params.set('artist', intent.artist)
      params.set(intent.kind === 'album' ? 'album' : 'track', intent.title)
      break
    case 'ebook':
      params.set('t', 'book')
      break
    case 'audiobook':
      params.set('cat', '3030')
      break
    case 'video':
      params.set('cat', '2000,5000')
      break
    case 'music':
      params.set('cat', '3000')
      break
  }
  const items: IndexerSearchItem[] = []
  for (let batch = 0; ; batch++) {
    if (satisfied) params.set('batch', String(batch))
    const page = await requestFeed(new URL(url))
    items.push(...page.items)
    if (!satisfied || page.next !== String(batch + 1) || batch >= 10000 || (items.length && satisfied(items)))
      return items
  }
}

async function requestFeed(url: URL) {
  let response: Response
  try {
    response = await fetch(url, { signal: AbortSignal.timeout(searchTimeoutMs) })
  } catch (error) {
    throw new IndexerSearchError('Torznab search request failed.', { cause: error })
  }
  if (!response.ok) throw new IndexerSearchError(`Torznab search failed: ${response.status}`)
  const body = await response.text()
  const error = /<error\b[^>]*description="([^"]*)"/i.exec(body)
  if (error) throw new IndexerSearchError(`Torznab search failed: ${decodeXml(error[1] ?? '')}`)
  return { items: parseTorznabFeed(body), next: response.headers.get('X-Next-Batch') }
}

export function parseTorznabFeed(xml: string): IndexerSearchItem[] {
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
    const enclosure = /<enclosure\b[^>]*\burl="([^"]*)"/i.exec(body)?.[1]
    const link = enclosure ? decodeXml(enclosure) : text(body, 'link')
    const magnetAttr = attr('magneturl')
    const magnetUrl = magnetAttr?.startsWith('magnet:') ? magnetAttr : link?.startsWith('magnet:') ? link : null
    const downloadUrl = link && !link.startsWith('magnet:') ? stripApiKey(link) : null
    const seeders = number(attr('seeders'))
    const peers = number(attr('peers'))
    const title = text(body, 'title') ?? 'Untitled release'
    const guid = text(body, 'guid')
    const track = attr('track')
    const durationMs = number(attr('durationms'))
    items.push({
      id: guid ?? attr('infohash') ?? magnetUrl ?? downloadUrl ?? crypto.randomUUID(),
      downloadTarget: null,
      title,
      fileName: null,
      indexer: text(body, 'jackettindexer') ?? attr('source') ?? '',
      size: number(attr('size')) ?? number(text(body, 'size')),
      seeders,
      leechers: peers !== null && seeders !== null ? Math.max(0, peers - seeders) : null,
      files: number(attr('files')),
      protocol: attr('protocol')?.toLowerCase() || 'torrent',
      publishDate: dateOf(text(body, 'pubDate')),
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
      ...(track ? { track } : {}),
      ...(durationMs ? { durationMs } : {}),
    })
  }
  return items
}

function apiUrl(endpoint: string, apiKey: string): URL {
  const base = endpoint.endsWith('/') ? endpoint : `${endpoint}/`
  const url = /\/api\/?$/.test(endpoint) ? new URL(endpoint) : new URL('api', base)
  if (apiKey) url.searchParams.set('apikey', apiKey)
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

function stripApiKey(value: string): string {
  try {
    const url = new URL(value)
    for (const key of API_KEY_PARAMS) url.searchParams.delete(key)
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
