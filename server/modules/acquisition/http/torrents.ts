import { zValidator } from '@hono/zod-validator'
import { generateUuidV7 } from '@server/kernel/domain/uuidv7'
import { ResourceConflictError, ResourceNotFoundError } from '@server/kernel/errors'
import { problem, setPageLinks } from '@server/kernel/http'
import { isShareRelease, isUsenetRelease, type ReleaseSearchEvent, releaseHttpLink } from '@shared/fulfilment-rules'
import { uniqueStrings } from '@shared/indexer-search'
import { getMediaKeyLibraryKind, musicRequestTarget, parseTmdbMediaKey } from '@shared/media-key'
import { analyzeIndexerRelease, getReleaseAvailabilityTier } from '@shared/release-analysis'
import {
  type DownloadSearchTarget,
  type IndexerSearchItem,
  type ProbableFake,
  RELEASE_SEARCH_STREAM_TYPE,
  type ReleaseFull,
  type Torrent,
} from '@shared/types/acquisition'
import type { Context, Hono } from 'hono'
import { z } from 'zod'
import {
  IndexerNotConfiguredError,
  IndexerSearchError,
  type IndexerSearchInput,
  type SearchIntent,
  ShareIndexersNotConfiguredError,
} from '../ports'
import type { Deps } from '../usecases/deps'
import { issueTorrentResourceRef, shareReleaseId } from '../usecases/download-resource-ref'
import { type ManualSearchPage, searchIndexers, searchIndexersAtOnce } from '../usecases/indexers'
import { shareSearchScope } from '../usecases/ingest-capabilities'
import { releaseKey } from '../usecases/release-refusals'
import { releaseSearchPlan } from '../usecases/release-search-plan'
import type { AcquisitionEnv } from './env'

const torrentQuerySchema = z.object({
  mediaKey: z.string().trim().min(1).max(300).optional(),
  q: z.string().trim().min(1).max(300).optional(),
  season: z.coerce.number().int().min(0).max(999).optional(),
  target: z.enum(['music', 'ebook', 'audiobook']).optional(),
  view: z.enum(['compact', 'full']).default('compact'),
  protocol: z.literal('cloudshare').optional(),
})
const indexerSearchQuerySchema = torrentQuerySchema
  .extend({
    page: z.coerce.number().int().positive().default(1),
    pageSize: z.coerce.number().int().min(1).max(50).default(50),
    snapshotId: z.string().uuid().optional(),
  })
  .strict()
const referenceQuerySchema = torrentQuerySchema.pick({ mediaKey: true, target: true }).strict()
const torrentParamsSchema = z.object({
  id: z.string().regex(/^torrent:[0-9a-f]{64}$/),
})
const torrentSnapshotLifetimeMs = 60 * 60 * 1000

export function registerTorrentRoutes(routes: Hono<AcquisitionEnv>) {
  routes.get('/torrents', zValidator('query', indexerSearchQuerySchema), async (c) => {
    const { page, pageSize, snapshotId, ...input } = c.req.valid('query')
    if (page > 1 && !snapshotId)
      return problem(c, 422, 'validation-error', 'Use the snapshotId returned by the first page')
    if (!validAssociation(input.mediaKey, input.target)) {
      return problem(c, 422, 'validation-error', 'The media association and requested target must be compatible')
    }
    // [spec: requests/manual-search-same-plan]
    if (Boolean(input.mediaKey) === Boolean(input.q)) {
      return problem(c, 422, 'validation-error', 'Name either a work by mediaKey or free text by q, not both')
    }
    if (input.season !== undefined && parseTmdbMediaKey(input.mediaKey ?? '')?.kind !== 'tv') {
      return problem(c, 422, 'validation-error', 'A season is searched only for a series')
    }
    // [spec: requests/manual-ingest-methods]
    // [spec: requests/manual-search-shares]
    if (input.protocol && !(input.mediaKey && parseTmdbMediaKey(input.mediaKey))) {
      return problem(c, 422, 'validation-error', 'Shares are searched for a film or a series')
    }
    // [spec: indexing/search/manual-streamed]
    if (input.mediaKey && !snapshotId && c.req.header('Accept')?.includes(RELEASE_SEARCH_STREAM_TYPE)) {
      try {
        return await streamedSearch(c, input)
      } catch (error) {
        return indexerSearchError(c, error)
      }
    }
    try {
      const result = await torrents(c, input, snapshotId)
      c.header('Cache-Control', 'private, no-store')
      const candidates = result.items
      const start = (page - 1) * pageSize
      setPageLinks(c, { page, pageSize }, candidates.length, { snapshotId: result.snapshotId })
      return c.json({
        ...(result.search ? { search: result.search } : {}),
        // [spec: indexing/anynab/searched-manually]
        ...(result.failedSources.length ? { failedSources: result.failedSources } : {}),
        items: candidates.slice(start, start + pageSize),
        pagination: {
          page,
          pageSize,
          totalItems: candidates.length,
          totalPages: Math.ceil(candidates.length / pageSize),
          snapshotId: result.snapshotId,
          expiresAt: result.expiresAt,
        },
      })
    } catch (error) {
      return indexerSearchError(c, error)
    }
  })

  routes.get(
    '/torrents/:id',
    zValidator('param', torrentParamsSchema),
    zValidator('query', referenceQuerySchema),
    async (c) => {
      const association = c.req.valid('query')
      if (!validAssociation(association.mediaKey, association.target))
        return problem(c, 422, 'validation-error', 'The media association and requested target must be compatible')
      const snapshot = await c
        .get('deps')
        .releaseSearchesRepo.findRelease(c.get('principal').userId, c.req.valid('param').id, Date.now())
      if (!snapshot) return problem(c, 404, 'not-found', 'Torrent not found')
      c.header('Cache-Control', 'private, no-store')
      return c.json(
        await serializeTorrent(
          c.env.downloadResourceRefSecret,
          c.get('principal').userId,
          association.mediaKey ?? '',
          { ...snapshot.item, downloadTarget: null },
          association.target,
          'compact',
          {
            includeResourceRef: true,
            selfHref: (torrentId) => torrentHref(c, torrentId),
            expiresAt: snapshot.expiresAt,
          },
        ),
      )
    },
  )
}

async function torrents(c: Context<AcquisitionEnv>, input: z.infer<typeof torrentQuerySchema>, snapshotId?: string) {
  const userId = c.get('principal').userId
  const now = new Date()
  const deps = c.get('deps')
  const plan = input.mediaKey
    ? await releaseSearchPlan(deps, {
        mediaKey: input.mediaKey,
        target: input.target,
        seasonNumber: input.season ?? null,
      })
    : null
  const querySignature = querySignatureOf(input)
  const snapshot = snapshotId ? await deps.releaseSearchesRepo.get(userId, snapshotId, now.getTime()) : null
  if (snapshotId && !snapshot) throw new ResourceNotFoundError('Torrent query snapshot not found or expired')
  if (snapshot && snapshot.querySignature !== querySignature)
    throw new ResourceConflictError('The snapshot belongs to a different query')
  const failedSources = new Set<string>()
  const results =
    snapshot?.releases.map((release) => release.item) ??
    (plan
      ? await searchPlanned(deps, await plannedInputs(deps, input, plan.inputs), failedSources)
      : await searchFreeText(deps, input.q ?? '', input.target, failedSources))
  const expiresAt = snapshot?.expiresAt ?? new Date(now.getTime() + torrentSnapshotLifetimeMs).toISOString()
  const kept = await listedReleases(c, input, results, expiresAt, new Set())
  const candidates = kept.map(({ candidate }) => candidate)
  const id = snapshot?.id ?? generateUuidV7(now.getTime())
  if (!snapshot)
    await deps.releaseSearchesRepo.save({
      id,
      userId,
      querySignature,
      releases: kept.map(({ candidate, item }) => ({ id: candidate.id, item })),
      expiresAt,
      createdAt: now.toISOString(),
    })
  return {
    items: candidates,
    snapshotId: id,
    expiresAt,
    search: plan ? { queries: uniqueStrings(plan.inputs.map(({ query }) => query)), target: plan.target } : null,
    failedSources: [...failedSources],
  }
}

function querySignatureOf(input: z.infer<typeof torrentQuerySchema>) {
  return JSON.stringify({
    q: input.q,
    mediaKey: input.mediaKey,
    season: input.season,
    target: input.target,
    ...(input.protocol ? { protocol: input.protocol } : {}),
  })
}

async function plannedInputs(
  deps: Deps,
  input: z.infer<typeof torrentQuerySchema>,
  inputs: IndexerSearchInput[],
): Promise<IndexerSearchInput[]> {
  // [spec: requests/share-search-scope]
  const providers = input.protocol ? await shareSearchScope(deps) : []
  const protocol = input.protocol ? { protocol: input.protocol } : {}
  const scope = providers.length ? { providers } : {}
  return inputs.map((search) => ({ ...search, ...protocol, ...scope }))
}

async function listedReleases(
  c: Context<AcquisitionEnv>,
  input: z.infer<typeof torrentQuerySchema>,
  results: IndexerSearchItem[],
  expiresAt: string,
  seen: Set<string>,
) {
  const listed = results.filter(input.protocol ? isListedShare : isListedRelease)
  const fakes = await fakesOf(c.get('deps'), input.mediaKey)
  const serialized = await Promise.all(
    listed.map((item) =>
      serializeTorrent(
        c.env.downloadResourceRefSecret,
        c.get('principal').userId,
        input.mediaKey ?? '',
        item,
        input.target,
        input.view,
        {
          includeResourceRef: false,
          expiresAt,
          selfHref: (torrentId) => torrentHref(c, torrentId),
          fake: fakes.get(releaseKey(item)),
        },
      ),
    ),
  )
  return serialized.flatMap((candidate, index) => {
    if (seen.has(candidate.id)) return []
    seen.add(candidate.id)
    return [{ candidate, item: listed[index] }]
  })
}

// [spec: indexing/releases/fake-release-marked]
async function fakesOf(deps: Deps, mediaKey: string | undefined): Promise<Map<string, ProbableFake>> {
  if (parseTmdbMediaKey(mediaKey ?? '')?.kind !== 'movie') return new Map()
  const refusals = await deps.releaseRefusalsRepo.listFor({ mediaKey: mediaKey as string, requestId: null }, Date.now())
  return new Map(refusals.flatMap(({ releaseKey, fake }) => (fake ? [[releaseKey, fake]] : [])))
}

// [spec: indexing/search/manual-all-at-once]
async function searchPlanned(deps: Deps, inputs: IndexerSearchInput[], failedSources: Set<string>) {
  const pages: ManualSearchPage[] = []
  await searchIndexersAtOnce(deps, inputs, { start: () => undefined, page: (page) => pages.push(page) })
  pages.sort((a, b) => compareOrder(a.priorityOrder, b.priorityOrder))
  for (const page of pages) for (const source of page.failedSources) failedSources.add(source)
  return pages.flatMap((page) => page.items)
}

function compareOrder(a: number[], b: number[]) {
  const at = a.findIndex((value, i) => value !== b[i])
  return at < 0 ? 0 : a[at] - b[at]
}

// [spec: indexing/search/manual-streamed]
async function streamedSearch(c: Context<AcquisitionEnv>, input: z.infer<typeof torrentQuerySchema>) {
  const deps = c.get('deps')
  const userId = c.get('principal').userId
  const now = new Date()
  const plan = await releaseSearchPlan(deps, {
    mediaKey: input.mediaKey ?? '',
    target: input.target,
    seasonNumber: input.season ?? null,
  })
  const inputs = await plannedInputs(deps, input, plan.inputs)
  const id = generateUuidV7(now.getTime())
  const expiresAt = new Date(now.getTime() + torrentSnapshotLifetimeMs).toISOString()
  const querySignature = querySignatureOf(input)
  const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>()
  const writer = writable.getWriter()
  const encoder = new TextEncoder()
  const send = (event: ReleaseSearchEvent) =>
    writer.write(encoder.encode(`${JSON.stringify(event)}\n`)).catch(() => undefined)
  const seen = new Set<string>()
  const kept: { id: string; item: IndexerSearchItem }[] = []
  let lines = Promise.resolve()
  const next = (line: () => Promise<unknown>) => {
    lines = lines.then(line).then(() => undefined)
  }
  let started!: () => void
  const ready = new Promise<void>((resolve) => {
    started = resolve
  })
  const search = searchIndexersAtOnce(deps, inputs, {
    start(total) {
      next(() => send({ type: 'progress', items: [], failedSources: [], completed: 0, total }))
      started()
    },
    page(page) {
      next(async () => {
        const fresh = await listedReleases(c, input, page.items, expiresAt, seen)
        if (fresh.length) {
          kept.push(...fresh.map(({ candidate, item }) => ({ id: candidate.id, item })))
          await deps.releaseSearchesRepo.save({
            id,
            userId,
            querySignature,
            releases: kept,
            expiresAt,
            createdAt: now.toISOString(),
          })
        }
        await send({
          type: 'progress',
          items: fresh.map(({ candidate }) => candidate as ReleaseFull),
          failedSources: page.failedSources,
          completed: page.completed,
          total: page.total,
        })
      })
    },
  })
  await Promise.race([ready, search])
  const finish = async () => {
    try {
      await search
      await lines
      await send({
        type: 'done',
        search: { queries: uniqueStrings(plan.inputs.map(({ query }) => query)), target: plan.target },
        snapshotId: id,
        expiresAt,
      })
    } catch (error) {
      await lines.catch(() => undefined)
      await send(searchProblem(error) ?? failedSearch(error))
    } finally {
      await writer.close().catch(() => undefined)
    }
  }
  void finish()
  return new Response(readable, {
    headers: { 'Content-Type': `${RELEASE_SEARCH_STREAM_TYPE}; charset=utf-8`, 'Cache-Control': 'private, no-store' },
  })
}

function failedSearch(error: unknown): ReleaseSearchEvent {
  console.error(
    JSON.stringify({
      event: 'indexer.search.stream-failed',
      errorClass: error instanceof Error ? error.name : 'UnknownError',
      message: error instanceof Error ? error.message : String(error),
    }),
  )
  return {
    type: 'problem',
    status: 500,
    problemType: 'internal-error',
    title: 'The search failed',
    detail: 'The search failed',
  }
}

async function searchFreeText(
  deps: Deps,
  query: string,
  target: DownloadSearchTarget | undefined,
  failedSources: Set<string>,
): Promise<IndexerSearchItem[]> {
  const intent: SearchIntent = { kind: target ?? 'video' }
  if (!target) return searchIndexers(deps, { query, searchType: 'search', intent }, failedSources)
  const search = {
    music: { searchType: 'audiosearch' as const, categories: [3000, 3040] },
    ebook: { searchType: 'booksearch' as const, categories: [7000, 7020] },
    audiobook: { searchType: 'audiosearch' as const, categories: [3030] },
  }[target]
  const results = await searchIndexers(deps, { query, ...search, intent }, failedSources)
  if (results.length > 0) return results
  return searchIndexers(deps, { query, searchType: search.searchType, broadFallback: true, intent }, failedSources)
}

// [spec: indexing/indexers/usenet-releases-shown]
function isListedRelease(item: IndexerSearchItem): boolean {
  return isDownloadableRelease(item) || isUsenetRelease(item)
}

function isListedShare(item: IndexerSearchItem): boolean {
  return isShareRelease(item) && Boolean(item.provider && item.downloadUrl)
}

export function isDownloadableRelease(item: IndexerSearchItem): boolean {
  if (releaseHttpLink(item)) return true
  const torrent = item.protocol === null || item.protocol.toLowerCase() === 'torrent'
  return torrent && Boolean(item.magnetUrl || item.downloadUrl)
}

function torrentHref(c: Context<AcquisitionEnv>, torrentId: string): string {
  return new URL(`/api/torrents/${encodeURIComponent(torrentId)}`, c.req.url).toString()
}

function indexerSearchError(c: Context<AcquisitionEnv>, error: unknown): Response {
  const found = searchProblem(error)
  if (!found) throw error
  return problem(c, found.status as 502 | 503, found.problemType, found.title, found.detail)
}

function searchProblem(error: unknown): Extract<ReleaseSearchEvent, { type: 'problem' }> | null {
  const of = (status: number, problemType: string, title: string, detail: string) =>
    ({ type: 'problem', status, problemType, title, detail }) as const
  // [spec: requests/manual-share-search-unavailable]
  if (error instanceof ShareIndexersNotConfiguredError)
    return of(503, 'share-indexers-not-configured', 'No indexer serves shares', error.message)
  if (error instanceof IndexerNotConfiguredError)
    return of(503, 'indexer-not-configured', 'No indexer is configured', error.message)
  if (error instanceof IndexerSearchError)
    return of(502, 'indexer-search-failed', 'The indexers could not be searched', error.message)
  return null
}

export async function serializeTorrent(
  secret: string,
  userId: string,
  mediaKey: string,
  item: IndexerSearchItem,
  target: DownloadSearchTarget | undefined,
  view: 'compact' | 'full',
  options: {
    includeResourceRef?: boolean
    selfHref?: (torrentId: string) => string
    expiresAt?: string
    fake?: ProbableFake
  } = {},
): Promise<Torrent | ReleaseFull> {
  const normalized = target ? { ...item, downloadTarget: target } : item
  const issued = isShareRelease(item)
    ? { torrentId: await shareReleaseId(secret, userId, item), sourceType: 'share' as const }
    : isUsenetRelease(item)
      ? { torrentId: await shareReleaseId(secret, userId, item), sourceType: 'usenet' as const }
      : await issueTorrentResourceRef(secret, userId, mediaKey, normalized)
  const analysis = analyzeIndexerRelease(item)
  const resourceRef =
    options.includeResourceRef && 'resourceRef' in issued
      ? { resourceRef: issued.resourceRef, resourceRefExpiresAt: issued.resourceRefExpiresAt }
      : {}
  const compact: Torrent = {
    id: issued.torrentId,
    ...(mediaKey ? { mediaKey } : {}),
    ...(options.expiresAt ? { expiresAt: options.expiresAt } : {}),
    title: item.title,
    size: item.size,
    publishDate: item.publishDate,
    quality: {
      resolution: analysis.resolution.id,
      source: analysis.source.id,
      codec: analysis.codec,
      hdr: analysis.hdr,
      audio: analysis.audio,
      tier: analysis.source.tier,
      warnings: analysis.warnings,
    },
    availability: {
      tier:
        issued.sourceType === 'http' || issued.sourceType === 'share'
          ? 'direct'
          : issued.sourceType === 'usenet'
            ? 'unknown'
            : getReleaseAvailabilityTier(item.seeders),
    },
    links: { self: options.selfHref?.(issued.torrentId) ?? `/api/torrents/${issued.torrentId}` },
    ...resourceRef,
  }
  if (view === 'compact') return compact

  return {
    ...compact,
    indexer: item.indexer,
    origin: item.origin ?? null,
    downloadTarget: normalized.downloadTarget,
    fileName: item.fileName,
    seeders: item.seeders,
    leechers: item.leechers,
    files: item.files,
    sourceType: issued.sourceType,
    // [spec: requests/manual-share-page-link]
    ...(issued.sourceType === 'share' && item.provider && item.downloadUrl
      ? {
          provider: item.provider,
          providerName: item.providerName ?? null,
          shareUrl: item.downloadUrl,
          passcode: item.passcode ?? null,
        }
      : {}),
    // [spec: indexing/indexers/usenet-releases-shown]
    ...(issued.sourceType === 'usenet'
      ? { grabs: item.grabs ?? null, group: item.group ?? null, poster: item.poster ?? null }
      : {}),
    infoUrl: item.infoUrl,
    categories: item.categories,
    categoryIds: item.categoryIds,
    indexerFlags: item.indexerFlags,
    imdbId: item.imdbId,
    tmdbId: item.tmdbId,
    tvdbId: item.tvdbId,
    ...(item.track ? { track: item.track } : {}),
    ...(item.durationMs ? { durationMs: item.durationMs } : {}),
    ...(options.fake ? { probableFake: options.fake } : {}),
  }
}

function validAssociation(mediaKey: string | undefined, target: DownloadSearchTarget | undefined) {
  if (!mediaKey) return true
  const kind = musicRequestTarget(mediaKey) ? 'music' : getMediaKeyLibraryKind(mediaKey)
  if (kind === 'book') return target === 'ebook' || target === 'audiobook'
  if (kind === 'music') return target === 'music'
  return (kind === 'movie' || kind === 'tv') && target === undefined
}
