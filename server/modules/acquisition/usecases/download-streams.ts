import type { Env } from '@server/env'
import { readBoundedBody } from '@server/kernel/bounded-body'
import { generateUuidV7 } from '@server/kernel/domain/uuidv7'
import { ResourceConflictError, ResourceNotFoundError } from '@server/kernel/errors'
import { hashSecret } from '@server/modules/identity'
import { type ArchivedFileStream, openArchivedFile } from '@server/modules/storage'
import { parseDownloadResourceType } from '@shared/download-metadata'
import { parseTmdbMediaKey } from '@shared/media-key'
import type { WantedEpisodes } from '@shared/types/acquisition'
import { mayOpenDownload, type Viewer } from '../domain/availability'
import { newDownloadRecord } from '../domain/download'
import {
  type ByteRange,
  isVideoFile,
  type PieceSlice,
  pieceSize,
  pieceSlices,
  requestedRange,
  type StreamFile,
  type StreamLayout,
  streamContentType,
} from '../domain/download-stream'
import { normalizeReleaseBytes } from '../domain/storage-capacity'
import type { DownloadActor, DownloaderRecord, DownloadRecord, StreamBuffer } from '../ports'
import { startDownloadTask } from './agent-dispatch'
import type { Deps } from './deps'
import { NoDownloaderOnlineError, pickAutomaticDownloader, rerouteQueuedDownloads } from './download-routing'
import { type DownloadUploadTokenClaims, UploadTokenScopeMismatchError } from './download-upload-token'
import { assertStorageHasRoom, pickTargetStorage } from './storage-routing'

const MiB = 1024 * 1024

export const STREAM_READAHEAD_BYTES = 32 * MiB
export const STREAM_PIECE_WAIT_MS = 60_000
export const STREAM_WANT_REFRESH_MS = 5_000
export const STREAM_LAYOUT_WAIT_MS = 60_000
const STREAM_LAYOUT_POLL_MS = 1_000

const ACTIVE_STATUSES: ReadonlyArray<DownloadRecord['status']> = ['submitting', 'submitted', 'running', 'resuming']

export type DownloadStreamErrorReason =
  | 'not-streamable'
  | 'file-not-found'
  | 'range-not-satisfiable'
  | 'piece-timeout'
  | 'agent-offline'
  | 'link-unsupported'
  | 'invalid-piece'
  | 'not-ready'
  | 'quota-exceeded'

export class DownloadStreamError extends Error {
  constructor(
    readonly reason: DownloadStreamErrorReason,
    message: string,
    readonly size?: number,
  ) {
    super(message)
    this.name = 'DownloadStreamError'
  }
}

export interface StreamTiming {
  pieceWaitMs?: number
  wantRefreshMs?: number
  layoutWaitMs?: number
  layoutPollMs?: number
}

export async function storeStreamPiece(
  deps: Deps,
  claims: DownloadUploadTokenClaims,
  input: { downloadId: string; piece: number; length: number; body: ReadableStream<Uint8Array> },
): Promise<void> {
  if (claims.downloadId !== input.downloadId) throw new UploadTokenScopeMismatchError()
  const buffer = deps.streamBuffer
  if (!buffer) throw new ResourceConflictError('This instance has no stream buffer, so it takes no pieces.')
  const hub = requireHub(deps)
  const download = await deps.downloadsRepo.getAssigned(claims.downloaderId, input.downloadId)
  if (!download) throw new ResourceNotFoundError('Download not found.')
  if (!ACTIVE_STATUSES.includes(download.status)) {
    throw new ResourceConflictError('Pieces are only taken while the download runs.')
  }
  const layout = await hub.getStreamLayout(download.downloaderId, download.id)
  if (!layout) throw new DownloadStreamError('not-ready', 'The download has not reported its pieces yet.')
  const expected = pieceSize(layout, input.piece)
  if (expected === 0) throw new DownloadStreamError('invalid-piece', `Piece ${input.piece} is out of range.`)
  if (input.length !== expected) {
    throw new DownloadStreamError('invalid-piece', `Piece ${input.piece} is ${expected} bytes, not ${input.length}.`)
  }
  await buffer.putPiece(download.id, input.piece, input.body, input.length)
  const current = await deps.downloadsRepo.getAssigned(claims.downloaderId, download.id)
  if (!current || !ACTIVE_STATUSES.includes(current.status)) {
    await releaseDownloadStream(deps, download)
    throw new ResourceConflictError('Pieces are only taken while the download runs.')
  }
  await hub.pieceStored(download.downloaderId, download.id, input.piece)
}

export async function releaseDownloadStream(
  deps: Deps,
  download: Pick<DownloadRecord, 'id' | 'downloaderId'>,
): Promise<void> {
  await deps.streamBuffer?.deleteDownload(download.id)
  await deps.downloaderHub?.releaseStream(download.downloaderId, download.id)
}

export interface StreamableFile {
  fileIdx: number
  path: string
  sizeBytes: number
}

export async function listStreamableFiles(deps: Deps, viewer: Viewer, downloadId: string): Promise<StreamableFile[]> {
  const download = await viewableDownload(deps, viewer, downloadId)
  if (download.status === 'completed') {
    const uploads = (await deps.downloadUploadsRepo?.listByDownload(download.id)) ?? []
    return uploads
      .filter((upload) => upload.status === 'completed' && upload.fileIdx !== null && isVideoFile(upload.fileName))
      .map((upload) => ({ fileIdx: upload.fileIdx as number, path: upload.fileName, sizeBytes: upload.totalBytes }))
      .sort((a, b) => a.fileIdx - b.fileIdx)
  }
  if (!ACTIVE_STATUSES.includes(download.status) || !deps.streamBuffer) return []
  const layout = await requireHub(deps).getStreamLayout(download.downloaderId, download.id)
  return (layout?.files ?? [])
    .filter((file) => file.length > 0 && isVideoFile(file.path))
    .map((file) => ({ fileIdx: file.fileIdx, path: file.path, sizeBytes: file.length }))
}

export type DownloadStream =
  | ArchivedFileStream
  | {
      kind: 'bytes'
      size: number
      range: ByteRange
      partial: boolean
      contentType: string
      body: ReadableStream<Uint8Array>
      done: Promise<void>
    }

export async function openDownloadStream(
  deps: Deps,
  credentialsSecret: string,
  input: { viewer: Viewer; downloadId: string; fileIdx: number; range?: string; method?: 'GET' | 'HEAD' },
  timing: StreamTiming = {},
): Promise<DownloadStream> {
  const download = await viewableDownload(deps, input.viewer, input.downloadId)
  if (download.status === 'completed') {
    return archivedFileStream(deps, credentialsSecret, download, {
      fileIdx: input.fileIdx,
      range: input.range,
      method: input.method ?? 'GET',
    })
  }
  if (!ACTIVE_STATUSES.includes(download.status) || download.spec.sourceType === 'http') {
    throw new DownloadStreamError('not-streamable', 'Only a running torrent download streams.')
  }
  const buffer = deps.streamBuffer
  if (!buffer) throw new DownloadStreamError('not-streamable', 'This instance plays a download only once it is stored.')
  const layout = await waitForLayout(deps, download, timing)
  const file = layout.files.find((candidate) => candidate.fileIdx === input.fileIdx && candidate.length > 0)
  if (!file) throw new DownloadStreamError('file-not-found', 'The download has no such file.')
  const range = requestedRange(input.range, file.length)
  if (!range) throw new DownloadStreamError('range-not-satisfiable', 'The range is outside the file.', file.length)

  const slices = pieceSlices(layout, file, range)
  const readerId = crypto.randomUUID()
  let gone = false
  const waitForPiece = (piece: number) =>
    ensurePiece(deps, buffer, download, file, layout, piece, timing, readerId, () => gone)
  const [first] = slices
  if (first) await waitForPiece(first.piece)

  const length = range.end - range.start + 1
  const { readable, writable } = new FixedLengthStream(length)
  const writer = writable.getWriter()
  const playerLeft = writer.closed.then(
    () => new Promise<never>(() => undefined),
    () => Promise.reject(new PlayerLeftError()),
  )
  playerLeft.catch(() => {
    gone = true
  })
  const done = (async () => {
    try {
      for (const slice of slices) {
        const body = await Promise.race([readSlice(buffer, download.id, slice, waitForPiece), playerLeft])
        await copyTo(body, writer)
      }
      await writer.close()
    } catch (error) {
      if (error instanceof PlayerLeftError) return
      console.error(
        JSON.stringify({
          event: 'download.stream.read_failed',
          downloadId: download.id,
          error: error instanceof Error ? error.message : String(error),
        }),
      )
      await writer.abort(error).catch(() => undefined)
    }
  })()

  return {
    kind: 'bytes',
    size: file.length,
    range,
    partial: input.range !== undefined,
    contentType: streamContentType(file.path),
    body: readable,
    done,
  }
}

// [spec: downloads/hash-cache/look-ups/spot-check-answered]
export async function readDownloadingFile(
  deps: Deps,
  download: DownloadRecord,
  fileIdx: number,
  wanted: { offset: number; length: number },
  signal: AbortSignal,
): Promise<Uint8Array | null> {
  const buffer = deps.streamBuffer
  const layout = await requireHub(deps).getStreamLayout(download.downloaderId, download.id)
  const file = layout?.files.find((candidate) => candidate.fileIdx === fileIdx)
  if (!buffer || !layout || !file) return null
  const range = { start: wanted.offset, end: wanted.offset + wanted.length - 1 }
  const readerId = crypto.randomUUID()
  const waitForPiece = (piece: number) =>
    ensurePiece(deps, buffer, download, file, layout, piece, {}, readerId, () => signal.aborted, 1)
  const bytes = new Uint8Array(wanted.length)
  let filled = 0
  for (const slice of pieceSlices(layout, file, range)) {
    const body = await readSlice(buffer, download.id, slice, waitForPiece)
    bytes.set(await readBoundedBody(new Response(body), slice.length), filled)
    filled += slice.length
  }
  return bytes
}

class PlayerLeftError extends Error {
  constructor() {
    super('The player stopped reading.')
    this.name = 'PlayerLeftError'
  }
}

async function readSlice(
  buffer: StreamBuffer,
  downloadId: string,
  slice: PieceSlice,
  waitForPiece: (piece: number) => Promise<void>,
): Promise<ReadableStream<Uint8Array>> {
  const body = await buffer.readPiece(downloadId, slice.piece, slice)
  if (body) return body
  await waitForPiece(slice.piece)
  const late = await buffer.readPiece(downloadId, slice.piece, slice)
  if (!late) throw new DownloadStreamError('not-streamable', 'The download stopped streaming.')
  return late
}

async function copyTo(body: ReadableStream<Uint8Array>, writer: WritableStreamDefaultWriter<Uint8Array>) {
  const reader = body.getReader()
  for (;;) {
    const { done, value } = await reader.read()
    if (done) return
    try {
      await writer.write(value)
    } catch {
      await reader.cancel().catch(() => undefined)
      throw new PlayerLeftError()
    }
  }
}

async function ensurePiece(
  deps: Deps,
  buffer: StreamBuffer,
  download: DownloadRecord,
  file: StreamFile,
  layout: StreamLayout,
  piece: number,
  timing: StreamTiming,
  readerId: string,
  left: () => boolean,
  length?: number,
): Promise<void> {
  if (await buffer.hasPiece(download.id, piece)) return
  const offset = Math.max(0, piece * layout.pieceLength - file.offset)
  const deadline = Date.now() + (timing.pieceWaitMs ?? STREAM_PIECE_WAIT_MS)
  for (;;) {
    const remaining = deadline - Date.now()
    const result = await requireHub(deps).waitForPiece(download.downloaderId, {
      downloadId: download.id,
      readerId,
      fileIdx: file.fileIdx,
      offset,
      ...(length === undefined ? {} : { length }),
      piece,
      timeoutMs: Math.max(0, Math.min(remaining, timing.wantRefreshMs ?? STREAM_WANT_REFRESH_MS)),
    })
    if (result === 'stored') return
    if (result === 'offline') throw new DownloadStreamError('agent-offline', 'The downloader is offline.')
    if (result !== 'timeout') throw new DownloadStreamError('not-streamable', 'The download stopped streaming.')
    if (left()) throw new PlayerLeftError()
    if (Date.now() >= deadline) {
      throw new DownloadStreamError('piece-timeout', 'The downloader did not deliver the requested part in time.')
    }
  }
}

async function waitForLayout(deps: Deps, download: DownloadRecord, timing: StreamTiming): Promise<StreamLayout> {
  const hub = requireHub(deps)
  const deadline = Date.now() + (timing.layoutWaitMs ?? STREAM_LAYOUT_WAIT_MS)
  for (;;) {
    const layout = await hub.getStreamLayout(download.downloaderId, download.id)
    if (layout) return layout
    if (Date.now() >= deadline) {
      throw new DownloadStreamError('piece-timeout', 'The downloader has not found the torrent yet.')
    }
    await new Promise((resolve) => setTimeout(resolve, timing.layoutPollMs ?? STREAM_LAYOUT_POLL_MS))
  }
}

async function archivedFileStream(
  deps: Deps,
  credentialsSecret: string,
  download: DownloadRecord,
  input: { fileIdx: number; range?: string; method: 'GET' | 'HEAD' },
): Promise<DownloadStream> {
  const uploads = (await deps.downloadUploadsRepo?.listByDownload(download.id)) ?? []
  const upload = uploads.find((candidate) => candidate.status === 'completed' && candidate.fileIdx === input.fileIdx)
  if (!upload) throw new DownloadStreamError('file-not-found', 'The download has no such archived file.')
  return openArchivedFile(deps, credentialsSecret, {
    storageId: upload.storageId,
    objectKey: upload.objectKey,
    ...input,
  })
}

export interface StartStreamInput {
  magnet?: string
  hideMagnetParameters?: true
  infoHash?: string
  http?: { url: string; releaseId: string }
  songKey?: string
  fileIdx?: number
  title?: string
  storageId?: string
  mediaKey?: string
  category?: string
  requestId?: string
  forUserId?: string
  indexerId?: string | null
  episodes?: WantedEpisodes
  sizeBytes?: number | null
}

export async function startStreamingDownload(
  deps: Deps,
  env: Env,
  actor: DownloadActor,
  idempotencyKey: string,
  input: StartStreamInput,
): Promise<DownloadRecord> {
  const recordId = generateUuidV7(Date.now())
  const source = releaseSource(input)
  const requestHash = await hashSecret(
    JSON.stringify({
      stream: source.resourceRef,
      fileIdx: input.fileIdx,
      ...(input.mediaKey ? { mediaKey: input.mediaKey } : {}),
      ...(input.songKey ? { songKey: input.songKey } : {}),
      ...(input.episodes ? { episodes: input.episodes } : {}),
    }),
  )
  const existing = await deps.downloadsRepo.findByIdempotency(actor.userId, idempotencyKey)
  if (existing) {
    if (existing.requestHash !== requestHash) throw new ResourceConflictError('Idempotency-Key was reused.')
    return existing
  }
  const downloader = await pickDownloader(deps, env)
  const resourceType =
    parseDownloadResourceType(input.category) ??
    (input.mediaKey ? (parseTmdbMediaKey(input.mediaKey)?.kind ?? null) : null)
  const storage = await pickTargetStorage(deps, env, resourceType, input.storageId)
  if (!storage) throw new ResourceConflictError('An enabled storage is required for agent downloads.')
  await assertStorageHasRoom(deps, env, storage, input.sizeBytes ?? null)
  const sizeBytes = normalizeReleaseBytes(input.sizeBytes)
  const record = newDownloadRecord({
    id: recordId,
    userId: actor.userId,
    idempotencyKey,
    requestHash,
    resourceRef: source.resourceRef,
    resourceKey: input.mediaKey ?? source.resourceKey,
    downloaderId: downloader.id,
    storageId: storage.id,
    infoHash: source.infoHash,
    spec: {
      sourceType: source.sourceType,
      uri: source.uri,
      title: input.title,
      tags: [],
      ...(input.category ? { category: input.category } : {}),
      ...(input.songKey ? { songKey: input.songKey } : {}),
      ...(input.episodes ? { episodes: input.episodes } : {}),
      ...(sizeBytes !== null ? { sizeBytes } : {}),
    },
    isAutoRouted: true,
    requestId: input.requestId ?? null,
    forUserId: input.forUserId ?? null,
    indexerId: input.indexerId ?? null,
  })
  if (!(await deps.downloadsRepo.create(record))) {
    const raced = await deps.downloadsRepo.findByIdempotency(actor.userId, idempotencyKey)
    if (!raced || raced.requestHash !== requestHash) throw new ResourceConflictError('Idempotency-Key was reused.')
    return raced
  }
  const started = await startDownloadTask(deps, env, record, {
    downloader,
    ...(input.fileIdx === undefined || !deps.streamBuffer ? {} : { stream: { fileIdx: input.fileIdx } }),
  })
  if (started.status !== 'queued') return started
  const [moved] = await rerouteQueuedDownloads(deps, env, started.id)
  return moved ?? started
}

async function pickDownloader(deps: Deps, env: Env): Promise<DownloaderRecord> {
  requireHub(deps)
  try {
    return await pickAutomaticDownloader(deps, env.settings.downloaderOrder)
  } catch (error) {
    if (error instanceof NoDownloaderOnlineError) throw new DownloadStreamError('agent-offline', error.message)
    throw error
  }
}

const INFO_HASH = /^[0-9a-f]{40}$/i

export const HTTP_RELEASE_REF_PREFIX = 'http-release:'

interface ReleaseSource {
  sourceType: 'magnet' | 'http'
  uri: string
  resourceRef: string
  resourceKey: string
  infoHash: string | null
}

function releaseSource(input: StartStreamInput): ReleaseSource {
  if (input.http) {
    const uri = httpUri(input.http.url)
    const resourceRef = `${HTTP_RELEASE_REF_PREFIX}${input.http.releaseId}`
    return { sourceType: 'http', uri, resourceRef, resourceKey: resourceRef, infoHash: null }
  }
  const uri = magnetUri(input)
  const infoHash = infoHashOf(uri)
  const resourceRef = input.hideMagnetParameters ? `magnet:?xt=urn:btih:${infoHash}` : uri
  return { sourceType: 'magnet', uri, resourceRef, resourceKey: `btih:${infoHash}`, infoHash }
}

function httpUri(value: string): string {
  const url = parseHttpUrl(value.trim())
  if (url?.protocol !== 'http:' && url?.protocol !== 'https:') {
    throw new ResourceConflictError('The download link is invalid.')
  }
  return url.toString()
}

function parseHttpUrl(value: string): URL | null {
  try {
    return new URL(value)
  } catch {
    return null
  }
}

function magnetUri(input: StartStreamInput): string {
  if (input.magnet?.trim()) {
    const magnet = input.magnet.trim()
    if (!magnet.toLowerCase().startsWith('magnet:?')) throw new ResourceConflictError('The magnet link is invalid.')
    infoHashOf(magnet)
    return magnet
  }
  const hash = input.infoHash?.trim() ?? ''
  if (!INFO_HASH.test(hash)) throw new ResourceConflictError('The info hash is invalid.')
  return `magnet:?xt=urn:btih:${hash.toLowerCase()}`
}

function infoHashOf(magnet: string): string {
  const match = /xt=urn:btih:([0-9a-f]{40})/i.exec(magnet)
  if (!match?.[1]) throw new ResourceConflictError('The magnet link has no BitTorrent v1 info hash.')
  return match[1].toLowerCase()
}

async function viewableDownload(deps: Deps, viewer: Viewer, downloadId: string): Promise<DownloadRecord> {
  const own = await deps.downloadsRepo.get(viewer.userId, downloadId)
  if (own) return own
  const download = await deps.downloadsRepo.findById(downloadId)
  if (!download) throw new ResourceNotFoundError('Download not found.')
  const requesterIds = download.forUserId ? [download.forUserId] : []
  if (!mayOpenDownload(viewer, download, requesterIds)) throw new ResourceNotFoundError('Download not found.')
  return download
}

function requireHub(deps: Deps) {
  if (!deps.downloaderHub) throw new Error('Downloader hub is not configured.')
  return deps.downloaderHub
}
