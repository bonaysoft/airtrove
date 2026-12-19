import type { Env } from '@server/env'
import { readEpisode } from '@server/kernel/domain/media-file'
import {
  MetadataBusyError,
  MetadataPendingError,
  ResourceConflictError,
  ResourceNotFoundError,
} from '@server/kernel/errors'
import type { SearchPages, SearchPlan } from '@server/modules/acquisition'
import {
  type DownloadRecord,
  DownloadStreamError,
  HTTP_RELEASE_REF_PREFIX,
  IndexerNotConfiguredError,
  IndexerSearchError,
  instantTransferShare,
  pickTargetStorage,
  resolveTorrentLinkMagnet,
  ShareDownloadUnavailableError,
  ShareTransferError,
  ShareTransferPartialError,
  ShareTransferUnavailableError,
  searchIndexersInPriority,
  startShareDownload,
  startStreamingDownload,
  torrentDownloadUrl,
  transferShareRelease,
} from '@server/modules/acquisition'
import { bookCard, PROVIDERS, songItemKey } from '@server/modules/library'
import { assertProFeature } from '@server/modules/platform'
import { isBookMediaKey } from '@shared/book-address'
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
import { airMetaIdOf, parseTmdbMediaKey } from '@shared/media-key'
import type { IndexerSearchItem, WantedEpisodes } from '@shared/types/acquisition'
import type { FulfilmentMessage } from '@shared/types/requests'
import type { StorageKind } from '@shared/types/storage'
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
import { notifyRequest, notifyRequestCompleted, notifyRequestEpisode } from './notifications'
import {
  describeRequest,
  enqueueRequest,
  type RequestActor,
  RequestStateConflictError,
  requestWithdrawn,
} from './requests'

export type { FulfilmentOutcome } from './kinds'

export const DUE_BATCH = 20
const START_RETRY_MS = 3_600_000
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
    if (failure && run) return run.settle(failure, now + Math.min(run.interval, START_RETRY_MS))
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

// [spec: indexing/http-release-refused]
function refusedRelease(error: string | null): boolean {
  return error !== null && (error.includes('/problems/no-matching-files') || SOURCE_REFUSED.test(error))
}

// [spec: indexing/stalled-release-passed-over]
function stalledTorrent(error: string | null): boolean {
  return error !== null && TORRENT_STALLED.test(error)
}

// [spec: indexing/stalled-release-passed-over]
function passedOver(request: RequestRecord, download: DownloadRecord): boolean {
  if (download.status !== 'failed') return false
  if (stalledTorrent(download.error)) return true
  if (!refusedRelease(download.error)) return false
  // [spec: requests/share-downloads]
  if (download.spec?.shareSource) return true
  return request.kind === 'book' || request.kind === 'music'
}

function downloadIdentity(download: DownloadRecord): string | null {
  if (download.infoHash) return download.infoHash.toLowerCase()
  const { resourceRef } = download
  if (resourceRef.startsWith(HTTP_RELEASE_REF_PREFIX)) return resourceRef.slice(HTTP_RELEASE_REF_PREFIX.length)
  const hash = BTIH.exec(download.spec.uri ?? '')?.[1] ?? BTIH.exec(resourceRef)?.[1]
  return hash ? hash.toLowerCase() : null
}

// [spec: indexing/http-release-passing-failure]
function passingFailure(error: string, download: DownloadRecord | null): boolean {
  if (SOURCE_PASSING.test(error)) return true
  return (
    download !== null &&
    download.resourceRef.startsWith(HTTP_RELEASE_REF_PREFIX) &&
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

// [spec: indexing/http-release-passing-failure]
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
  if (download?.status !== 'completed' || !download.requestId) return
  const request = await deps.requestsRepo.get(download.requestId)
  if (request?.status !== 'approved') return
  const run = await createView(deps, request, Date.now())
  await run.completeIfHeld()
}

// [spec: requests/share-transfer-resumes]
export async function completeRequestOfTransferredFile(
  deps: Deps,
  filed: { downloadId: string | null },
): Promise<void> {
  if (!filed.downloadId || !deps.shareTransfersRepo) return
  const transfer = await deps.shareTransfersRepo.findById(filed.downloadId)
  if (!transfer || transfer.filedAt === null || !transfer.requestId) return
  const request = await deps.requestsRepo.get(transfer.requestId)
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
      const completed = await deps.requestsRepo.transition(
        request.id,
        'approved',
        { status: 'completed', ...(itemId === request.itemId ? {} : { itemId }) },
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
      const identity = passedOver(request, download) ? downloadIdentity(download) : null
      return identity ? [identity] : []
    }),
  )
  const candidates = (releases: IndexerSearchItem[]) =>
    refused.size === 0 ? releases : releases.filter((release) => !refused.has(rejectionIdentity(release)))
  // [spec: requests/season-search-once]
  const pages: SearchPages = new Map()
  // [spec: requests/share-outranks-torrent] [spec: requests/cross-disk-instant] [spec: requests/share-downloads]
  type TransferSupport = {
    storage: Awaited<ReturnType<typeof pickTargetStorage>>
    canTransferShares: boolean
    canInstant: boolean
    canDownloadShares: boolean
    sourceStorages: Map<string, string>
  }
  let transferSupport: Promise<TransferSupport> | null = null
  const resolveTransferSupport = (): Promise<TransferSupport> =>
    (transferSupport ??= (async () => {
      const resourceType = parseTmdbMediaKey(request.mediaKey)?.kind ?? null
      const storage = await pickTargetStorage(deps, env, resourceType)
      const gateway = storage ? deps.storageGateways?.[storage.kind] : undefined
      const canDownloadShares = Object.values(deps.storageGateways ?? {}).some((candidate) =>
        Boolean(candidate?.createShareDownloadRequest),
      )
      const sourceStorages = new Map<string, string>()
      if (storage) {
        for (const record of (await deps.storagesRepo?.listEnabled()) ?? []) {
          if (record.kind === storage.kind) continue
          if (deps.storageGateways?.[record.kind]?.listShareFiles) sourceStorages.set(record.kind, record.id)
        }
      }
      return {
        storage,
        canTransferShares: Boolean(gateway?.listShareFiles && gateway?.transferShare),
        canInstant: Boolean(gateway?.digests),
        canDownloadShares,
        sourceStorages,
      }
    })())
  const sameDiskShare = (release: IndexerSearchItem, support: TransferSupport | null) =>
    isShareRelease(release) &&
    support !== null &&
    support.storage !== null &&
    support.canTransferShares &&
    release.provider === support.storage.kind
  const crossDiskShare = (release: IndexerSearchItem, support: TransferSupport | null) =>
    isShareRelease(release) &&
    support !== null &&
    support.storage !== null &&
    support.canInstant &&
    release.provider !== undefined &&
    support.sourceStorages.has(release.provider)
  const shareDownloadable = (release: IndexerSearchItem): boolean => {
    if (!isShareRelease(release) || !release.provider) return false
    return Boolean(deps.storageGateways?.[release.provider as StorageKind]?.createShareDownloadRequest)
  }
  const torrentSearch = async (
    plan: SearchPlan,
    narrowed: FulfilmentRules,
    extraShares: IndexerSearchItem[] = [],
    shareOrigins = new Map<IndexerSearchItem, string>(),
    packs = true,
  ): Promise<Found> => {
    const resolved = new Map<string, Awaited<ReturnType<typeof resolveTorrentLinkMagnet>>>()
    // [spec: requests/season-pack-waits]
    const fetchable = (releases: IndexerSearchItem[]) =>
      packs ? candidates(releases) : candidates(releases).filter((release) => readEpisode(release.title) !== null)
    const torrent = await searchIndexersInPriority(
      deps,
      plan.mediaKind,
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
    const reSearch = () => torrentSearch(plan, narrowed, extraShares, shareOrigins, packs)
    if (extraShares.length === 0) {
      return { plan, transferable: [], crossDisk: [], normal: reSearch, outcome: torrent }
    }
    const downloadable = (release: IndexerSearchItem) =>
      shareDownloadable(release) ||
      releaseMagnet(release) !== null ||
      releaseHttpLink(release) !== null ||
      torrentDownloadUrl(release) !== null
    const winner = rankReleases(
      narrowed,
      plan.target,
      candidates([...(torrent.choice?.release ? [torrent.choice.release] : []), ...extraShares]),
      {
        downloadable,
      },
    )[0]
    if (!winner || winner.release === torrent.choice?.release) {
      return { plan, transferable: [], crossDisk: [], normal: reSearch, outcome: torrent }
    }
    return {
      plan,
      transferable: [],
      crossDisk: [],
      normal: reSearch,
      outcome: {
        choice: winner,
        indexerId: shareOrigins.get(winner.release) ?? null,
        releases: candidates([...torrent.releases, ...extraShares]),
        answered: torrent.answered || shareOrigins.size > 0,
        origins: shareOrigins,
      },
    }
  }
  const findShares = async (
    plan: SearchPlan,
    narrowed: FulfilmentRules,
    enough: (shares: SeasonShares) => boolean = () => false,
  ) => {
    // [spec: requests/share-outranks-torrent] [spec: requests/cross-disk-instant] [spec: requests/share-downloads]
    const support = await resolveTransferSupport()
    if (!support.canTransferShares && !support.canInstant && !support.canDownloadShares) return null
    const sort = (releases: IndexerSearchItem[], origins: Map<IndexerSearchItem, string>): SeasonShares => {
      const usable = candidates(releases)
      const rank = (keep: (release: IndexerSearchItem) => boolean) =>
        rankReleases(narrowed, plan.target, usable.filter(keep), { downloadable: () => true })
      return {
        transferable: support.canTransferShares ? rank((release) => sameDiskShare(release, support)) : [],
        crossDisk: support.canInstant ? rank((release) => crossDiskShare(release, support)) : [],
        readable: usable.filter(shareDownloadable),
        origins,
      }
    }
    const share = await searchIndexersInPriority(
      deps,
      plan.mediaKind,
      plan.inputs.map((input) => ({ ...input, protocol: 'cloudshare' })),
      (releases) => (enough(sort(releases, new Map())) ? true : null),
      undefined,
      pages,
    ).catch(() => null)
    const origins = share?.origins ?? new Map<IndexerSearchItem, string>()
    return { ...sort(share?.releases ?? [], origins), answered: share?.answered ?? false }
  }
  const search = async (
    plan: SearchPlan,
    narrowed: FulfilmentRules = rules,
    options: SearchOptions = {},
  ): Promise<Found> => {
    if (plan.target.kind !== 'movie') {
      return torrentSearch(plan, narrowed, options.shares, options.origins, options.packs)
    }
    const shares = await findShares(plan, narrowed)
    const shareReleases = shares ? [...shares.origins.keys()] : []
    const shareOrigins = shares?.origins ?? new Map<IndexerSearchItem, string>()
    const transferablePicks = (shares?.transferable ?? []).map((pick) => ({ ...pick, transfer: true as const }))
    const crossDiskPicks = (shares?.crossDisk ?? []).map((pick) => ({ ...pick, transfer: true as const }))
    const readableShares = shares?.readable ?? []
    if (transferablePicks.length === 0 && crossDiskPicks.length === 0)
      return torrentSearch(plan, narrowed, readableShares, shareOrigins)
    const firstPick = transferablePicks[0] ?? crossDiskPicks[0]
    // [spec: requests/share-falls-back]
    return {
      plan,
      transferable: transferablePicks,
      crossDisk: crossDiskPicks,
      normal: () => torrentSearch(plan, narrowed, readableShares, shareOrigins),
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
    async transferEpisodes(pick, route, shares, episodes) {
      const support = await resolveTransferSupport()
      if (!support.storage) throw new ResourceConflictError('An enabled storage is required to transfer a share.')
      const input = {
        requestId: request.id,
        indexerId: shares.origins.get(pick.release) ?? null,
        mediaKey: request.mediaKey,
        release: pick.release,
        targetStorageId: support.storage.id,
        episodes,
      }
      const sourceStorageId = pick.release.provider ? support.sourceStorages.get(pick.release.provider) : undefined
      view.forget()
      try {
        const result =
          route === 'same-disk'
            ? await transferShareRelease(deps, env.connectorCredentialsSecret, input)
            : sourceStorageId
              ? await instantTransferShare(deps, env.connectorCredentialsSecret, { ...input, sourceStorageId })
              : null
        return result ? { transferId: result.transferId, episodeNumbers: result.episodeNumbers ?? [] } : null
      } catch (error) {
        if (
          error instanceof ShareTransferError ||
          error instanceof ShareTransferUnavailableError ||
          error instanceof ShareTransferPartialError
        )
          return null
        throw error
      }
    },
    async transfer(found) {
      const { choice } = found.outcome
      if (!choice || !isShareRelease(choice.release)) throw new ResourceConflictError('No share was found.')
      const { storage } = await resolveTransferSupport()
      if (!storage) throw new ResourceConflictError('An enabled storage is required to transfer a share.')
      view.forget()
      return transferShareRelease(deps, env.connectorCredentialsSecret, {
        requestId: request.id,
        indexerId: found.outcome.indexerId,
        mediaKey: request.mediaKey,
        release: choice.release,
        targetStorageId: storage.id,
      })
    },
    // [spec: requests/cross-disk-instant]
    async instantTransfer(found) {
      const { choice } = found.outcome
      if (!choice || !isShareRelease(choice.release)) throw new ResourceConflictError('No share was found.')
      const support = await resolveTransferSupport()
      const provider = choice.release.provider
      const sourceStorageId = provider ? support.sourceStorages.get(provider) : undefined
      if (!support.storage || !sourceStorageId) {
        throw new ResourceConflictError('An enabled storage of the share provider is required to read it.')
      }
      view.forget()
      return instantTransferShare(deps, env.connectorCredentialsSecret, {
        requestId: request.id,
        indexerId: found.outcome.indexerId,
        mediaKey: request.mediaKey,
        release: choice.release,
        targetStorageId: support.storage.id,
        sourceStorageId,
      })
    },
    async take(found) {
      // [spec: requests/share-outranks-torrent]
      if (found.transferable.length > 0) {
        for (const pick of found.transferable) {
          const transferred = await run
            .transfer({
              ...found,
              outcome: { ...found.outcome, choice: pick, indexerId: found.outcome.origins.get(pick.release) ?? null },
            })
            .catch((error: unknown) => {
              if (error instanceof ShareTransferError || error instanceof ShareTransferUnavailableError) return null
              throw error
            })
          if (!transferred) continue
          await run.note({ fulfilment: null, fulfilmentMessage: null, lastSearchedAt: now, nextSearchAt: null })
          await run.completeIfHeld()
          return { kind: 'started', downloadIds: [], transferIds: [transferred.transferId] }
        }
      }
      // [spec: requests/cross-disk-instant]
      if (found.crossDisk.length > 0) {
        for (const pick of found.crossDisk) {
          let transferred: { transferId: string } | null
          try {
            transferred = await run.instantTransfer({
              ...found,
              outcome: { ...found.outcome, choice: pick, indexerId: found.outcome.origins.get(pick.release) ?? null },
            })
          } catch (error: unknown) {
            if (error instanceof ShareTransferPartialError) {
              // [spec: requests/cross-disk-instant-partial-miss]
              return run.settle({ kind: 'waiting', message: 'no-release' }, now + run.interval)
            }
            if (error instanceof ShareTransferError || error instanceof ShareTransferUnavailableError) continue
            throw error
          }
          if (!transferred) continue
          await run.note({ fulfilment: null, fulfilmentMessage: null, lastSearchedAt: now, nextSearchAt: null })
          await run.completeIfHeld()
          return { kind: 'started', downloadIds: [], transferIds: [transferred.transferId] }
        }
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
        try {
          const download = await run.start(found, `${now}`)
          await run.note({ fulfilment: null, fulfilmentMessage: null, lastSearchedAt: now, nextSearchAt: null })
          return { kind: 'started', downloadIds: [download.id] }
        } catch (error) {
          if (!(error instanceof ShareDownloadUnavailableError) || !found.normal) throw error
          // [spec: requests/share-downloads]
          refused.add(outcome.choice.release.id)
          found = await found.normal()
        }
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
  if (isShareRelease(pick.release)) {
    const category = kindOfRequest(deps.mediaKinds.request, request).downloadCategory(
      request,
      pick.release.title,
      pick.target,
    )
    return startShareDownload(deps, env, {
      requestId: request.id,
      requestedByUserId: request.requestedByUserId,
      indexerId: pick.indexerId,
      mediaKey: request.mediaKey,
      release: pick.release,
      ...(pick.fileAs ? { fileAs: pick.fileAs } : {}),
      ...(category ? { category } : {}),
      ...(pick.episodes ? { episodes: pick.episodes } : {}),
      attempt,
    })
  }
  const magnet = pick.resolvedMagnet ?? releaseMagnet(pick.release)?.uri
  const link = magnet ? null : releaseHttpLink(pick.release)
  if (!magnet && !link) throw new ResourceConflictError('The release has no magnet link.')
  const category = kindOfRequest(deps.mediaKinds.request, request).downloadCategory(
    request,
    pick.release.title,
    pick.target,
  )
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
      mediaKey: pick.fileAs?.mediaKey ?? request.mediaKey,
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
  return outcome.kind === 'failed' || outcome.message === 'no-release'
}

function failureOf(error: unknown): { kind: 'failed'; message: FulfilmentMessage } | null {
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
