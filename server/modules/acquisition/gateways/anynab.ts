import {
  ADDON_CONFIG_FIELD_TYPES,
  ADDON_CONFIG_PREFIX,
  ADDON_TRUSTED_OPTION,
  type AddonConfigField,
  type IndexerSearchItem,
  type IndexerServedKind,
} from '@shared/types/acquisition'
import { z } from 'zod'
import { type IndexerCapabilities, type IndexerReach, servedKinds } from '../domain/indexer-capabilities'
import {
  type ConnectorConfig,
  DownloadSubmissionRejectedError,
  type IndexerGateway,
  IndexerRefusedError,
  IndexerSearchError,
  type IndexerSearchInput,
  type IndexerSearchPage,
} from '../ports'
import { capabilitiesCache } from './capabilities-cache'
import { resolveProwlarrProxyDownloadUrl } from './download-source'
import { namesLocalHost, resolvesToPublicAddress } from './public-address'

export const ANYNAB_API_VERSION = '2026-12-20'
const MANIFEST_TIMEOUT_MS = 10_000
const SEARCH_TIMEOUT_MS = 60_000
const LOOKUP_TIMEOUT_MS = 30_000
const MANIFEST_MAX_BYTES = 64 * 1024
const PAGE_MAX_BYTES = 4 * 1024 * 1024
const PAGE_MAX_ITEMS = 500
const MAX_PAGES = 10
const LINK_MARGIN_MS = 60_000
const SPOKEN_PROTOCOLS = ['torrent', 'http', 'cloudshare'] as const
const SEARCH_KINDS: Record<IndexerServedKind, IndexerServedKind> = {
  movie: 'movie',
  tv: 'tv',
  album: 'album',
  song: 'song',
  ebook: 'ebook',
  audiobook: 'audiobook',
}
const CATEGORIES: Record<IndexerServedKind, number> = {
  movie: 2000,
  tv: 5000,
  album: 3000,
  song: 3000,
  ebook: 7000,
  audiobook: 3030,
}

const text = z.string().trim().min(1).max(500)
const manifestSchema = z.object({
  id: text,
  name: text,
  version: z.string().max(100).nullish(),
  description: z.string().max(2000).nullish(),
  homepage: z.string().max(2000).nullish(),
  apiVersions: z.array(z.string()).max(50),
  auth: z.enum(['bearer', 'none']),
  config: z
    .array(
      z.object({
        key: z
          .string()
          .regex(/^[A-Za-z0-9_.-]{1,64}$/)
          .refine((key) => key !== ADDON_TRUSTED_OPTION),
        label: text,
        type: z.enum(ADDON_CONFIG_FIELD_TYPES),
        required: z.boolean().default(false),
        secret: z.boolean().default(false),
        options: z
          .array(z.union([z.string(), z.object({ value: z.string(), label: z.string() })]))
          .max(200)
          .default([]),
      }),
    )
    .max(50)
    .default([]),
  protocols: z.array(z.string()).max(20),
  searches: z.record(z.string(), z.array(z.string()).max(50)),
  reach: z.enum(['specialist', 'aggregator', 'public']).default('aggregator'),
  releaseLookup: z.boolean().default(false),
})
type Manifest = z.infer<typeof manifestSchema>

const url = z.string().url().max(8192)
const count = z.number().int().nonnegative().nullish()
const releaseSchema = z.object({
  id: text,
  protocol: z.string(),
  title: z.string().trim().min(1).max(1000),
  kind: z.string().nullish(),
  size: z.number().nonnegative().nullish(),
  publishedAt: z.string().nullish(),
  source: z.object({ id: z.string().nullish(), name: z.string().max(200) }).nullish(),
  infoUrl: url.nullish(),
  subject: z.record(z.string(), z.unknown()).nullish(),
  expiresAt: z.string().nullish(),
  torrent: z
    .object({
      magnetUri: z.string().startsWith('magnet:').max(8192).nullish(),
      torrentUrl: url.nullish(),
      infoHash: z.string().max(100).nullish(),
      seeders: count,
      leechers: count,
      files: count,
    })
    .nullish(),
  file: z.object({ url, fileName: z.string().max(1000).nullish(), durationMs: count }).nullish(),
  share: z
    .object({ provider: z.string().max(50), url, passcode: z.string().max(100).nullish(), files: count })
    .nullish(),
})
type Release = z.infer<typeof releaseSchema>

const pageSchema = z.object({
  items: z.array(z.unknown()).max(PAGE_MAX_ITEMS),
  pagination: z.object({ nextCursor: z.string().max(4096).nullish() }).nullish(),
  failedSources: z.array(z.string().max(200)).max(100).nullish(),
})

const manifests = capabilitiesCache<Manifest>()

export const anynabIndexerGateway: IndexerGateway = {
  async capabilities(config, refresh) {
    return capabilitiesOf(await manifestOf(config, refresh))
  },

  async describe(config, refresh) {
    const manifest = await manifestOf(config, refresh)
    return {
      id: manifest.id,
      name: manifest.name,
      version: manifest.version ?? null,
      description: manifest.description ?? null,
      homepage: manifest.homepage ?? null,
      auth: manifest.auth,
      config: configFields(manifest),
      serves: capabilitiesOf(manifest).kinds,
      protocols: manifest.protocols,
    }
  },

  async searchPage(config, input, batch, cursor) {
    if (batch > 0 && !cursor) return { items: [], more: false }
    const page = await searchOnce(config, input, cursor)
    return { ...page, more: page.more && batch < MAX_PAGES - 1 }
  },

  searchAll,

  async search(config, input) {
    return (await searchAll(config, input)).items
  },

  async probe(config) {
    await manifestOf(config, true)
  },

  matchesDownloadUrl(config, uri) {
    return uri.startsWith(`${baseOf(config.endpoint)}/releases/`)
  },

  // [spec: indexing/anynab/link-refreshed]
  async resolveDownloadSource(config, uri, asMagnet) {
    const reference = new URL(uri)
    const kept = readKept(reference.hash)
    reference.hash = ''
    const expired = kept.expiresAt !== undefined && Date.parse(kept.expiresAt) - LINK_MARGIN_MS <= Date.now()
    const link = kept.url && !expired ? kept : await lookUp(config, reference)
    if (!link.url) throw new IndexerSearchError('The addon no longer has a link for this release.')
    await assertFetchable(config, link.url)
    if (link.protocol === 'http') return { sourceType: 'http', uri: link.url }
    if (link.url.startsWith('magnet:')) return { sourceType: 'magnet', uri: link.url }
    if (!asMagnet) return { sourceType: 'torrent_url', uri: link.url }
    return resolveProwlarrProxyDownloadUrl(link.url, true)
  },

  async fileUrl(config, uri) {
    const source = await anynabIndexerGateway.resolveDownloadSource(config, uri)
    if (source?.sourceType !== 'http') throw new IndexerSearchError('The addon release is not a file.')
    return source.uri
  },
}

async function searchAll(config: ConnectorConfig, input: IndexerSearchInput): Promise<IndexerSearchPage> {
  const items: IndexerSearchItem[] = []
  const failed = new Set<string>()
  let cursor: string | undefined
  for (let batch = 0; batch < MAX_PAGES; batch++) {
    const page = await searchOnce(config, input, cursor)
    items.push(...page.items)
    for (const source of page.failedSources ?? []) failed.add(source)
    if (!page.more || !page.cursor) break
    cursor = page.cursor
  }
  return { items, more: false, failedSources: [...failed] }
}

async function searchOnce(
  config: ConnectorConfig,
  input: IndexerSearchInput,
  cursor: string | undefined,
): Promise<IndexerSearchPage> {
  const manifest = await manifestOf(config, false)
  const request = searchUrl(config.endpoint, manifest, input)
  if (!request) return { items: [], more: false }
  if (cursor) request.searchParams.set('cursor', cursor)
  const body = pageSchema.safeParse(
    await requestJson(config, manifest, request, { timeoutMs: SEARCH_TIMEOUT_MS, maxBytes: PAGE_MAX_BYTES }),
  )
  if (!body.success) throw new IndexerSearchError('The addon answered a search with an invalid page.')
  const base = baseOf(config.endpoint)
  const providers = input.protocol === 'cloudshare' && input.providers?.length ? new Set(input.providers) : null
  const items = body.data.items.flatMap((raw) => {
    const release = releaseSchema.safeParse(raw)
    if (!release.success) return []
    const item = toSearchItem(base, release.data)
    return item && (!providers || (item.provider && providers.has(item.provider))) ? [item] : []
  })
  const next = body.data.pagination?.nextCursor ?? undefined
  return {
    items: uniqueReleases(items),
    more: Boolean(next),
    ...(next ? { cursor: next } : {}),
    failedSources: body.data.failedSources ?? [],
  }
}

function searchUrl(endpoint: string, manifest: Manifest, input: IndexerSearchInput): URL | null {
  const url = new URL(`${baseOf(endpoint)}/releases`)
  const kind = input.intent ? SEARCH_KINDS[input.intent.kind as IndexerServedKind] : undefined
  const offered = spokenProtocols(manifest)
  const wanted = input.protocol
    ? offered.filter((protocol) => protocol === input.protocol)
    : offered.filter((protocol) => protocol !== 'cloudshare')
  if (!wanted.length) return null
  url.searchParams.set('protocol', wanted.join(','))
  if (!kind) {
    url.searchParams.set('q', input.query)
    return url
  }
  const honoured = manifest.searches[kind]
  if (!honoured) return null
  url.searchParams.set('kind', kind)
  for (const [name, value] of Object.entries(searchFields(input))) {
    if (value !== undefined && value !== '' && honoured.includes(name)) url.searchParams.set(name, String(value))
  }
  return url
}

// [spec: indexing/anynab/searched-by-identity]
function searchFields(input: IndexerSearchInput): Record<string, string | number | undefined> {
  const intent = input.intent
  const named = intent && 'title' in intent ? intent : undefined
  const imdbId = input.imdbId ? (input.imdbId.startsWith('tt') ? input.imdbId : `tt${input.imdbId}`) : undefined
  return {
    q: input.query,
    imdbId,
    tmdbId: input.tmdbId,
    tvdbId: input.tvdbId,
    musicbrainzReleaseGroupId: input.musicbrainzReleaseGroupId,
    musicbrainzRecordingId: input.musicbrainzRecordingId,
    isbn: input.isbn,
    title: named?.kind === 'movie' || named?.kind === 'tv' ? named.title : input.title,
    year: input.year,
    season: named?.kind === 'tv' ? named.season : undefined,
    episode: named?.kind === 'tv' ? named.episode : undefined,
    artist: named?.kind === 'album' || named?.kind === 'song' ? named.artist : undefined,
    album: named?.kind === 'album' ? named.title : undefined,
    track: named?.kind === 'song' ? named.title : undefined,
    author: input.author,
  }
}

function toSearchItem(base: string, release: Release): IndexerSearchItem | null {
  const kind = release.kind && release.kind in SEARCH_KINDS ? (release.kind as IndexerServedKind) : null
  const subject = release.subject ?? {}
  const item: IndexerSearchItem = {
    id: release.id,
    downloadTarget: null,
    title: release.title,
    fileName: null,
    indexer: release.source?.name ?? '',
    size: release.size ?? null,
    seeders: null,
    leechers: null,
    files: null,
    protocol: release.protocol,
    publishDate: dateOf(release.publishedAt),
    downloadUrl: null,
    magnetUrl: null,
    infoUrl: release.infoUrl ?? null,
    infoHash: null,
    categories: [],
    categoryIds: kind ? [CATEGORIES[kind]] : [],
    indexerFlags: [],
    imdbId: numberOf(subject.imdbId),
    tmdbId: numberOf(subject.tmdbId),
    tvdbId: numberOf(subject.tvdbId),
    ...(typeof subject.track === 'string' ? { track: subject.track } : {}),
  }
  const reference = (link: string) => referenceOf(base, release, link)
  switch (release.protocol) {
    case 'torrent': {
      const torrent = release.torrent
      if (!torrent?.magnetUri && !torrent?.torrentUrl) return null
      return {
        ...item,
        magnetUrl: torrent.magnetUri ?? null,
        downloadUrl: torrent.torrentUrl ? reference(torrent.torrentUrl) : null,
        infoHash: torrent.infoHash ?? null,
        seeders: torrent.seeders ?? null,
        leechers: torrent.leechers ?? null,
        files: torrent.files ?? null,
      }
    }
    case 'http': {
      const file = release.file
      if (!file) return null
      return {
        ...item,
        downloadUrl: reference(file.url),
        fileName: file.fileName ?? null,
        files: 1,
        ...(file.durationMs ? { durationMs: file.durationMs } : {}),
      }
    }
    case 'cloudshare': {
      const share = release.share
      if (!share) return null
      return {
        ...item,
        downloadUrl: share.url,
        provider: share.provider,
        ...(share.passcode ? { passcode: share.passcode } : {}),
        files: share.files ?? null,
      }
    }
    default:
      return null
  }
}

function referenceOf(base: string, release: Release, link: string): string {
  const kept: KeptLink = {
    url: link,
    protocol: release.protocol === 'http' ? 'http' : 'torrent',
    ...(release.expiresAt ? { expiresAt: release.expiresAt } : {}),
  }
  return `${base}/releases/${encodeURIComponent(release.id)}#${base64url(JSON.stringify(kept))}`
}

interface KeptLink {
  url?: string
  expiresAt?: string
  protocol?: string
}

function readKept(hash: string): KeptLink {
  if (!hash) return {}
  try {
    const value = JSON.parse(new TextDecoder().decode(fromBase64url(hash.slice(1)))) as KeptLink
    return {
      ...(typeof value.url === 'string' ? { url: value.url } : {}),
      ...(typeof value.expiresAt === 'string' ? { expiresAt: value.expiresAt } : {}),
      ...(value.protocol === 'http' ? { protocol: 'http' } : { protocol: 'torrent' }),
    }
  } catch {
    return {}
  }
}

async function lookUp(config: ConnectorConfig, reference: URL): Promise<KeptLink> {
  const manifest = await manifestOf(config, false)
  if (!manifest.releaseLookup) {
    throw new IndexerSearchError('The release link expired and the addon cannot refresh it; search again.')
  }
  const body = await requestJson(config, manifest, reference, {
    timeoutMs: LOOKUP_TIMEOUT_MS,
    maxBytes: MANIFEST_MAX_BYTES,
  })
  const release = releaseSchema.safeParse(body)
  if (!release.success) throw new IndexerSearchError('The addon answered a release lookup with an invalid release.')
  const { torrent, file } = release.data
  if (release.data.protocol === 'http' && file) return { url: file.url, protocol: 'http' }
  return { url: torrent?.magnetUri ?? torrent?.torrentUrl ?? undefined, protocol: 'torrent' }
}

// [spec: indexing/anynab/private-address-refused]
async function assertFetchable(config: ConnectorConfig, link: string) {
  const url = new URL(link)
  if (url.protocol === 'magnet:') return
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new DownloadSubmissionRejectedError('The addon gave a link Airtrove does not fetch.')
  }
  if (config.options[ADDON_TRUSTED_OPTION] === 'true') return
  if (!(await resolvesToPublicAddress(url))) {
    throw new DownloadSubmissionRejectedError(
      'The addon gave a link to a private address; mark the addon as trusted to fetch from its network.',
    )
  }
}

async function manifestOf(config: ConnectorConfig, refresh: boolean): Promise<Manifest> {
  const base = baseOf(config.endpoint)
  return manifests.read([base, config.credentials.apiKey ?? '', JSON.stringify(configValues(config))], refresh, () =>
    readManifest(base),
  )
}

// [spec: indexing/anynab/added-by-url]
async function readManifest(base: string): Promise<Manifest> {
  assertAddonUrl(base)
  let body: unknown
  try {
    body = await readJson(
      await fetch(`${base}/manifest`, {
        headers: { accept: 'application/json', 'API-Version': ANYNAB_API_VERSION },
        signal: AbortSignal.timeout(MANIFEST_TIMEOUT_MS),
      }),
      MANIFEST_MAX_BYTES,
    )
  } catch (error) {
    if (error instanceof IndexerRefusedError) throw error
    throw new IndexerRefusedError('The addon URL did not answer with an Anynab manifest.', { cause: error })
  }
  const manifest = manifestSchema.safeParse(body)
  if (!manifest.success) throw new IndexerRefusedError('The addon URL did not answer with a valid Anynab manifest.')
  if (!manifest.data.apiVersions.includes(ANYNAB_API_VERSION)) {
    throw new IndexerRefusedError(
      `The addon does not speak Anynab ${ANYNAB_API_VERSION}, the version Airtrove speaks (it speaks ${manifest.data.apiVersions.join(', ') || 'none'}).`,
    )
  }
  return manifest.data
}

function assertAddonUrl(base: string) {
  let url: URL
  try {
    url = new URL(base)
  } catch {
    throw new IndexerRefusedError('The addon URL is not a valid URL.')
  }
  if (url.protocol === 'https:' || (url.protocol === 'http:' && namesLocalHost(url))) return
  throw new IndexerRefusedError('The addon URL must use HTTPS unless it names a local host.')
}

async function requestJson(
  config: ConnectorConfig,
  manifest: Manifest,
  url: URL,
  limits: { timeoutMs: number; maxBytes: number },
): Promise<unknown> {
  const headers = new Headers({ accept: 'application/json', 'API-Version': ANYNAB_API_VERSION })
  const apiKey = config.credentials.apiKey
  if (manifest.auth === 'bearer' && apiKey) headers.set('Authorization', `Bearer ${apiKey}`)
  const values = configValues(config, manifest)
  if (Object.keys(values).length) headers.set('Anynab-Config', base64url(JSON.stringify(values)))
  const sendsSecret =
    headers.has('Authorization') || configFields(manifest).some((field) => field.secret && field.key in values)
  if (sendsSecret && url.protocol !== 'https:') {
    throw new IndexerSearchError('The addon needs a key or a secret, which Airtrove sends only over HTTPS.')
  }
  let response: Response
  try {
    response = await fetch(url, { headers, signal: AbortSignal.timeout(limits.timeoutMs) })
  } catch (error) {
    throw new IndexerSearchError('The addon could not be reached.', { cause: error })
  }
  if (!response.ok) {
    await response.body?.cancel()
    throw new IndexerSearchError(failureOf(response))
  }
  try {
    return await readJson(response, limits.maxBytes)
  } catch (error) {
    throw new IndexerSearchError('The addon answered with an unreadable body.', { cause: error })
  }
}

function failureOf(response: Response): string {
  switch (response.status) {
    case 400:
      return 'The addon does not support this search.'
    case 401:
      return 'The addon did not accept its key; reconfigure it.'
    case 404:
      return 'The addon no longer has this release.'
    case 429:
      return `The addon is busy${response.headers.get('Retry-After') ? `; retry after ${response.headers.get('Retry-After')}` : ''}.`
    default:
      return `The addon failed with status ${response.status}.`
  }
}

async function readJson(response: Response, maxBytes: number): Promise<unknown> {
  if (!response.ok) {
    await response.body?.cancel()
    throw new Error(`status ${response.status}`)
  }
  const declared = Number(response.headers.get('content-length'))
  if (declared > maxBytes) {
    await response.body?.cancel()
    throw new Error('The answer is too large.')
  }
  const reader = response.body?.getReader()
  if (!reader) return null
  const chunks: Uint8Array[] = []
  let size = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.byteLength
    if (size > maxBytes) {
      await reader.cancel()
      throw new Error('The answer is too large.')
    }
    chunks.push(value)
  }
  const bytes = new Uint8Array(size)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.byteLength
  }
  return JSON.parse(new TextDecoder().decode(bytes))
}

function capabilitiesOf(manifest: Manifest): IndexerCapabilities {
  const kinds = servedKinds(Object.keys(manifest.searches))
  const protocols = spokenProtocols(manifest)
  return {
    kinds,
    reach: manifest.reach as IndexerReach,
    routed: true,
    protocols,
    direct: protocols.includes('http') && kinds.includes('song'),
  }
}

function spokenProtocols(manifest: Manifest): string[] {
  return SPOKEN_PROTOCOLS.filter((protocol) => manifest.protocols.includes(protocol))
}

function configFields(manifest: Manifest): AddonConfigField[] {
  return manifest.config.map((field) => ({
    key: field.key,
    label: field.label,
    type: field.type,
    required: field.required,
    secret: field.secret,
    options: field.options.map((option) => (typeof option === 'string' ? { value: option, label: option } : option)),
  }))
}

function configValues(config: ConnectorConfig, manifest?: Manifest): Record<string, string | number | boolean> {
  const values: Record<string, string | number | boolean> = {}
  const stored = { ...config.options, ...config.credentials }
  const fields = manifest ? configFields(manifest) : null
  for (const [name, value] of Object.entries(stored)) {
    if (!name.startsWith(ADDON_CONFIG_PREFIX) || value === '') continue
    const key = name.slice(ADDON_CONFIG_PREFIX.length)
    const field = fields?.find((entry) => entry.key === key)
    if (fields && !field) continue
    values[key] = field?.type === 'number' ? Number(value) : field?.type === 'boolean' ? value === 'true' : value
  }
  return values
}

function uniqueReleases(items: IndexerSearchItem[]): IndexerSearchItem[] {
  const seen = new Set<string>()
  return items.filter((item) => !seen.has(item.id) && Boolean(seen.add(item.id)))
}

export function baseOf(endpoint: string): string {
  return endpoint.trim().replace(/\/+$/, '')
}

function numberOf(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value !== 'string' || !value) return null
  const parsed = Number(value.replace(/^tt/i, ''))
  return Number.isFinite(parsed) ? parsed : null
}

function dateOf(value: string | null | undefined): string | null {
  if (!value) return null
  const time = Date.parse(value)
  return Number.isNaN(time) ? null : new Date(time).toISOString()
}

function base64url(value: string): string {
  const bytes = new TextEncoder().encode(value)
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

function fromBase64url(value: string): Uint8Array {
  const binary = atob(value.replace(/-/g, '+').replace(/_/g, '/'))
  return Uint8Array.from(binary, (character) => character.charCodeAt(0))
}
