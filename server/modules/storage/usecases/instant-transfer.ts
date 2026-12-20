import type { ContentDigest, DriveHashes, StorageDeps, StorageGateway } from '../ports'
import { DriveProofRequired } from '../ports'
import { resolveStorageConfig } from './storages'
import { requireStorageGateway } from './stored-files'

const DEFAULT_PART_SIZE_BYTES = 8 * 1024 * 1024

export type InstantTransferOutcome = { kind: 'hit'; objectKey: string; resultEtag: string | null } | { kind: 'miss' }

export interface InstantTransferInput {
  storageId: string
  objectKey: string
  fileName: string
  contentType?: string | null
  sizeBytes: number
  digest: ContentDigest
}

// [spec: cloud-drives/instant-cross]
export async function instantTransferFromDigest(
  deps: StorageDeps,
  credentialsSecret: string,
  input: InstantTransferInput,
): Promise<InstantTransferOutcome> {
  const { config } = await resolveStorageConfig(deps, credentialsSecret, input.storageId)
  const gateway = requireStorageGateway(deps, config.kind)
  const digests = digestOnlyHashes(gateway, input.digest)
  if (!digests) return { kind: 'miss' }

  let created: Awaited<ReturnType<StorageGateway['createMultipartUpload']>>
  try {
    created = await gateway.createMultipartUpload(config, {
      objectKey: input.objectKey,
      fileName: input.fileName,
      totalBytes: input.sizeBytes,
      partSizeBytes: Math.min(DEFAULT_PART_SIZE_BYTES, Math.max(1, input.sizeBytes)),
      ...(input.contentType ? { contentType: input.contentType } : {}),
      digests,
    })
  } catch (error) {
    if (error instanceof DriveProofRequired) return { kind: 'miss' }
    throw error
  }
  if (created.instant !== true) {
    await gateway
      .abortMultipartUpload(config, {
        objectKey: input.objectKey,
        providerUploadId: created.providerUploadId,
      })
      .catch(() => undefined)
    return { kind: 'miss' }
  }
  return { kind: 'hit', objectKey: input.objectKey, resultEtag: created.resultEtag ?? null }
}

// [spec: cloud-drives/instant-cross]
export function reusesShareDigest(
  target: StorageGateway | undefined,
  algorithm: ContentDigest['algorithm'] | undefined,
): boolean {
  const request = target?.digests
  return Boolean(
    algorithm &&
      request &&
      request.partSizeBytes === undefined &&
      request.algorithms.length === 1 &&
      request.algorithms[0] === algorithm,
  )
}

function digestOnlyHashes(gateway: StorageGateway, digest: ContentDigest): DriveHashes | null {
  if (!reusesShareDigest(gateway, digest.algorithm)) return null
  const hashes: DriveHashes = {}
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
  return hashes
}
