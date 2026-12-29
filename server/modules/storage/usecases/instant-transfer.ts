import { reuseDigests } from '../domain/digests'
import type {
  ContentDigest,
  CreateMultipartUploadInput,
  DigestRequest,
  DriveHashes,
  StorageConfig,
  StorageDeps,
  StorageGateway,
} from '../ports'
import { DriveProofRequired } from '../ports'
import { resolveStorageConfig } from './storages'
import { requireStorageGateway } from './stored-files'

const DEFAULT_PART_SIZE_BYTES = 8 * 1024 * 1024
const WHOLE_FILE: ReadonlySet<string> = new Set<ContentDigest['algorithm']>(['md5', 'sha1', 'sha256', 'gcid'])

export type InstantTransferOutcome =
  | { kind: 'hit'; objectKey: string; resultEtag: string | null; saved: SavedFile | null }
  | { kind: 'miss' }
  | { kind: 'refused' }

export type SavedFile = { storageId: string; objectKey: string; fileId: string }

export interface InstantTransferInput {
  storageId: string
  objectKey: string
  fileName: string
  contentType?: string | null
  sizeBytes: number
  digests: readonly ContentDigest[]
}

// [spec: cloud-drives/instant-cross]
export async function instantTransferFromDigest(
  deps: StorageDeps,
  credentialsSecret: string,
  input: InstantTransferInput,
): Promise<InstantTransferOutcome> {
  const { config } = await resolveStorageConfig(deps, credentialsSecret, input.storageId)
  const gateway = requireStorageGateway(deps, config.kind)
  const digests = digestOnlyHashes(gateway, input.digests)
  if (!digests) return { kind: 'miss' }

  const { storageId, objectKey } = input
  let isNew: boolean
  try {
    isNew = (await gateway.locateUpload(config, objectKey)) === null
  } catch {
    return { kind: 'refused' }
  }
  const offer = await offerContent(gateway, config, input, { digests })
  if (offer.kind !== 'hit') return offer
  const { fileId, resultEtag } = offer
  return { kind: 'hit', objectKey, resultEtag, saved: isNew ? { storageId, objectKey, fileId } : null }
}

export type DigestOffer =
  | { kind: 'hit'; fileId: string; resultEtag: string | null }
  | { kind: 'miss' }
  | { kind: 'refused' }

export async function offerContent(
  gateway: StorageGateway,
  config: StorageConfig,
  input: Pick<InstantTransferInput, 'objectKey' | 'fileName' | 'contentType' | 'sizeBytes'>,
  evidence: Pick<CreateMultipartUploadInput, 'digests' | 'contentHash'>,
): Promise<DigestOffer> {
  let created: Awaited<ReturnType<StorageGateway['createMultipartUpload']>>
  try {
    created = await gateway.createMultipartUpload(config, {
      objectKey: input.objectKey,
      fileName: input.fileName,
      totalBytes: input.sizeBytes,
      partSizeBytes: Math.min(DEFAULT_PART_SIZE_BYTES, Math.max(1, input.sizeBytes)),
      ...(input.contentType ? { contentType: input.contentType } : {}),
      ...evidence,
    })
  } catch (error) {
    if (error instanceof DriveProofRequired) return { kind: 'miss' }
    // [spec: requests/cross-disk-instant-refused]
    return { kind: 'refused' }
  }
  if (created.instant !== true) {
    await gateway
      .abortMultipartUpload(config, {
        objectKey: input.objectKey,
        providerUploadId: created.providerUploadId,
      })
      .catch(() => undefined)
    return { kind: created.isUnproven ? 'refused' : 'miss' }
  }
  return {
    kind: 'hit',
    fileId: created.providerUploadId,
    resultEtag: created.resultEtag ?? null,
  }
}

/** [spec: cloud-drives/instant-cross] [spec: requests/cross-disk-instant] */
export function instantFromDigests(
  target: DigestRequest | undefined,
  known: Iterable<ContentDigest['algorithm']>,
): boolean {
  if (!target || target.partSizeBytes !== undefined || target.algorithms.length === 0) return false
  const have = new Set<string>(known)
  return reuseDigests(target).every((algorithm) => WHOLE_FILE.has(algorithm) && have.has(algorithm))
}

function digestOnlyHashes(gateway: StorageGateway, digests: readonly ContentDigest[]): DriveHashes | null {
  if (
    !instantFromDigests(
      gateway.digests,
      digests.map((digest) => digest.algorithm),
    )
  )
    return null
  const hashes: DriveHashes = {}
  for (const digest of digests) {
    switch (digest.algorithm) {
      case 'md5':
        hashes.md5 = digest.value.toLowerCase()
        break
      case 'sha1':
        hashes.sha1 = digest.value.toLowerCase()
        break
      case 'sha256':
        hashes.sha256 = digest.value.toLowerCase()
        break
      case 'gcid':
        hashes.gcid = digest.value
        break
    }
  }
  return hashes
}
