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
import { type CheckedPiece, piecesToCheck } from '../domain/checked-pieces'
import type { StreamFile, StreamLayout } from '../domain/download-stream'
import { pieceHashes, pieceHashesCall } from '../domain/node-rpc'
import type { DownloadRecord, DownloadUploadRecord } from '../ports'
import { type ArchivePlacement, planArchive } from './archive'
import {
  archivedFileKey,
  archivedObjectKey,
  claimArchive,
  completeDownloadIfArchived,
  LOOKED_UP_REQUEST,
  publishArchivedFile,
  requireDownloadUploadsRepo,
} from './archived-files'
import type { Deps } from './deps'
import { archiveSubject } from './kinds'
import { copyLookedUp, type LookedUpFile } from './looked-up-copy'

const FILE_CLAIM = { leaseMs: 90_000 }
const NODE_ANSWER_MS = 5_000

type HashedPiece = CheckedPiece & { sha1: string }

interface WantedFile {
  placement: ArchivePlacement
  pieces: HashedPiece[]
}

// [spec: downloads/hash-cache/torrent-looked-up]
export async function lookUpTorrentFiles(
  deps: Deps,
  credentialsSecret: string,
  download: DownloadRecord,
  layout: StreamLayout,
): Promise<void> {
  const { infoHash, storageId } = download
  if (!infoHash || !storageId || !(await canLookUpHashes(deps))) return
  const { record: storage, config } = await resolveStorageConfig(deps, credentialsSecret, storageId)
  const gateway = requireStorageGateway(deps, config.kind)
  if (!gateway.lookedUpHashes?.(config)) return

  const { directories } = config.options
  const work = await archiveSubject(deps.mediaKinds.acquisition, deps, download, directories)
  if (work.kind === 'album') return
  const files = layout.files.filter(isOnDisk)
  const { placements } = planArchive(
    files.map(({ path, length, fileIdx }) => ({ path, sizeBytes: length, fileIdx })),
    work,
    directories,
  )
  const wanted = await withPieceHashes(deps, download, layout, placements)
  for (const { placement, pieces } of wanted) {
    const release = await claimArchive(deps, download.id, FILE_CLAIM)
    if (!release) return
    try {
      if (!(await isStillDownloading(deps, download))) return
      const uploadsRepo = requireDownloadUploadsRepo(deps)
      const idempotencyKey = await archivedFileKey(placement)
      if (await uploadsRepo.findByIdempotency(download.id, idempotencyKey)) continue
      const found = await lookUpTorrentFile(deps, { download, infoHash, placement, target: gateway })
      if (!found) continue
      const objectKey = archivedObjectKey(config, placement)
      const copy = await copyLookedUp(deps, credentialsSecret, {
        storageId,
        objectKey,
        fileName: placement.fileName,
        contentType: placement.contentType,
        sizeBytes: placement.sizeBytes,
        found,
        drive: config.kind,
        check: samePieces(pieces),
      })
      if (copy.kind !== 'hit') continue
      const record = savedRecord(placement, {
        downloadId: download.id,
        storageId,
        idempotencyKey,
        objectKey,
        fileCount: placements.length,
        providerUploadId: found.lookupId,
        resultEtag: copy.resultEtag,
      })
      if (!(await uploadsRepo.create(record))) continue
      await publishArchivedFile(deps, download, record)
      if (await completeDownloadIfArchived(deps, download.userId, download.id, storage.bucket, Date.now())) {
        await deps.downloaderHub?.cancelTask(download.downloaderId, download.id, 'Every file was already on the drive.')
        return
      }
    } finally {
      await release()
    }
  }
}

function isOnDisk({ path, length }: StreamFile): boolean {
  return length > 0 && !path.split('/').includes('.pad')
}

// [spec: downloads/hash-cache/torrent-not-held-up]
async function isStillDownloading(deps: Deps, { userId, id }: DownloadRecord): Promise<boolean> {
  const current = await deps.downloadsRepo.get(userId, id)
  if (current?.status !== 'running' || current.stage === 'uploading') return false
  return current.totalBytes === null || current.downloadedBytes < current.totalBytes
}

// [spec: downloads/hash-cache/torrent-needs-check]
async function withPieceHashes(
  deps: Deps,
  download: DownloadRecord,
  layout: StreamLayout,
  placements: ArchivePlacement[],
): Promise<WantedFile[]> {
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
    pieces: pieces.map((piece) => ({ ...piece, sha1: hashes.get(piece.index) as string })),
  }))
}

async function lookUpTorrentFile(
  deps: Deps,
  input: { download: DownloadRecord; infoHash: string; placement: ArchivePlacement; target: StorageGateway },
): Promise<LookedUpFile | null> {
  const { sourcePath: path, sizeBytes } = input.placement
  const torrentFile = { infoHash: input.infoHash.toLowerCase(), path }
  const lookupId = await nameBasedId(
    `hash-cache-look-up\n${input.download.id}`,
    [torrentFile.infoHash, path].join('\n'),
  )
  const answer = await lookUpHashes(deps, lookupId, { torrentFile })
  if (answer?.size !== sizeBytes || !takesLookedUpHashes(input.target, answer.hashes)) return null
  return { lookupId, hashes: answer.hashes }
}

// [spec: downloads/hash-cache/torrent-checked]
function samePieces(pieces: HashedPiece[]): LandingCheck {
  return async (read, _sizeBytes, signal) => {
    let isUnread = false
    for (const { range, sha1 } of pieces) {
      const bytes = await read({ offset: range.start, length: range.end - range.start + 1 }, signal).catch(() => null)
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

function savedRecord(
  placement: ArchivePlacement,
  saved: Pick<
    DownloadUploadRecord,
    'downloadId' | 'storageId' | 'idempotencyKey' | 'objectKey' | 'fileCount' | 'providerUploadId' | 'resultEtag'
  >,
): DownloadUploadRecord {
  const now = Date.now()
  return {
    ...saved,
    id: generateUuidV7(now),
    requestHash: LOOKED_UP_REQUEST,
    fileName: placement.fileName,
    contentType: placement.contentType,
    fileIdx: placement.fileIdx,
    totalBytes: placement.sizeBytes,
    partSizeBytes: placement.sizeBytes,
    partCount: 1,
    status: 'completed',
    completedParts: [],
    expiresAt: now,
    completedAt: now,
    canceledAt: null,
    createdAt: now,
    updatedAt: now,
    deletedAt: null,
  }
}
