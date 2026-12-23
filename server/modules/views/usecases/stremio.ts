import type { Env } from '@server/env'
import { generateUuidV7 } from '@server/kernel/domain/uuidv7'
import { ResourceConflictError, StaleWriteError } from '@server/kernel/errors'
import type { DownloadRecord, DownloadStatus } from '@server/modules/acquisition'
import {
  type DownloadStream,
  DownloadStreamError,
  hasDownloaderSetUp,
  listStreamableFiles,
  mayOpenDownload,
  openDownloadStream,
  resumeDownload,
  type StreamTiming,
  searchIndexersInPriority,
  startStreamingDownload,
  suspendDownload,
  type Viewer,
} from '@server/modules/acquisition'
import { type AppTokenRecord, hashSecret } from '@server/modules/identity'
import {
  deriveStremioToken,
  describeTitleSoon,
  issueStremioTicket,
  type LiveTicket,
  type PlayTicket,
} from '@server/modules/library'
import { resolveSourceTarget } from '@server/modules/metadata'
import { getFulfilmentRules } from '@server/modules/requests'
import { type HlsLink, openArchivedFile, openArchivedFilePart } from '@server/modules/storage'
import { rankReleases, releaseMagnet } from '@shared/fulfilment-rules'
import { buildTmdbMediaKey } from '@shared/media-key'
import { analyzeIndexerRelease } from '@shared/release-analysis'
import { HOSTED_DOWNLOADER_KIND, type IndexerSearchItem } from '@shared/types/acquisition'
import {
  parseStremioId,
  pickStreamFile,
  qualityLabel,
  releaseFitsTitle,
  type StremioTitleId,
  type TorrentFileEntry,
} from '../domain/stremio'
import type { Deps } from './deps'

export const LIVE_CANDIDATE_LIMIT = 5
const FILES_WAIT_MS = 60_000
const FILES_POLL_MS = 1_000

export const STREAM_QUEUED_RETRY_SECONDS = 10

const STREAM_KEY_PREFIX = 'stremio:'
const ACTIVE_STATUSES: readonly DownloadStatus[] = [
  'queued',
  'submitting',
  'submissionUnknown',
  'submitted',
  'running',
  'resuming',
]
const PAUSED_STATUSES: readonly DownloadStatus[] = ['pausing', 'paused']
const USABLE_STATUSES: readonly DownloadStatus[] = [...ACTIVE_STATUSES, 'completed']
const REUSABLE_STATUSES: readonly DownloadStatus[] = [...USABLE_STATUSES, ...PAUSED_STATUSES]
const SWITCHABLE_STATUSES: readonly DownloadStatus[] = ['queued', 'submitted', 'running', 'resuming']
const AWAITING_NODE_STATUSES: readonly DownloadStatus[] = [
  'queued',
  'submitting',
  'submissionUnknown',
  ...PAUSED_STATUSES,
]
const QUOTA_EXCEEDED_ERROR = 'quota_exceeded'

export class LiveStreamLimitError extends Error {
  constructor(
    readonly count: number,
    readonly limit: number,
  ) {
    super(
      `You already have ${count} ${count === 1 ? 'stream' : 'streams'} downloading, and the limit is ${limit}. Wait for one to finish, or cancel one in Downloads.`,
    )
    this.name = 'LiveStreamLimitError'
  }
}

export class StreamQueuedError extends Error {
  readonly retryAfterSeconds = STREAM_QUEUED_RETRY_SECONDS
  constructor() {
    super('The download waits for a downloader to start it. Try again shortly.')
    this.name = 'StreamQueuedError'
  }
}

export class StremioFileNotFoundError extends Error {
  constructor() {
    super('The release has no video file for this title.')
    this.name = 'StremioFileNotFoundError'
  }
}

export async function getStremioToken(deps: Deps, secret: string, userId: string): Promise<string> {
  const tokens = deps.appPasswordsRepo
  const existing = await tokens.getToken('stremio', userId)
  const record = existing ?? (await tokens.ensureToken('stremio', await newTokenRecord(secret, userId)))
  const token = await deriveStremioToken(secret, record.id)
  const secretHash = await hashSecret(token)
  if (secretHash !== record.secretHash) {
    await tokens.rehashToken(record.id, secretHash, Date.now())
  }
  return token
}

export async function resetStremioToken(
  deps: Deps,
  secret: string,
  userId: string,
): Promise<{ id: string; token: string }> {
  const record = await newTokenRecord(secret, userId)
  await deps.appPasswordsRepo.replaceToken('stremio', record)
  return { id: record.id, token: await deriveStremioToken(secret, record.id) }
}

export async function readStremioToken(deps: Deps, secret: string, userId: string, id: string): Promise<string | null> {
  const live = await deps.appPasswordsRepo.getToken('stremio', userId)
  return live?.id === id ? deriveStremioToken(secret, id) : null
}

export async function authenticateStremioToken(deps: Deps, token: string): Promise<string | null> {
  if (!/^[A-Za-z0-9_-]{20,100}$/.test(token)) return null
  return deps.appPasswordsRepo.findTokenUser('stremio', await hashSecret(token))
}

async function newTokenRecord(secret: string, userId: string): Promise<AppTokenRecord> {
  const now = Date.now()
  const id = generateUuidV7(now)
  return { id, userId, secretHash: await hashSecret(await deriveStremioToken(secret, id)), createdAt: now }
}

export interface StremioStream {
  name: string
  description: string
  url: string
  behaviorHints: { bingeGroup: string; notWebReady?: boolean; filename?: string; videoSize?: number }
}

export interface StreamLinks {
  play: string
  live: string
}

export async function listStremioStreams(
  deps: Deps,
  ticketSecret: string,
  input: { userId: string; type: string; id: string; links: StreamLinks },
): Promise<StremioStream[]> {
  const title = parseStremioId(input.type, input.id)
  if (!title) return []
  const cached = await cachedStreams(deps, ticketSecret, input.userId, title, input.links)
  // [spec: stremio/no-downloader]
  if (!deps.streamBuffer || !(await hasDownloaderSetUp(deps))) return cached.streams
  try {
    const live = await liveStreams(deps, ticketSecret, input.userId, title, input.links, cached.hashes)
    return [...cached.streams, ...live]
  } catch (error) {
    console.warn(
      JSON.stringify({
        event: 'stremio.live_streams.failed',
        errorClass: error instanceof Error ? error.name : 'UnknownError',
        message: error instanceof Error ? error.message : String(error),
      }),
    )
    return cached.streams
  }
}

async function cachedStreams(
  deps: Deps,
  ticketSecret: string,
  userId: string,
  title: StremioTitleId,
  links: StreamLinks,
): Promise<{ streams: StremioStream[]; hashes: string[] }> {
  const { items } = await deps.mediaFilesRepo.list({
    imdbId: title.imdbId,
    ...(title.type === 'series' ? { seasonNumber: title.season ?? 0, episodeNumber: title.episode ?? 0 } : {}),
    page: 1,
    pageSize: 20,
  })
  const files = items.filter((file) => file.mediaType === (title.type === 'movie' ? 'movie' : 'series'))
  const hashes = files.length > 0 ? ((await deps.downloadUploadsRepo?.infoHashesOf(files)) ?? []) : []
  const streams = await Promise.all(
    files.map(async (file) => {
      const ticket: Omit<PlayTicket, 'exp'> = {
        kind: 'play',
        userId,
        storageId: file.storageId,
        objectKey: file.objectKey,
      }
      return {
        name: `Airtrove\n⚡ 已缓存`,
        description: `⚡ 已缓存 · ${qualityLabel(file.quality)}\n${file.fileName}`,
        url: `${links.play}/${await issueStremioTicket(ticketSecret, ticket)}`,
        behaviorHints: {
          bingeGroup: `cached-${file.quality.resolution}`,
          ...(webReady(file.fileName) ? {} : { notWebReady: true }),
          filename: file.fileName,
          videoSize: file.sizeBytes,
        },
      }
    }),
  )
  return { streams, hashes }
}

async function liveStreams(
  deps: Deps,
  ticketSecret: string,
  userId: string,
  title: StremioTitleId,
  links: StreamLinks,
  cachedHashes: readonly string[],
): Promise<StremioStream[]> {
  const source = await resolveSourceTarget(deps, 'tmdb')
  const found = await deps.mediaProvider.findByImdbId(source, title.imdbId)
  if (!found || found.kind !== (title.type === 'movie' ? 'movie' : 'tv')) return []
  const mediaKey = buildTmdbMediaKey(found.kind, found.tmdbId)
  const viewer = await stremioViewer(deps, userId)
  const active = await activeDownloadStreams(deps, ticketSecret, viewer, title, mediaKey, found.title, links)
  const offered = new Set([...cachedHashes, ...active.hashes])

  const rules = await getFulfilmentRules(deps)
  const video = deps.mediaKinds.video
  await video.library.itemOf(deps, mediaKey)
  const plan = await video.acquisition.releasePlan(
    deps,
    { kind: found.kind, tmdbId: found.tmdbId, imdbId: title.imdbId },
    title.type === 'series' ? { seasonNumber: title.season, episodeNumber: title.episode } : {},
  )
  let ranked: ReturnType<typeof rankReleases> = []
  try {
    const outcome = await searchIndexersInPriority(deps, plan.inputs, (releases) => {
      const picks = rankReleases(rules, plan.target, releases)
      return picks.length > 0 ? picks : null
    })
    ranked = outcome.choice ?? []
  } catch (error) {
    if (active.streams.length === 0 && cachedHashes.length === 0) throw error
    console.warn(
      JSON.stringify({
        event: 'stremio.live_streams.search_failed',
        errorClass: error instanceof Error ? error.name : 'UnknownError',
        message: error instanceof Error ? error.message : String(error),
      }),
    )
  }

  const candidates = ranked
    .map(({ release }) => ({ release, magnet: releaseMagnet(release) }))
    .filter((candidate): candidate is { release: IndexerSearchItem; magnet: { uri: string; infoHash: string } } =>
      Boolean(candidate.magnet && !offered.has(candidate.magnet.infoHash)),
    )
    .slice(0, LIVE_CANDIDATE_LIMIT)

  const live = await Promise.all(
    candidates.map(async ({ release, magnet }) => {
      const ticket: Omit<LiveTicket, 'exp'> = {
        kind: 'live',
        userId,
        magnet: magnet.uri,
        infoHash: magnet.infoHash,
        mediaKey,
        title: release.title,
        season: title.season,
        episode: title.episode,
      }
      const analysis = analyzeIndexerRelease(release)
      const quality = qualityLabel({ resolution: analysis.resolution.id, source: analysis.source.id })
      const seeders = release.seeders === null ? '' : ` · 👤 ${release.seeders}`
      return {
        name: `Airtrove\n▶ 边下边播`,
        description: `▶ 边下边播 · ${quality}${seeders}\n${release.title}`,
        url: `${links.live}/${await issueStremioTicket(ticketSecret, ticket)}`,
        behaviorHints: { bingeGroup: `live-${analysis.resolution.id}`, notWebReady: true },
      }
    }),
  )
  return [...active.streams, ...live]
}

async function activeDownloadStreams(
  deps: Deps,
  ticketSecret: string,
  viewer: Viewer,
  title: StremioTitleId,
  mediaKey: string,
  foundTitle: string,
  links: StreamLinks,
): Promise<{ streams: StremioStream[]; hashes: string[] }> {
  const running = (await deps.downloadsRepo.listForMedia?.([mediaKey], ACTIVE_STATUSES)) ?? []
  const torrents = running.filter((download) => download.spec.sourceType !== 'http')
  if (torrents.length === 0) return { streams: [], hashes: [] }
  const requests = viewer.isAdmin
    ? []
    : ((await deps.requestsRepo?.listByDownloads(torrents.map((download) => download.id))) ?? [])
  const seen = new Set<string>()
  const playable = torrents.filter((download) => {
    const requesters = requests.filter((req) => req.downloadId === download.id).map((req) => req.requestedByUserId)
    if (!mayOpenDownload(viewer, download, requesters)) return false
    const label = download.spec.title ?? download.resultName ?? ''
    if (title.type === 'series' && label && !releaseFitsTitle(label, title)) return false
    const key = downloadInfoHash(download) ?? download.id
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })

  const hashes: string[] = []
  const streams = await Promise.all(
    playable.map(async (download) => {
      const label = download.spec.title ?? download.resultName ?? foundTitle
      const infoHash = downloadInfoHash(download) ?? ''
      if (infoHash) hashes.push(infoHash)
      const magnet =
        download.spec.sourceType === 'magnet'
          ? download.spec.uri
          : infoHash
            ? `magnet:?xt=urn:btih:${infoHash}`
            : download.resourceRef
      const ticket: Omit<LiveTicket, 'exp'> = {
        kind: 'live',
        userId: viewer.userId,
        downloadId: download.id,
        magnet,
        infoHash,
        mediaKey,
        title: label,
        season: title.season,
        episode: title.episode,
      }
      const analysis = analyzeIndexerRelease({
        title: label,
        fileName: download.resultName ?? null,
        categories: [],
        indexerFlags: [],
        seeders: null,
        publishDate: null,
        size: download.totalBytes,
        imdbId: null,
        tmdbId: null,
        tvdbId: null,
      })
      const quality = qualityLabel({ resolution: analysis.resolution.id, source: analysis.source.id })
      return {
        name: `Airtrove\n▶ 正在下载`,
        description: `▶ 正在下载 · ${quality}\n${label}`,
        url: `${links.live}/${await issueStremioTicket(ticketSecret, ticket)}`,
        behaviorHints: { bingeGroup: `live-${analysis.resolution.id}`, notWebReady: true },
      }
    }),
  )
  return { streams, hashes }
}

export function openCachedFile(
  deps: Deps,
  credentialsSecret: string,
  ticket: PlayTicket,
  input: { range?: string; method: 'GET' | 'HEAD'; hls?: HlsLink; path?: readonly number[] },
): Promise<DownloadStream> {
  const opening = {
    storageId: ticket.storageId,
    objectKey: ticket.objectKey,
    range: input.range,
    method: input.method,
    hls: input.hls,
  }
  if (input.path && input.hls) {
    return openArchivedFilePart(deps, credentialsSecret, { ...opening, path: input.path, hls: input.hls })
  }
  return openArchivedFile(deps, credentialsSecret, opening)
}

export async function openLiveStream(
  deps: Deps,
  env: Env,
  credentialsSecret: string,
  input: { ticket: LiveTicket; range?: string; method?: 'GET' | 'HEAD'; limit: number },
  timing: StreamTiming & { filesWaitMs?: number; filesPollMs?: number } = {},
): Promise<DownloadStream> {
  const { ticket } = input
  if (!deps.streamBuffer) {
    throw new DownloadStreamError('not-streamable', 'This instance plays a download only once it is stored.')
  }
  const viewer = await stremioViewer(deps, ticket.userId)
  const download = await streamDownload(deps, env, viewer, ticket, input.limit)
  await pauseOtherStreams(deps, ticket.userId, download)
  const file = await waitForFile(deps, env, viewer, download, ticket, timing)
  return openDownloadStream(
    deps,
    credentialsSecret,
    {
      viewer,
      downloadId: download.id,
      fileIdx: file.fileIdx,
      range: input.range,
      method: input.method,
    },
    timing,
  )
}

async function streamDownload(
  deps: Deps,
  env: Env,
  viewer: Viewer,
  ticket: LiveTicket,
  limit: number,
): Promise<DownloadRecord> {
  if (ticket.downloadId) {
    const existing =
      (await deps.downloadsRepo.findById?.(ticket.downloadId)) ??
      (await deps.downloadsRepo.get(ticket.userId, ticket.downloadId))
    if (existing && reusable(existing, ticket.userId)) return existing
  }
  const prefix = `${STREAM_KEY_PREFIX}${ticket.infoHash}:`
  const attempts = await deps.downloadsRepo.listByIdempotencyPrefix(ticket.userId, prefix)
  const usable = attempts.find((attempt) => REUSABLE_STATUSES.includes(attempt.status))
  if (usable) return usable
  if (ticket.infoHash) {
    const runningForMedia = (await deps.downloadsRepo.listForMedia?.([ticket.mediaKey], USABLE_STATUSES)) ?? []
    const matching = runningForMedia.find((candidate) => downloadInfoHash(candidate) === ticket.infoHash)
    if (matching) {
      const requests = viewer.isAdmin ? [] : ((await deps.requestsRepo?.listByDownloads([matching.id])) ?? [])
      const requesters = requests.map((req) => req.requestedByUserId)
      if (mayOpenDownload(viewer, matching, requesters)) return matching
    }
  }
  const active = await deps.downloadsRepo.listByIdempotencyPrefix(ticket.userId, STREAM_KEY_PREFIX, ACTIVE_STATUSES)
  const [only] = active
  const pickedHash = ticket.infoHash ? ticket.infoHash.toLowerCase() : null
  const switching = active.length === 1 && only !== undefined && switchesFrom(only, pickedHash)
  if (!switching && active.length >= limit) throw new LiveStreamLimitError(active.length, limit)
  describeTitleSoon(deps, ticket.mediaKey)
  return startStreamingDownload(
    deps,
    env,
    { userId: ticket.userId, isAdmin: viewer.isAdmin },
    `${prefix}${attempts.length + 1}`,
    { magnet: ticket.magnet, title: ticket.title, mediaKey: ticket.mediaKey },
  )
}

function reusable(download: DownloadRecord, userId: string): boolean {
  if (USABLE_STATUSES.includes(download.status)) return true
  return download.userId === userId && PAUSED_STATUSES.includes(download.status)
}

function switchesFrom(other: DownloadRecord, infoHash: string | null): boolean {
  if (!SWITCHABLE_STATUSES.includes(other.status)) return false
  return !(infoHash && downloadInfoHash(other) === infoHash)
}

async function pauseOtherStreams(deps: Deps, userId: string, playing: DownloadRecord): Promise<void> {
  const infoHash = downloadInfoHash(playing)
  const earlier = await deps.downloadsRepo.listByIdempotencyPrefix(userId, STREAM_KEY_PREFIX, SWITCHABLE_STATUSES)
  for (const other of earlier) {
    if (other.id === playing.id || !switchesFrom(other, infoHash)) continue
    try {
      await suspendDownload(deps, userId, other.id)
    } catch (error) {
      if (!(error instanceof ResourceConflictError || error instanceof StaleWriteError)) throw error
    }
  }
}

async function waitForFile(
  deps: Deps,
  env: Env,
  viewer: Viewer,
  download: DownloadRecord,
  ticket: LiveTicket,
  timing: { filesWaitMs?: number; filesPollMs?: number },
): Promise<TorrentFileEntry> {
  const deadline = Date.now() + (timing.filesWaitMs ?? FILES_WAIT_MS)
  for (;;) {
    let current = await deps.downloadsRepo.get(download.userId, download.id)
    if (current?.status === 'completed') {
      return pickOrFail(await listStreamableFiles(deps, viewer, current.id), ticket)
    }
    if (current?.status === 'paused' && current.userId === viewer.userId) {
      try {
        current = await resumeDownload(deps, env, viewer.userId, current.id)
      } catch (error) {
        if (error instanceof StaleWriteError) continue
        throw error
      }
    }
    if (current && PAUSED_STATUSES.includes(current.status)) {
      if (Date.now() >= deadline) throw new StreamQueuedError()
      await new Promise((resolve) => setTimeout(resolve, timing.filesPollMs ?? FILES_POLL_MS))
      continue
    }
    if (!current || !ACTIVE_STATUSES.includes(current.status)) {
      if (current?.status === 'canceled' && current.error === QUOTA_EXCEEDED_ERROR) {
        throw new DownloadStreamError(
          'quota-exceeded',
          'This stream was stopped because the download quota was exceeded.',
        )
      }
      throw new DownloadStreamError('not-streamable', 'The download stopped before it could be played.')
    }
    const layout = await deps.downloaderHub?.getStreamLayout(current.downloaderId, current.id)
    if (layout) {
      const files = layout.files
        .filter((file) => file.length > 0)
        .map((file) => ({ fileIdx: file.fileIdx, path: file.path, sizeBytes: file.length }))
      return pickOrFail(files, ticket)
    }
    if (Date.now() >= deadline) {
      if (await awaitsNode(deps, current)) throw new StreamQueuedError()
      throw new DownloadStreamError('piece-timeout', 'The downloader has not found the torrent yet.')
    }
    await new Promise((resolve) => setTimeout(resolve, timing.filesPollMs ?? FILES_POLL_MS))
  }
}

function pickOrFail(files: readonly TorrentFileEntry[], ticket: LiveTicket): TorrentFileEntry {
  const file = pickStreamFile(files, ticket)
  if (!file) throw new StremioFileNotFoundError()
  return file
}

async function awaitsNode(deps: Deps, download: DownloadRecord): Promise<boolean> {
  if (AWAITING_NODE_STATUSES.includes(download.status)) return true
  if (download.status !== 'submitted' || download.downloaderNodeId) return false
  const downloader = await deps.downloadersRepo.get(download.downloaderId)
  return downloader?.kind === HOSTED_DOWNLOADER_KIND
}

async function stremioViewer(deps: Deps, userId: string): Promise<Viewer> {
  const member = await deps.membersRepo.get(userId)
  return { userId, isAdmin: member?.role === 'admin' }
}

function downloadInfoHash(download: DownloadRecord): string | null {
  const direct = download.infoHash?.trim()
  if (direct && /^[0-9a-f]{40}$/i.test(direct)) return direct.toLowerCase()
  const match = /xt=urn:btih:([0-9a-f]{40})/i.exec(download.spec.uri)
  return match?.[1] ? match[1].toLowerCase() : null
}

function webReady(fileName: string): boolean {
  return /\.(mp4|m4v|webm)$/i.test(fileName)
}
