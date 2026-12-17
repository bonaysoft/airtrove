import { DEFAULT_METADATA_RETRY_AFTER_SECONDS, MetadataBusyError, MetadataPendingError } from '@server/kernel/errors'
import type { MetadataCloud, MetadataProviderId, MetadataRead, MetadataReadOptions, MetadataReadResult } from '../ports'
import { AIRMETA_ORIGIN, type MetadataDestination } from './airmeta-transport'

export { AIRMETA_ORIGIN } from './airmeta-transport'

export const PROVIDER_IDS: readonly MetadataProviderId[] = [
  'tmdb',
  'musicbrainz',
  'openlibrary',
  'omdb',
  'fanart',
  'mdblist',
  'tvmaze',
  'anizip',
  'bangumi',
  'doubanbook',
]
const LISTED_TTL_MS = 10 * 60 * 1000
const BATCH_LIMIT = 50
const MUSIC_SEARCH_LIMIT = 20
const BATCH_TIMEOUT_MS = 8000
const UNREACHABLE_TTL_MS = 60 * 1000
const MAX_RETRY_AFTER_SECONDS = 15 * 60

interface CachedListing {
  providers: MetadataProviderId[]
  expiresAt: number
}

const listings = new Map<string, CachedListing>()

export type MetadataBusyListener = (retryAfterSeconds: number) => Promise<void> | void

const UPSTREAM_BUSY = '/upstream-busy'

export async function metadataBusyError(response: Response): Promise<MetadataBusyError | null> {
  if (response.status === 429) return new MetadataBusyError(retryAfterSeconds(response.headers.get('Retry-After')))
  if (response.status !== 503 || !(await namedProblem(response))?.endsWith(UPSTREAM_BUSY)) return null
  return new MetadataBusyError(retryAfterSeconds(response.headers.get('Retry-After')))
}

async function namedProblem(response: Response): Promise<string | null> {
  try {
    const { type } = (await response.clone().json()) as { type?: unknown }
    return typeof type === 'string' ? type : null
  } catch {
    return null
  }
}

export async function airmetaProblem(response: Response): Promise<{ code: string | null; detail: string | null }> {
  try {
    const body = (await response.clone().json()) as { type?: unknown; detail?: unknown }
    const type = typeof body.type === 'string' ? (body.type.split('/').pop() ?? null) : null
    const detail = typeof body.detail === 'string' && body.detail.trim() ? body.detail : null
    return { code: type, detail }
  } catch {
    return { code: null, detail: null }
  }
}

export async function throwIfMetadataBusy(
  response: Response,
  requestUrl: URL | string,
  destination: MetadataDestination = AIRMETA_ORIGIN,
): Promise<void> {
  const origin = typeof destination === 'string' ? destination : destination.origin
  if (!servedByAirMeta(response, requestUrl, origin)) return
  if (response.status === 202 && (await pendingBody(response.clone().json()))) {
    await response.body?.cancel()
    throw new MetadataPendingError(retryAfterSeconds(response.headers.get('Retry-After'), Infinity))
  }
  const busy =
    (response.status === 429 || response.status === 503) &&
    requestPathname(requestUrl).startsWith('/api/lookup/id-mappings/')
      ? new MetadataBusyError(retryAfterSeconds(response.headers.get('Retry-After'), Infinity))
      : await metadataBusyError(response)
  if (!busy) return
  await response.body?.cancel()
  throw busy
}

function servedByAirMeta(response: Response, requestUrl: URL | string, origin: string): boolean {
  const answered = response.url || requestUrl.toString()
  return answered === origin || answered.startsWith(`${origin}/`)
}

function requestPathname(requestUrl: URL | string): string {
  try {
    return (requestUrl instanceof URL ? requestUrl : new URL(requestUrl)).pathname
  } catch {
    return ''
  }
}

async function pendingBody(json: Promise<unknown>): Promise<boolean> {
  const body = (await json.catch(() => null)) as { state?: unknown } | null
  return body?.state === 'pending'
}

function retryAfterSeconds(header: string | number | null, maximum = MAX_RETRY_AFTER_SECONDS): number {
  const seconds = Number(header)
  return header && Number.isFinite(seconds) && seconds > 0
    ? Math.min(Math.ceil(seconds), maximum)
    : DEFAULT_METADATA_RETRY_AFTER_SECONDS
}

export function createMetadataCloud(
  origin: string = AIRMETA_ORIGIN,
  fetchImpl: typeof fetch = fetch,
  now: () => number = Date.now,
  { cacheListing = true, onBusy }: { cacheListing?: boolean; onBusy?: MetadataBusyListener } = {},
): MetadataCloud {
  let listingRead: Promise<MetadataProviderId[]> | null = null
  return {
    baseUrl: (provider) => `${origin}/api/mirrors/${provider}`,
    providers(options) {
      listingRead ??= listProviders(origin, fetchImpl, now, cacheListing, options, onBusy).finally(() => {
        listingRead = null
      })
      return listingRead
    },
    batch: async (reads, options) => {
      const results = await readBatches(origin, fetchImpl, reads, options?.signal, options?.timeoutMs)
      const busySeconds = results.reduce(
        (max, result) =>
          result.status === 202 || result.status === 200 ? max : Math.max(max, result.retryAfterSeconds ?? 0),
        0,
      )
      options?.signal?.throwIfAborted()
      if (busySeconds > 0) await reportBusy(options?.onBusy ?? onBusy, busySeconds)
      return results
    },
  }
}

async function reportBusy(onBusy: MetadataBusyListener | undefined, seconds: number) {
  try {
    await onBusy?.(seconds)
  } catch (error) {
    console.warn(`AirMeta busy signal could not be recorded: ${String(error)}`)
  }
}

async function readBatches(
  origin: string,
  fetchImpl: typeof fetch,
  reads: MetadataRead[],
  signal?: AbortSignal,
  timeoutMs = BATCH_TIMEOUT_MS,
): Promise<MetadataReadResult[]> {
  const chunks = chunkReads(reads)
  const answers = await Promise.all(
    chunks.map((chunk) =>
      readBatch(origin, fetchImpl, chunk, timeoutMs, signal).catch((error: unknown) => {
        if (!signal?.aborted) console.warn(`AirMeta batch failed: ${String(error)}`)
        if (error instanceof BatchRefused) {
          return chunk.map(
            (): MetadataReadResult => ({
              status: error.status,
              body: null,
              unanswered: true,
              ...(error.busySeconds !== undefined ? { retryAfterSeconds: error.busySeconds } : {}),
            }),
          )
        }
        return chunk.map((): MetadataReadResult => ({ status: 502, body: null, unanswered: true }))
      }),
    ),
  )
  return answers.flat()
}

function chunkReads(reads: readonly MetadataRead[]): MetadataRead[][] {
  const chunks: MetadataRead[][] = []
  let chunk: MetadataRead[] = []
  let musicSearches = 0
  const flush = () => {
    if (chunk.length > 0) chunks.push(chunk)
    chunk = []
    musicSearches = 0
  }
  for (const read of reads) {
    const musicSearch = read.provider === 'music'
    if (chunk.length === BATCH_LIMIT || (musicSearch && musicSearches === MUSIC_SEARCH_LIMIT)) flush()
    chunk.push(read)
    if (musicSearch) musicSearches += 1
  }
  flush()
  return chunks
}

function batchPath(read: MetadataRead): string {
  if (read.provider === 'ids') return `/api/lookup/id-mappings/${read.path}`
  if (read.provider === 'music') return `/api/music/${read.path}`
  return `/api/mirrors/${read.provider}/${read.path}`
}

class BatchRefused extends Error {
  constructor(
    readonly status: number,
    readonly busySeconds: number | undefined,
  ) {
    super(`AirMeta batch refused: ${status}`)
  }
}

async function readBatch(
  origin: string,
  fetchImpl: typeof fetch,
  reads: MetadataRead[],
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<MetadataReadResult[]> {
  const url = `${origin}/api/lookup/batch-reads`
  const response = await fetchImpl(url, {
    method: 'POST',
    headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
    body: JSON.stringify({ requests: reads.map((read) => ({ path: batchPath(read) })) }),
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs),
  })
  const fromAirMeta = servedByAirMeta(response, url, origin)
  if (response.status !== 201) {
    const busy = fromAirMeta ? await metadataBusyError(response) : null
    await response.body?.cancel()
    throw new BatchRefused(response.status, busy?.retryAfterSeconds)
  }
  const payload = (await response.json()) as { responses?: unknown }
  const answers = Array.isArray(payload.responses) ? payload.responses : []
  return reads.map((_, index) => {
    const answer = answers[index] as
      | {
          status?: unknown
          body?: unknown
          retryAfter?: number
          retryAfterSeconds?: number
          headers?: Record<string, string>
        }
      | undefined
    const status = typeof answer?.status === 'number' ? answer.status : 502
    const body = answer?.body ?? null
    const pending = status === 202 && (body as { state?: unknown } | null)?.state === 'pending'
    const read = reads[index]
    const musicIdRead =
      read?.provider === 'ids' && (read.path.includes('/track/') || read.path.startsWith('airmeta/song/'))
    const busy = fromAirMeta && (pending || status === 429 || (status === 503 && musicIdRead))
    const retry =
      answer?.retryAfter ??
      answer?.retryAfterSeconds ??
      answer?.headers?.['Retry-After'] ??
      answer?.headers?.['retry-after'] ??
      response.headers.get('Retry-After')
    const reverseDelay = musicIdRead && status === 200 && retry !== null
    return {
      status,
      body,
      ...(busy || reverseDelay
        ? { retryAfterSeconds: retryAfterSeconds(retry, pending || musicIdRead ? Infinity : undefined) }
        : {}),
    }
  })
}

async function listProviders(
  origin: string,
  fetchImpl: typeof fetch,
  now: () => number,
  cache: boolean,
  options: MetadataReadOptions | undefined,
  onBusy: MetadataBusyListener | undefined,
): Promise<MetadataProviderId[]> {
  const cached = cache ? listings.get(origin) : undefined
  if (cached && cached.expiresAt > now()) return cached.providers
  let providers: MetadataProviderId[] | null = null
  try {
    const response = await fetchImpl(`${origin}/api/mirrors/providers`, {
      headers: { Accept: 'application/json' },
      signal: options?.signal,
    })
    if (response.ok) providers = parseProviders(await response.json())
    else {
      const busy = !response.url || new URL(response.url).origin === origin ? await metadataBusyError(response) : null
      await response.body?.cancel()
      options?.signal?.throwIfAborted()
      if (busy) {
        await reportBusy(options?.onBusy ?? onBusy, busy.retryAfterSeconds)
        if (cached) cached.expiresAt = now() + busy.retryAfterSeconds * 1000
        return cached?.providers ?? []
      }
    }
  } catch (error) {
    options?.signal?.throwIfAborted()
    console.warn(`AirMeta providers could not be read: ${String(error)}`)
  }
  if (cache)
    listings.set(origin, {
      providers: providers ?? [],
      expiresAt: now() + (providers ? LISTED_TTL_MS : UNREACHABLE_TTL_MS),
    })
  return providers ?? []
}

function parseProviders(payload: unknown): MetadataProviderId[] | null {
  const items = (payload as { items?: unknown } | null)?.items
  if (!Array.isArray(items)) return null
  return items.flatMap((item) => {
    const id = (item as { id?: unknown } | null)?.id
    return PROVIDER_IDS.includes(id as MetadataProviderId) ? [id as MetadataProviderId] : []
  })
}

export function resetMetadataCloudListings() {
  listings.clear()
}
