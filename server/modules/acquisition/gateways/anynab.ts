import { ADDON_TRUSTED_OPTION } from '@shared/types/acquisition'
import {
  type ConnectorConfig,
  DownloadSubmissionRejectedError,
  type IndexerGateway,
  IndexerRefusedError,
  IndexerSearchError,
  type IndexerSearchInput,
  type IndexerSearchPage,
} from '../ports'
import {
  ANYNAB_API_VERSION,
  type AnynabManifest,
  type AnynabRelease,
  capabilitiesOf,
  configFields,
  configValues,
  MAX_PAGES,
  manifestSchema,
  pageOf,
  releaseSchema,
  searchAllPages,
  searchParams,
} from './anynab-mapping'
import { capabilitiesCache } from './capabilities-cache'
import { resolveProwlarrProxyDownloadUrl } from './download-source'
import { namesLocalHost, resolvesToPublicAddress } from './public-address'

export { ANYNAB_API_VERSION } from './anynab-mapping'

const MANIFEST_TIMEOUT_MS = 10_000
const SEARCH_TIMEOUT_MS = 60_000
const LOOKUP_TIMEOUT_MS = 30_000
const MANIFEST_MAX_BYTES = 64 * 1024
const PAGE_MAX_BYTES = 4 * 1024 * 1024
const LINK_MARGIN_MS = 60_000

type Manifest = AnynabManifest
type Release = AnynabRelease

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

function searchAll(config: ConnectorConfig, input: IndexerSearchInput): Promise<IndexerSearchPage> {
  return searchAllPages((cursor) => searchOnce(config, input, cursor))
}

async function searchOnce(
  config: ConnectorConfig,
  input: IndexerSearchInput,
  cursor: string | undefined,
): Promise<IndexerSearchPage> {
  const manifest = await manifestOf(config, false)
  const params = searchParams(manifest, input)
  if (!params) return { items: [], more: false }
  if (cursor) params.set('cursor', cursor)
  const base = baseOf(config.endpoint)
  const request = new URL(`${base}/releases?${params}`)
  const body = await requestJson(config, manifest, request, { timeoutMs: SEARCH_TIMEOUT_MS, maxBytes: PAGE_MAX_BYTES })
  return pageOf(manifest, body, input, params, (release, link) => referenceOf(base, release, link))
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
  let response: Response
  try {
    response = await fetch(`${base}/manifest`, {
      headers: { accept: 'application/json', 'API-Version': ANYNAB_API_VERSION },
      signal: AbortSignal.timeout(MANIFEST_TIMEOUT_MS),
    })
  } catch (error) {
    throw new IndexerRefusedError('The addon URL did not answer with an Anynab manifest.', { cause: error })
  }
  if (!response.ok) {
    await response.body?.cancel()
    const retryAfterMs = retryAfterOf(response)
    throw new IndexerRefusedError(
      'The addon URL did not answer with an Anynab manifest.',
      retryAfterMs === undefined ? undefined : { retryAfterMs },
    )
  }
  let body: unknown
  try {
    body = await readJson(response, MANIFEST_MAX_BYTES)
  } catch (error) {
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
    const retryAfterMs = retryAfterOf(response)
    throw new IndexerSearchError(failureOf(response), retryAfterMs === undefined ? undefined : { retryAfterMs })
  }
  try {
    return await readJson(response, limits.maxBytes)
  } catch (error) {
    throw new IndexerSearchError('The addon answered with an unreadable body.', { cause: error })
  }
}

function retryAfterOf(response: Response): number | undefined {
  if (response.status !== 429) return undefined
  const header = response.headers.get('Retry-After')?.trim()
  if (!header) return undefined
  if (/^\d+$/.test(header)) return Number(header) * 1000
  const at = httpDate(header)
  return at === null ? undefined : Math.max(0, at - Date.now())
}

function httpDate(value: string): number | null {
  const shape =
    /^(?:[A-Z][a-z]{2}, \d{2} [A-Z][a-z]{2} \d{4} \d{2}:\d{2}:\d{2} GMT|[A-Z][a-z]+, \d{2}-[A-Z][a-z]{2}-\d{2} \d{2}:\d{2}:\d{2} GMT|[A-Z][a-z]{2} [A-Z][a-z]{2} [ \d]\d \d{2}:\d{2}:\d{2} \d{4})$/
  if (!shape.test(value)) return null
  const at = Date.parse(value)
  return Number.isNaN(at) ? null : at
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

export function baseOf(endpoint: string): string {
  return endpoint.trim().replace(/\/+$/, '')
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
