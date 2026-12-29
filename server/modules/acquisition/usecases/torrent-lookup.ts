import { nameBasedId } from '@server/kernel/domain/name-based-id'
import { generateUuidV7 } from '@server/kernel/domain/uuidv7'
import { canLookUpHashes, lookUpHashes } from '@server/modules/platform'
import {
  type LandingCheck,
  requireStorageGateway,
  resolveStorageConfig,
  type StorageGateway,
  takesLookedUpHashes,
} from '@server/modules/storage'
import { type FilePlacement, piecesToCheck, type TorrentLookUp } from '../domain/checked-pieces'
import type { StreamFile, StreamLayout } from '../domain/download-stream'
import { pieceHashes, pieceHashesCall } from '../domain/node-rpc'
import type { DownloadRecord, DownloadUploadRecord } from '../ports'
import { type ArchivePlacement, planArchive } from './archive'
import {
  archivedFileKey,
  archivedObjectKey,
  claimArchive,
  completeDownloadIfArchived,
  ENDED_STATUSES,
  LOOKED_UP_REQUEST,
  publishArchivedFile,
  requireDownloadUploadsRepo,
} from './archived-files'
import type { Deps } from './deps'
import { readDownloadingFile } from './download-streams'
import { refusedOnceSaved } from './fake-films'
import { archiveSubject } from './kinds'
import { copyLookedUp, type LookedUpFile, savedFileRejected } from './looked-up-copy'
import { failDownloadOnRefusal } from './refused-downloads'

const FILE_CLAIM = { leaseMs: 90_000 }
const NODE_ANSWER_MS = 5_000

export async function planTorrentLookUps(
  deps: Deps,
  credentialsSecret: string,
  download: DownloadRecord,
  layout: StreamLayout,
): Promise<TorrentLookUp[]> {
  const { infoHash, storageId } = download
  if (!infoHash || !storageId || !(await canLookUpHashes(deps))) return []
  const { config } = await resolveStorageConfig(deps, credentialsSecret, storageId)
  const target = requireStorageGateway(deps, config.kind)
  if (!target.lookedUpHashes?.(config) || (target.proveContent && !deps.streamBuffer)) return []

  const { directories } = config.options
  const work = await archiveSubject(deps.mediaKinds.acquisition, deps, download, directories)
  if (work.kind === 'album') return []
  const files = layout.files.filter(isOnDisk)
  const { placements } = planArchive(
    files.map(({ path, length, fileIdx }) => ({ path, sizeBytes: length, fileIdx })),
    work,
    directories,
  )
  // [spec: downloads/tasks/archive/fake-film-saved-by-drive]
  if (work.isLengthChecked && placements.length > 1) return []
  return withPieceHashes(deps, download, layout, placements)
}

// [spec: downloads/hash-cache/torrents/torrent-looked-up]
export async function lookUpTorrentFile(
  deps: Deps,
  credentialsSecret: string,
  downloadId: string,
  file: TorrentLookUp,
): Promise<boolean> {
  const release = await claimArchive(deps, downloadId, FILE_CLAIM)
  if (!release) return false
  try {
    const download = await deps.downloadsRepo.findById(downloadId)
    if (!download || !isStillDownloading(download)) return false
    return await saveFile(deps, credentialsSecret, download, file)
  } finally {
    await release()
  }
}

async function saveFile(
  deps: Deps,
  credentialsSecret: string,
  download: DownloadRecord,
  { placement, fileCount, pieces }: TorrentLookUp,
): Promise<boolean> {
  const { infoHash, storageId } = download
  if (!infoHash || !storageId) return false
  const { record: storage, config } = await resolveStorageConfig(deps, credentialsSecret, storageId)
  const uploadsRepo = requireDownloadUploadsRepo(deps)
  const idempotencyKey = await archivedFileKey(placement)
  if (await uploadsRepo.findByIdempotency(download.id, idempotencyKey)) return true
  const target = requireStorageGateway(deps, config.kind)
  const found = await lookUpPath(deps, { downloadId: download.id, infoHash, placement, target })
  if (!found) return true

  const objectKey = archivedObjectKey(config, placement)
  const record = uploadToSave(placement, {
    downloadId: download.id,
    storageId,
    idempotencyKey,
    objectKey,
    fileCount,
    providerUploadId: found.lookupId,
  })
  const copy = await copyLookedUp(deps, credentialsSecret, {
    storageId,
    objectKey,
    fileName: placement.fileName,
    contentType: placement.contentType,
    sizeBytes: placement.sizeBytes,
    found,
    drive: config.kind,
    readSource: async (range, signal) =>
      placement.fileIdx === null ? null : readDownloadingFile(deps, download, placement.fileIdx, range, signal),
    check: samePieces(pieces),
    beforeSaving: () => uploadsRepo.create(record),
  })
  if (copy.kind !== 'hit') return true
  const refused = await refusedOnceSaved({
    gateway: target,
    config,
    work: await archiveSubject(deps.mediaKinds.acquisition, deps, download, config.options.directories),
    placements: [placement],
    directories: config.options.directories,
    keyOf: () => objectKey,
  })
  if (refused) {
    if (copy.saved) await deps.events.publish(savedFileRejected(copy.saved))
    await uploadsRepo.cancel(download.id, record.id, record.updatedAt, Date.now())
    await deps.downloadsRepo.recordLeftOutFiles(download.id, refused)
    await failDownloadOnRefusal(deps, download, refused)
    await deps.downloaderHub?.cancelTask(download.downloaderId, download.id, 'The film is probably a fake.')
    return false
  }
  const now = Date.now()
  // [spec: downloads/hash-cache/torrents/torrent-canceled]
  const current = await deps.downloadsRepo.findById(download.id)
  const saved =
    current && !ENDED_STATUSES.includes(current.status)
      ? await uploadsRepo.complete(download.id, record.id, record.updatedAt, {
          parts: [],
          resultEtag: copy.resultEtag,
          completedAt: now,
        })
      : null
  if (!saved) {
    if (copy.saved) await deps.events.publish(savedFileRejected(copy.saved))
    return false
  }
  await publishArchivedFile(deps, download, saved)
  if (!(await completeDownloadIfArchived(deps, download.userId, download.id, storage.bucket, now))) return true
  await deps.downloaderHub?.cancelTask(download.downloaderId, download.id, 'Every file was already on the drive.')
  return false
}

function isOnDisk({ path, length }: StreamFile): boolean {
  return length > 0 && !path.split('/').includes('.pad')
}

// [spec: downloads/hash-cache/torrents/torrent-not-held-up]
function isStillDownloading({ status, stage, downloadedBytes, totalBytes }: DownloadRecord): boolean {
  if (status !== 'running' || stage === 'uploading') return false
  return totalBytes === null || downloadedBytes < totalBytes
}

// [spec: downloads/hash-cache/torrents/torrent-needs-check]
async function withPieceHashes(
  deps: Deps,
  download: DownloadRecord,
  layout: StreamLayout,
  placements: ArchivePlacement[],
): Promise<TorrentLookUp[]> {
  const chosen = placements.flatMap((placement) => {
    const file = layout.files.find(({ fileIdx }) => fileIdx === placement.fileIdx)
    const pieces = file ? piecesToCheck(layout, file, Math.random) : []
    return pieces.length > 0 ? [{ placement, pieces }] : []
  })
  if (chosen.length === 0 || !deps.downloaderHub) return []
  const indexes = chosen.flatMap(({ pieces }) => pieces.map(({ index }) => index))
  const answer = await deps.downloaderHub.callNode(
    download.downloaderId,
    download.id,
    [await pieceHashesCall(download.id, indexes)],
    NODE_ANSWER_MS,
  )
  const hashes = answer.answered ? pieceHashes(answer.results, indexes) : null
  if (!hashes) return []
  return chosen.map(({ placement, pieces }) => ({
    placement,
    fileCount: placements.length,
    pieces: pieces.map((piece) => ({ ...piece, sha1: hashes.get(piece.index) as string })),
  }))
}

async function lookUpPath(
  deps: Deps,
  input: { downloadId: string; infoHash: string; placement: FilePlacement; target: StorageGateway },
): Promise<LookedUpFile | null> {
  const { sourcePath: path, sizeBytes } = input.placement
  const torrentFile = { infoHash: input.infoHash.toLowerCase(), path }
  const lookupId = await nameBasedId(`hash-cache-look-up\n${input.downloadId}`, [torrentFile.infoHash, path].join('\n'))
  const answer = await lookUpHashes(deps, lookupId, { torrentFile })
  if (answer?.size !== sizeBytes || !takesLookedUpHashes(input.target, answer.hashes)) return null
  return { lookupId, hashes: answer.hashes }
}

// [spec: downloads/hash-cache/torrents/torrent-checked]
function samePieces(pieces: TorrentLookUp['pieces']): LandingCheck {
  return async (read, _sizeBytes, signal) => {
    let isUnread = false
    for (const { range, sha1 } of pieces) {
      const bytes = await read({ offset: range.start, length: range.end - range.start + 1 }, signal)
      if (!bytes) isUnread = true
      else if ((await hexSha1(bytes)) !== sha1) return 'failed'
    }
    return isUnread ? 'unread' : 'passed'
  }
}

async function hexSha1(bytes: Uint8Array): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-1', bytes as Uint8Array<ArrayBuffer>))
  return [...digest].map((byte) => byte.toString(16).padStart(2, '0')).join('')
}

function uploadToSave(
  placement: FilePlacement,
  upload: Pick<
    DownloadUploadRecord,
    'downloadId' | 'storageId' | 'idempotencyKey' | 'objectKey' | 'fileCount' | 'providerUploadId'
  >,
): DownloadUploadRecord {
  const now = Date.now()
  return {
    ...upload,
    id: generateUuidV7(now),
    requestHash: LOOKED_UP_REQUEST,
    fileName: placement.fileName,
    contentType: placement.contentType,
    fileIdx: placement.fileIdx,
    totalBytes: placement.sizeBytes,
    partSizeBytes: placement.sizeBytes,
    partCount: 1,
    status: 'open',
    completedParts: [],
    resultEtag: null,
    expiresAt: now,
    completedAt: null,
    canceledAt: null,
    createdAt: now,
    updatedAt: now,
    deletedAt: null,
  }
}
