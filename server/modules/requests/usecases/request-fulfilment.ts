import type { Env } from '@server/env'
import { readEpisode } from '@server/kernel/domain/media-file'
import {
  MetadataBusyError,
  MetadataPendingError,
  ResourceConflictError,
  ResourceNotFoundError,
} from '@server/kernel/errors'
import type { SearchPages, SearchPlan, ShareIngestInput } from '@server/modules/acquisition'
import {
  assertStorageHasRoom,
  type DownloadRecord,
  DownloadStreamError,
  HTTP_RELEASE_REF_PREFIX,
  IndexerNotConfiguredError,
  IndexerSearchError,
  IngestMethodUnavailableError,
  ingestCapabilities,
  ingestShare,
  lookedUpShareSources,
  NoDownloaderSetUpError,
  pickTargetStorage,
  requestOfFiledTransfer,
  resolveTorrentLinkMagnet,
  ShareIndexersNotConfiguredError,
  ShareTransferError,
  ShareTransferPartialError,
  ShareTransferUnavailableError,
  StorageFullError,
  searchIndexersInPriority,
  startStreamingDownload,
  torrentDownloadUrl,
} from '@server/modules/acquisition'
import { bookCard, PROVIDERS, songItemKey } from '@server/modules/library'
import { assertProFeature } from '@server/modules/platform'
import { isBookMediaKey } from '@shared/book-address'
import { parseDownloadResourceType } from '@shared/download-metadata'
import {
  DEFAULT_FULFILMENT_RULES,
  type FulfilmentRules,
  type FulfilmentTarget,
  isShareRelease,
  RETRY_INTERVAL_MS,
  type RejectionSummary,
  type ReleasePick,
  rankReleases,
  releaseHttpLink,
  releaseMagnet,
  summarizeRejections,
} from '@shared/fulfilment-rules'
import { type IngestAction, type IngestCapabilities, rankForIngest, shareProviders } from '@shared/ingest-plan'
import { airMetaIdOf, parseTmdbMediaKey } from '@shared/media-key'
import type { IndexerSearchItem, WantedEpisodes } from '@shared/types/acquisition'
import type { FulfilmentMessage } from '@shared/types/requests'
import type { RequestRecord } from '../ports'
import type { Deps } from './deps'
import {
  type Found,
  type FulfilmentOutcome,
  type FulfilmentRun,
  kindOfRequest,
  type RequestView,
  type SearchOptions,
  type SeasonShares,
} from './kinds'
import { announceDownloadChanged } from './live-events'
import { notifyRequest, notifyRequestCompleted, notifyRequestEpisode } from './notifications'
import {
  approveRequest,
  describeRequest,
  enqueueRequest,
  type RequestActor,
  RequestStateConflictError,
  requestStage,
  requestWithdrawn,
} from './requests'

export type { FulfilmentOutcome } from './kinds'

export const DUE_BATCH = 20
const START_RETRY_MS = 3_600_000
const LOOKED_UP_SHARES_PER_SEARCH = 3
export const REFUSAL_PASSES_OVER_MS = 7 * 24 * 3_600_000
const ACTIVE_DOWNLOAD = new Set(['queued', 'submitting', 'submitted', 'submissionUnknown', 'running'])

export interface RequestFulfilmentMessage {
  type: 'request_fulfilment'
  requestId: string
  directSong?: true
  traceparent?: string
}

export async function getFulfilmentRules(deps: Deps): Promise<FulfilmentRules> {
  const saved = await deps.siteSettings.get('fulfilment_rules')
  return {
    automation: { ...DEFAULT_FULFILMENT_RULES.automation, ...saved?.automation },
    video: { ...DEFAULT_FULFILMENT_RULES.video, ...saved?.video },
    music: { ...DEFAULT_FULFILMENT_RULES.music, ...saved?.music },
    book: { ...DEFAULT_FULFILMENT_RULES.book, ...saved?.book },
  }
}

export async function saveFulfilmentRules(deps: Deps, rules: FulfilmentRules): Promise<FulfilmentRules> {
  if (rules.automation.upgrade && !(await getFulfilmentRules(deps)).automation.upgrade)
    await assertProFeature(deps, 'autoUpgrade')
  await deps.siteSettings.set('fulfilment_rules', rules, Date.now())
  return getFulfilmentRules(deps)
}

export async function scheduleFulfilment(deps: Deps, env: Env, requestId: string, directSong = false): Promise<void> {
  if (deps.requestFulfilmentQueue) {
    await deps.requestFulfilmentQueue.enqueue({ requestId, ...(directSong ? { directSong: true } : {}) })
    return
  }
  await fulfilRequest(deps, env, requestId)
}

export async function fulfilRequest(
  deps: Deps,
  env: Env,
  requestId: string,
  now = Date.now(),
): Promise<FulfilmentOutcome> {
  const found = await deps.requestsRepo.get(requestId)
  const undescribed = found?.asked && !found.itemId && (found.status === 'pending' || found.status === 'approved')
  const request = undescribed ? await describeRequest(deps, found, now) : found
  if (!request || (request.status !== 'approved' && request.status !== 'completed')) return { kind: 'skipped' }
  let active = request
  let run: FulfilmentRun | undefined
  try {
    const identified = await identifyLegacyBook(deps, active, now)
    if (!identified) return { kind: 'skipped' }
    active = identified
    run = await createRun(deps, env, active, now)
    const kind = kindOfRequest(deps.mediaKinds.request, active)
    if (active.status === 'completed') return await kind.followUp(run)
    if (await run.completeIfHeld()) return { kind: 'skipped' }
    return await kind.fulfil(run)
  } catch (error) {
    const failure = failureOf(error)
    if (failure && run) {
      const retryIn =
        failure.message === 'downloader-not-set-up' ? run.interval : Math.min(run.interval, START_RETRY_MS)
      return run.settle(failure, now + retryIn)
    }
    if (
      active.status === 'approved' &&
      !(error instanceof MetadataBusyError) &&
      !(error instanceof MetadataPendingError)
    ) {
      await deps.requestsRepo.setFulfilment(
        active.id,
        {
          fulfilment: 'failed',
          fulfilmentMessage: 'start-failed',
          lastSearchedAt: now,
          nextSearchAt: now + START_RETRY_MS,
        },
        now,
        active.updatedAt,
      )
    }
    throw error
  }
}

async function identifyLegacyBook(deps: Deps, request: RequestRecord, now: number): Promise<RequestRecord | null> {
  if (request.kind !== 'book' || !request.itemId || isBookMediaKey(request.mediaKey)) return request
  let details: Awaited<ReturnType<Deps['mediaKinds']['book']['library']['read']>>
  try {
    details = await deps.mediaKinds.book.library.read(deps, request.mediaKey)
  } catch (error) {
    if (error instanceof MetadataBusyError || error instanceof MetadataPendingError) {
      await deps.requestsRepo.setFulfilment(
        request.id,
        {
          fulfilment: request.fulfilment,
          fulfilmentMessage: request.fulfilmentMessage,
          lastSearchedAt: request.lastSearchedAt,
          nextSearchAt: now + error.retryAfterSeconds * 1000,
        },
        now,
      )
      await enqueueRequest(deps, { requestId: request.id, directSong: false }, error.retryAfterSeconds)
      return null
    }
    throw error
  }
  const airmetaId = airMetaIdOf(details.mediaKey, 'book')
  if (!airmetaId) throw new Error(`Invalid AirMeta book: ${details.mediaKey}`)
  const own =
    request.itemType === 'AudioBook'
      ? { type: 'AudioBook' as const, provider: `${PROVIDERS.airmetaBook}-audiobook`, externalId: airmetaId }
      : { type: 'Book' as const, provider: PROVIDERS.airmetaBook, externalId: airmetaId }
  await deps.libraryCatalog.addExternalIds(request.itemId, [{ provider: own.provider, externalId: own.externalId }])
  const owner = await deps.libraryCatalog.find(own)
  if (owner && owner !== request.itemId) {
    const withdrawn = await deps.requestsRepo.moveItem(request.itemId, owner, now)
    for (const id of withdrawn) await deps.events.publish(requestWithdrawn({ requestId: id }))
    return deps.requestsRepo.get(request.id)
  }
  await deps.libraryCatalog.refreshCard(own, bookCard(details))
  return deps.requestsRepo.get(request.id)
}

// [spec: requests/resumes-with-downloader]
export async function resumeRequestsWithoutDownloader(deps: Deps, now = Date.now()): Promise<void> {
  const resumed = await deps.requestsRepo.resumeFulfilment('downloader-not-set-up', now, now + START_RETRY_MS)
  for (const request of resumed) await enqueueRequest(deps, request)
}

export async function fulfilDueRequests(deps: Deps, env: Env, now = Date.now()): Promise<void> {
  for (const request of await deps.requestsRepo.listDue(now, DUE_BATCH)) {
    try {
      await fulfilRequest(deps, env, request.id, now)
    } catch (error) {
      console.error(
        JSON.stringify({
          event: 'request.fulfilment.failed',
          requestId: request.id,
          errorClass: error instanceof Error ? error.name : 'UnknownError',
          message: error instanceof Error ? error.message : String(error),
        }),
      )
      if (request.status === 'approved' && (!(error instanceof MetadataBusyError) || request.sourceTrackId)) continue
      await deps.requestsRepo.setFulfilment(
        request.id,
        {
          fulfilment: request.fulfilment ?? 'failed',
          fulfilmentMessage: request.fulfilmentMessage ?? 'start-failed',
          lastSearchedAt: now,
          nextSearchAt: now + START_RETRY_MS,
        },
        now,
        request.updatedAt,
      )
    }
  }
}

export async function settleRequestForDownload(
  deps: Deps,
  download: { requestId: string | null; releaseTitle: string | null },
): Promise<void> {
  if (!download.requestId) return
  const request = await deps.requestsRepo.get(download.requestId)
  if (!request) return
  return settleDownload(deps, request, download.releaseTitle)
}

async function settleDownload(deps: Deps, request: RequestRecord, releaseTitle: string | null): Promise<void> {
  const now = Date.now()
  const run = await createView(deps, request, now)
  if (request.status === 'approved') {
    if (await run.completeIfHeld()) return
    if (request.itemType === 'Audio' && request.sourceTrackId) return
    await run.note({
      fulfilment: request.fulfilment,
      fulfilmentMessage: request.fulfilmentMessage,
      fulfilmentDetail: request.fulfilmentDetail,
      lastSearchedAt: request.lastSearchedAt,
      nextSearchAt: now,
      nextAirDate: request.nextAirDate,
    })
    await notifyRequestEpisode(deps, request, releaseTitle)
    return
  }
  if (request.status === 'completed') {
    await run.note({
      fulfilment: null,
      fulfilmentMessage: null,
      lastSearchedAt: request.lastSearchedAt,
      nextSearchAt: await kindOfRequest(deps.mediaKinds.request, request).followUpAt(run),
    })
  }
}

const SOURCE_REFUSED = /\bhttp source returned (?:403|404|409|451)\b/
const SOURCE_PASSING = /\bhttp source returned (?:410|502|503)\b/
const RETRY_AFTER = /\bretry after (\d+)s\b/i
const BROKEN_STREAM = /(?:stream error|INTERNAL_ERROR|GOAWAY|connection reset|unexpected EOF)/i
const TORRENT_STALLED = /\btorrent stalled\b/
const BTIH = /xt=urn:btih:([0-9a-f]{40})/i

// [spec: indexing/releases/http-release-refused]
function refusedRelease(error: string | null): boolean {
  return error !== null && (error.includes('/problems/no-matching-files') || SOURCE_REFUSED.test(error))
}

// [spec: indexing/releases/stalled-release-passed-over]
function stalledTorrent(error: string | null): boolean {
  return error !== null && TORRENT_STALLED.test(error)
}

// [spec: indexing/releases/stalled-release-passed-over] [spec: indexing/releases/refused-video-release-passed-over]
// [spec: indexing/releases/refusal-expires]
function passedOver(download: DownloadRecord, now: number): boolean {
  return (
    download.status === 'failed' &&
    (stalledTorrent(download.error) || refusedRelease(download.error)) &&
    now - Date.parse(download.updatedAt) < REFUSAL_PASSES_OVER_MS
  )
}

function downloadIdentity(download: DownloadRecord): string | null {
  if (download.infoHash) return download.infoHash.toLowerCase()
  const { resourceRef } = download
  if (resourceRef.startsWith(HTTP_RELEASE_REF_PREFIX)) return resourceRef.slice(HTTP_RELEASE_REF_PREFIX.length)
  const hash = BTIH.exec(download.spec.uri ?? '')?.[1] ?? BTIH.exec(resourceRef)?.[1]
  return hash ? hash.toLowerCase() : null
}

// [spec: indexing/releases/http-release-passing-failure]
function passingFailure(error: string, download: DownloadRecord | null): boolean {
  if (SOURCE_PASSING.test(error)) return true
  return (
    download?.resourceRef.startsWith(HTTP_RELEASE_REF_PREFIX) === true &&
    error.startsWith('download: ') &&
    BROKEN_STREAM.test(error)
  )
}

function retryAfterMs(error: string): number | null {
  const match = RETRY_AFTER.exec(error)
  if (!match) return null
  const seconds = Number(match[1])
  return Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : null
}

export async function retryRefusedDownload(
  deps: Deps,
  download: { downloadId: string; requestId: string | null; error: string | null },
): Promise<void> {
  if (!download.requestId || !download.error) return
  const request = await deps.requestsRepo.get(download.requestId)
  if (
    request?.downloadId !== download.downloadId ||
    request.download?.status !== 'failed' ||
    request.nextSearchAt !== null
  )
    return
  if (refusedRelease(download.error) || stalledTorrent(download.error)) {
    await settleDownload(deps, request, null)
    return
  }
  const record = await deps.downloadsRepo.findById(download.downloadId)
  if (!passingFailure(download.error, record)) return
  await rescheduleFailedDownload(deps, request, download.error)
}

// [spec: indexing/releases/http-release-passing-failure]
async function rescheduleFailedDownload(deps: Deps, request: RequestRecord, error: string): Promise<void> {
  const now = Date.now()
  const rules = await getFulfilmentRules(deps)
  const interval = RETRY_INTERVAL_MS[rules.automation.retryEvery]
  const retry = retryAfterMs(error)
  const nextSearchAt = now + (retry !== null ? Math.min(retry, interval) : interval)
  await deps.requestsRepo.setFulfilment(
    request.id,
    {
      fulfilment: request.fulfilment,
      fulfilmentMessage: request.fulfilmentMessage,
      fulfilmentDetail: request.fulfilmentDetail,
      lastSearchedAt: request.lastSearchedAt,
      nextSearchAt,
      nextAirDate: request.nextAirDate,
    },
    now,
  )
}

export async function reopenRequestOfRemovedFile(deps: Deps, removed: { itemId: string }): Promise<void> {
  const now = Date.now()
  for (const request of await deps.requestsRepo.completedForItem(removed.itemId)) {
    if (!request.itemId) continue
    const kind = kindOfRequest(deps.mediaKinds.request, request)
    const [held] = await deps.libraryCatalog.holdsItems([request.itemId])
    const also = kind.alsoCompletedBy(request)
    if (held || (also.length > 0 && (await deps.libraryCatalog.holds(also)).some(Boolean))) {
      if (
        request.itemType === 'Book' &&
        request.nextSearchAt === null &&
        !ACTIVE_DOWNLOAD.has(request.download?.status ?? '')
      ) {
        await settleDownload(deps, request, null)
      }
      continue
    }
    if (await deps.requestsRepo.findOpen(request.itemId)) continue
    if (!(await deps.requestsRepo.transition(request.id, 'completed', { status: 'approved' }, now))) continue
    await deps.requestsRepo.setFulfilment(
      request.id,
      { fulfilment: null, fulfilmentMessage: null, lastSearchedAt: null, nextSearchAt: now },
      now,
    )
  }
}

export async function completeRequestOfFiledFile(deps: Deps, filed: { downloadId: string | null }): Promise<void> {
  if (!filed.downloadId) return
  const download = await deps.downloadsRepo.findById(filed.downloadId)
  if (download?.status !== 'completed') return
  let completed = false
  if (download.requestId) {
    const request = await deps.requestsRepo.get(download.requestId)
    if (request?.status === 'approved') {
      const run = await createView(deps, request, Date.now())
      completed = await run.completeIfHeld()
    }
  }
  if (!completed) await announceDownloadChanged(deps, download.id)
}

// [spec: requests/share-transfer-resumes]
export async function completeRequestOfTransferredFile(
  deps: Deps,
  filed: { downloadId: string | null },
): Promise<void> {
  if (!filed.downloadId) return
  const requestId = await requestOfFiledTransfer(deps, filed.downloadId)
  if (!requestId) return
  const request = await deps.requestsRepo.get(requestId)
  if (request?.status !== 'approved') return
  const run = await createView(deps, request, Date.now())
  await run.completeIfHeld()
}

export async function retryFulfilment(
  deps: Deps,
  env: Env,
  actor: RequestActor,
  requestId: string,
): Promise<RequestRecord> {
  const request = await liveRequest(deps, requestId)
  if (!actor.isAdmin && request.requestedByUserId !== actor.userId)
    throw new ResourceNotFoundError('Request not found.')
  if (request.status !== 'approved') throw new RequestStateConflictError('Only an approved request can be retried.')
  if (request.download && ACTIVE_DOWNLOAD.has(request.download.status)) {
    throw new RequestStateConflictError('The request is already downloading.')
  }
  await deps.requestsRepo.setFulfilment(
    request.id,
    { fulfilment: null, fulfilmentMessage: null, lastSearchedAt: request.lastSearchedAt, nextSearchAt: null },
    Date.now(),
  )
  await scheduleFulfilment(deps, env, request.id, request.sourceTrackId !== undefined)
  return liveRequest(deps, requestId)
}

// [spec: requests/approval-fulfils] [spec: requests/reapproval-searches-now]
export async function approveAndFulfil(
  deps: Deps,
  env: Env,
  actor: RequestActor,
  requestId: string,
): Promise<RequestRecord> {
  const approved = await approveRequest(deps, actor, requestId)
  if (requestStage(approved) === 'downloading') return approved
  return retryFulfilment(deps, env, actor, approved.id)
}

async function createView(deps: Deps, request: RequestRecord, now: number): Promise<RequestView & { forget(): void }> {
  const rules = await getFulfilmentRules(deps)
  const kind = kindOfRequest(deps.mediaKinds.request, request)
  let downloads: DownloadRecord[] | null = null
  const view: RequestView = {
    deps,
    request,
    rules,
    now,
    interval: RETRY_INTERVAL_MS[rules.automation.retryEvery],
    async downloads() {
      downloads ??= await deps.downloadsRepo.listForRequest(request.id)
      return downloads
    },
    note: (patch) => deps.requestsRepo.setFulfilment(request.id, patch, now),
    async completeIfHeld() {
      const source = request.sourceTrackId ? await deps.songsRepo.get(request.sourceTrackId) : null
      const songId = source && airMetaIdOf(source.mediaKey, 'song')
      const catalogItem = songId ? await deps.libraryCatalog.find(songItemKey(songId)) : null
      const itemId = catalogItem ?? request.itemId
      if (!itemId) return false
      const [held] = await deps.libraryCatalog.holdsItems([itemId])
      const also = kind.alsoCompletedBy(request)
      if (!held && !(also.length > 0 && (await deps.libraryCatalog.holds(also)).some(Boolean))) return false
      return view.complete(itemId)
    },
    async complete(itemId = request.itemId) {
      const completed = await deps.requestsRepo.transition(
        request.id,
        'approved',
        { status: 'completed', ...(itemId && itemId !== request.itemId ? { itemId } : {}) },
        now,
      )
      if (!completed) return false
      await deps.requestsRepo.setFulfilment(
        request.id,
        {
          fulfilment: null,
          fulfilmentMessage: null,
          lastSearchedAt: now,
          nextSearchAt: await kind.followUpAt({ ...view, request: completed }),
          nextAirDate: null,
        },
        now,
      )
      await notifyRequestCompleted(deps, completed)
      return true
    },
  }
  return {
    ...view,
    forget() {
      downloads = null
    },
  }
}

async function createRun(deps: Deps, env: Env, request: RequestRecord, now: number): Promise<FulfilmentRun> {
  const view = await createView(deps, request, now)
  const { rules } = view
  const refused = new Set(
    (await view.downloads()).flatMap((download) => {
      const identity = passedOver(download, now) ? downloadIdentity(download) : null
      return identity ? [identity] : []
    }),
  )
  const candidates = (releases: IndexerSearchItem[]) =>
    refused.size === 0 ? releases : releases.filter((release) => !refused.has(rejectionIdentity(release)))
  // [spec: requests/season-search-once]
  const pages: SearchPages = new Map()
  // [spec: requests/ingest-action-table] [spec: requests/cross-disk-instant]
  type TransferSupport = {
    storage: Awaited<ReturnType<typeof pickTargetStorage>>
    capabilities: IngestCapabilities | null
    lookedUpSources: ReadonlySet<string>
  }
  let transferSupport: Promise<TransferSupport> | null = null
  const resolveTransferSupport = (): Promise<TransferSupport> =>
    (transferSupport ??= (async () => {
      const resourceType = parseTmdbMediaKey(request.mediaKey)?.kind ?? null
      const storage = await pickTargetStorage(deps, env, resourceType)
      return {
        storage,
        capabilities: storage ? await ingestCapabilities(deps, storage) : null,
        lookedUpSources: new Set(storage ? await lookedUpShareSources(deps, storage) : []),
      }
    })())
  const ingest = async (
    release: IndexerSearchItem,
    indexerId: string | null,
    options: Pick<ShareIngestInput, 'episodes'> = {},
  ) => {
    const { storage } = await resolveTransferSupport()
    if (!storage) throw new ResourceConflictError('An enabled storage is required to bring a share in.')
    view.forget()
    return ingestShare(deps, env, {
      release,
      storage,
      mediaKey: request.mediaKey,
      requestId: request.id,
      indexerId,
      ...options,
    })
  }
  const torrentSearch = async (plan: SearchPlan, narrowed: FulfilmentRules, packs = true): Promise<Found> => {
    const resolved = new Map<string, Awaited<ReturnType<typeof resolveTorrentLinkMagnet>>>()
    // [spec: requests/season-pack-waits]
    const fetchable = (releases: IndexerSearchItem[]) =>
      packs ? candidates(releases) : candidates(releases).filter((release) => readEpisode(release.title) !== null)
    const torrent = await searchIndexersInPriority(
      deps,
      plan.inputs,
      async (releases) => {
        const torrentLinks = new Map<IndexerSearchItem, string>()
        const downloadable = fetchable(releases).filter((release) => {
          if (releaseMagnet(release) || releaseHttpLink(release)) return true
          const link = torrentDownloadUrl(release)
          if (!link) return false
          torrentLinks.set(release, link)
          return true
        })
        for (const pick of rankReleases(narrowed, plan.target, downloadable, { downloadable: true })) {
          const link = torrentLinks.get(pick.release)
          if (!link) return pick
          if (!resolved.has(link)) {
            const magnet = await resolveTorrentLinkMagnet(deps, link).catch(() => null)
            resolved.set(link, magnet)
            if (!magnet) {
              console.info(
                JSON.stringify({
                  event: 'request.fulfilment.release-rejected',
                  requestId: request.id,
                  title: pick.release.title,
                  reason: 'torrent-link-unresolved',
                }),
              )
            }
          }
          const magnet = resolved.get(link)
          if (magnet && !refused.has(magnet.infoHash)) return { ...pick, resolvedMagnet: magnet.uri }
        }
        return null
      },
      (choice) => choice.release,
      pages,
    )
    return {
      plan,
      transferable: [],
      crossDisk: [],
      normal: () => torrentSearch(plan, narrowed, packs),
      outcome: torrent,
    }
  }
  const findShares = async (
    plan: SearchPlan,
    narrowed: FulfilmentRules,
    enough: (shares: SeasonShares) => boolean = () => false,
  ) => {
    // [spec: requests/ingest-action-table] [spec: requests/cross-disk-instant]
    const { capabilities, lookedUpSources } = await resolveTransferSupport()
    // [spec: requests/share-search-scope]
    const providers = shareProviders(capabilities)
    if (providers.length === 0) return null
    const needsLookUp = ({ release }: ReleasePick) => lookedUpSources.has(release.provider ?? '')
    const sort = (releases: IndexerSearchItem[], origins: Map<IndexerSearchItem, string>): SeasonShares => {
      const usable = candidates(releases)
      // [spec: requests/manual-ingest-order]
      const ranked = rankForIngest(narrowed, plan.target, usable, capabilities, { downloadable: () => true })
      const tier = (action: IngestAction) =>
        ranked
          .filter((pick) => pick.action === action)
          .map(({ release, grade, browserPlayable }) => ({ release, grade, browserPlayable }))
      // [spec: downloads/hash-cache/shares/look-up-is-a-chance]
      let chances = 0
      const crossDisk = tier('instant').filter((pick) => !needsLookUp(pick) || ++chances <= LOOKED_UP_SHARES_PER_SEARCH)
      return { transferable: tier('transfer'), crossDisk, origins }
    }
    const certain = (shares: SeasonShares): SeasonShares => ({
      ...shares,
      crossDisk: shares.crossDisk.filter((pick) => !needsLookUp(pick)),
    })
    const share = await searchIndexersInPriority(
      deps,
      plan.inputs.map((input) => ({ ...input, protocol: 'cloudshare', providers })),
      (releases) => (enough(certain(sort(releases, new Map()))) ? true : null),
      undefined,
      pages,
    ).catch((error: unknown) => {
      // [spec: requests/manual-share-search-unavailable]
      if (!(error instanceof ShareIndexersNotConfiguredError)) {
        console.warn(
          JSON.stringify({
            event: 'request.fulfilment.share-search-failed',
            requestId: request.id,
            errorClass: error instanceof Error ? error.name : 'UnknownError',
          }),
        )
      }
      return null
    })
    const origins = share?.origins ?? new Map<IndexerSearchItem, string>()
    return { ...sort(share?.releases ?? [], origins), answered: share?.answered ?? false }
  }
  const search = async (
    plan: SearchPlan,
    narrowed: FulfilmentRules = rules,
    options: SearchOptions = {},
  ): Promise<Found> => {
    if (plan.target.kind !== 'movie') return torrentSearch(plan, narrowed, options.packs)
    // [spec: requests/movie-share-search-stops]
    const shares = await findShares(
      plan,
      narrowed,
      (found) => found.transferable.length > 0 || found.crossDisk.length > 0,
    )
    const shareReleases = shares ? [...shares.origins.keys()] : []
    const shareOrigins = shares?.origins ?? new Map<IndexerSearchItem, string>()
    const transferablePicks = (shares?.transferable ?? []).map((pick) => ({ ...pick, transfer: true as const }))
    const crossDiskPicks = (shares?.crossDisk ?? []).map((pick) => ({ ...pick, transfer: true as const }))
    if (transferablePicks.length === 0 && crossDiskPicks.length === 0) return torrentSearch(plan, narrowed)
    const firstPick = transferablePicks[0] ?? crossDiskPicks[0]
    // [spec: requests/share-falls-back]
    return {
      plan,
      transferable: transferablePicks,
      crossDisk: crossDiskPicks,
      normal: () => torrentSearch(plan, narrowed),
      outcome: {
        choice: null,
        indexerId: firstPick ? (shareOrigins.get(firstPick.release) ?? null) : null,
        releases: candidates(shareReleases),
        answered: shares?.answered ?? false,
        origins: shareOrigins,
      },
    }
  }
  const run: FulfilmentRun = {
    ...view,
    env,
    search,
    async find(plans) {
      const picked = (candidate: Found) =>
        candidate.outcome.choice || candidate.transferable.length > 0 || candidate.crossDisk.length > 0
      let found: Found | null = null
      for (const plan of plans) {
        const next = await search(plan)
        if (!found || picked(next) || !next.outcome.answered) found = next
        if (picked(next) || !next.outcome.answered) break
      }
      if (!found) throw new ResourceNotFoundError('Nothing to search for.')
      return found
    },
    async start(found, attempt, episodes) {
      const { choice } = found.outcome
      if (!choice) throw new ResourceConflictError('No release was found.')
      view.forget()
      return startRelease(
        deps,
        run,
        {
          release: choice.release,
          indexerId: found.outcome.indexerId,
          target: found.plan.target,
          fileAs: found.plan.fileAs,
          resolvedMagnet: choice.resolvedMagnet,
          ...(episodes ? { episodes } : {}),
        },
        attempt,
      )
    },
    // [spec: requests/season-share-episodes] [spec: requests/season-search-once]
    async seasonShares(plan, wanted) {
      const enough = (shares: SeasonShares) => {
        const covered = new Set<number>()
        for (const pick of [...shares.transferable, ...shares.crossDisk]) {
          const episode = readEpisode(pick.release.title)
          if (!episode) return true
          if (episode.seasonNumber === wanted.seasonNumber) covered.add(episode.episodeNumber)
        }
        return wanted.episodeNumbers.every((number) => covered.has(number))
      }
      const shares = await findShares(plan, rules, enough)
      if (!shares) return null
      const wants = (pick: ReleasePick) => {
        const episode = readEpisode(pick.release.title)
        return (
          !episode ||
          (episode.seasonNumber === wanted.seasonNumber && wanted.episodeNumbers.includes(episode.episodeNumber))
        )
      }
      return {
        ...shares,
        transferable: shares.transferable.filter(wants),
        crossDisk: shares.crossDisk.filter(wants),
      }
    },
    async transferEpisodes(pick, shares, episodes) {
      try {
        const result = await ingest(pick.release, shares.origins.get(pick.release) ?? null, { episodes })
        return result ? { transferId: result.transferId, episodeNumbers: result.episodeNumbers ?? [] } : null
      } catch (error) {
        if (
          error instanceof ShareTransferError ||
          error instanceof ShareTransferUnavailableError ||
          error instanceof ShareTransferPartialError ||
          error instanceof IngestMethodUnavailableError
        )
          return null
        throw error
      }
    },
    // [spec: requests/ingest-action-table] [spec: requests/cross-disk-instant]
    async bring(found) {
      const { choice } = found.outcome
      if (!choice || !isShareRelease(choice.release)) throw new ResourceConflictError('No share was found.')
      const result = await ingest(choice.release, found.outcome.indexerId)
      return result ? { transferId: result.transferId } : null
    },
    async take(found) {
      // [spec: requests/ingest-action-table]
      for (const pick of [...found.transferable, ...found.crossDisk]) {
        let brought: { transferId: string } | null
        try {
          brought = await run.bring({
            ...found,
            outcome: { ...found.outcome, choice: pick, indexerId: found.outcome.origins.get(pick.release) ?? null },
          })
        } catch (error: unknown) {
          if (error instanceof ShareTransferPartialError) {
            // [spec: requests/cross-disk-instant-partial-miss]
            return run.settle({ kind: 'waiting', message: 'share-incomplete' }, now + run.interval)
          }
          if (
            error instanceof ShareTransferError ||
            error instanceof ShareTransferUnavailableError ||
            error instanceof IngestMethodUnavailableError
          )
            continue
          throw error
        }
        if (!brought) continue
        await run.note({ fulfilment: null, fulfilmentMessage: null, lastSearchedAt: now, nextSearchAt: null })
        await run.completeIfHeld()
        return { kind: 'started', downloadIds: [], transferIds: [brought.transferId] }
      }
      // [spec: requests/share-falls-back]
      if ((found.transferable.length > 0 || found.crossDisk.length > 0) && found.normal) found = await found.normal()
      for (;;) {
        const { outcome, plan } = found
        if (!outcome.choice) {
          const message: FulfilmentMessage = !outcome.answered
            ? 'indexers-unreachable'
            : plan.unreleased
              ? 'not-released'
              : 'no-release'
          const detail =
            message === 'no-release'
              ? summarizeRejections(rules, plan.target, outcome.releases, {
                  downloadable: (release) => torrentDownloadUrl(release) !== null,
                })
              : null
          return run.settle({ kind: 'waiting', message }, now + run.interval, detail)
        }
        const download = await run.start(found, `${now}`)
        await run.note({ fulfilment: null, fulfilmentMessage: null, lastSearchedAt: now, nextSearchAt: null })
        return { kind: 'started', downloadIds: [download.id] }
      }
    },
    settle: (outcome, nextSearchAt, detail = null) => settle(deps, request, now, outcome, nextSearchAt, detail),
  }
  return run
}

async function startRelease(
  deps: Deps,
  run: FulfilmentRun,
  pick: {
    release: IndexerSearchItem
    indexerId: string | null
    target: FulfilmentTarget | null
    fileAs?: SearchPlan['fileAs']
    resolvedMagnet?: string
    episodes?: WantedEpisodes
  },
  attempt: string,
): Promise<DownloadRecord> {
  const { env, request } = run
  const magnet = pick.resolvedMagnet ?? releaseMagnet(pick.release)?.uri
  const link = magnet ? null : releaseHttpLink(pick.release)
  if (!magnet && !link) throw new ResourceConflictError('The release has no magnet link.')
  const category = kindOfRequest(deps.mediaKinds.request, request).downloadCategory(
    request,
    pick.release.title,
    pick.target,
  )
  const mediaKey = pick.fileAs?.mediaKey ?? request.mediaKey
  const resourceType =
    parseDownloadResourceType(category) ?? (mediaKey ? (parseTmdbMediaKey(mediaKey)?.kind ?? null) : null)
  const targetStorage = await pickTargetStorage(deps, env, resourceType)
  if (targetStorage) await assertStorageHasRoom(deps, env, targetStorage, pick.release.size)
  return startStreamingDownload(
    deps,
    env,
    { userId: request.requestedByUserId, isAdmin: false },
    `request:${request.id}:${attempt}`,
    {
      ...(magnet ? { magnet } : {}),
      ...(pick.resolvedMagnet ? { hideMagnetParameters: true } : {}),
      ...(link ? { http: { url: link, releaseId: pick.release.id } } : {}),
      title: pick.release.title,
      mediaKey,
      ...(pick.fileAs ? { songKey: pick.fileAs.songKey } : {}),
      requestId: request.id,
      forUserId: request.requestedByUserId,
      indexerId: pick.indexerId,
      ...(category ? { category } : {}),
      ...(pick.episodes ? { episodes: pick.episodes } : {}),
    },
  )
}

function rejectionIdentity(release: IndexerSearchItem): string {
  return releaseMagnet(release)?.infoHash ?? release.id
}

async function settle(
  deps: Deps,
  request: RequestRecord,
  now: number,
  outcome: { kind: 'waiting' | 'failed'; message: FulfilmentMessage },
  nextSearchAt: number | null,
  detail: RejectionSummary | null = null,
): Promise<FulfilmentOutcome> {
  const before = request.fulfilmentMessage
  await deps.requestsRepo.setFulfilment(
    request.id,
    {
      fulfilment: outcome.kind,
      fulfilmentMessage: outcome.message,
      fulfilmentDetail: detail,
      lastSearchedAt: now,
      nextSearchAt,
    },
    now,
  )
  if (needsHand(outcome) && before !== outcome.message) {
    const current = await deps.requestsRepo.get(request.id)
    if (current?.status === 'approved') await notifyRequest(deps, 'fulfilment-failed', current)
  }
  return outcome
}

function needsHand(outcome: { kind: 'waiting' | 'failed'; message: FulfilmentMessage }): boolean {
  return outcome.kind === 'failed' || outcome.message === 'no-release' || outcome.message === 'share-incomplete'
}

function failureOf(error: unknown): { kind: 'failed'; message: FulfilmentMessage } | null {
  if (error instanceof NoDownloaderSetUpError) return { kind: 'failed', message: 'downloader-not-set-up' }
  if (error instanceof StorageFullError) return { kind: 'failed', message: 'storage-full' }
  if (error instanceof IndexerNotConfiguredError) return { kind: 'failed', message: 'no-indexer' }
  if (error instanceof DownloadStreamError) {
    return { kind: 'failed', message: error.reason === 'agent-offline' ? 'no-downloader' : 'start-failed' }
  }
  if (error instanceof ResourceConflictError) {
    return { kind: 'failed', message: /storage/i.test(error.message) ? 'no-storage' : 'start-failed' }
  }
  if (error instanceof IndexerSearchError) return { kind: 'failed', message: 'indexers-unreachable' }
  return null
}

async function liveRequest(deps: Deps, requestId: string): Promise<RequestRecord> {
  const request = await deps.requestsRepo.get(requestId)
  if (!request) throw new ResourceNotFoundError('Request not found.')
  return request
}
