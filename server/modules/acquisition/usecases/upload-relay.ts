import { ResourceConflictError, ResourceUpstreamError, StaleWriteError } from '@server/kernel/errors'
import { hashSecret } from '@server/modules/identity'
import { decryptConnectorPayload } from '@server/modules/platform'
import { resolveStorageConfig, type StorageConfig, type StorageGateway } from '@server/modules/storage'
import type { DownloadUploadPartGrant } from '@shared/types/storage'
import type { DownloadUploadPartRecord, DownloadUploadRecord } from '../ports'
import type { Deps } from './deps'
import {
  type DownloadUploadTokenClaims,
  InvalidDownloadUploadTokenError,
  UploadTokenScopeMismatchError,
} from './download-upload-token'

export type GrantScope = DownloadUploadTokenClaims & { resourceUrl?: string }

interface PartGrant extends Omit<DownloadUploadTokenClaims, 'exp'> {
  purpose: 'drive-upload-part'
  kind: StorageConfig['kind']
  uploadId: string
  session: string
  partNumber: number
  size: number
  expiresAt: number
}

function sizeOf(upload: DownloadUploadRecord, partNumber: number) {
  return Math.min(upload.partSizeBytes, upload.totalBytes - (partNumber - 1) * upload.partSizeBytes)
}

export async function relayGrants(
  gateway: Pick<StorageGateway, 'relayPart'>,
  config: StorageConfig,
  scope: GrantScope,
  upload: DownloadUploadRecord,
  partNumbers: number[],
): Promise<DownloadUploadPartGrant[]> {
  const vault = config.uploadState
  if (
    !gateway.relayPart ||
    !vault ||
    !scope.resourceUrl ||
    scope.storageId !== vault.storageId ||
    scope.storageId !== upload.storageId ||
    scope.downloadId !== upload.downloadId
  )
    throw new UploadTokenScopeMismatchError()
  const expiresAt = Math.min(scope.exp, upload.expiresAt, Date.now() + 15 * 60_000)
  const session = await hashSecret(upload.providerUploadId)
  const held = new Set(upload.completedParts.map(({ partNumber }) => partNumber))
  return Promise.all(
    partNumbers
      .filter((number) => !held.has(number))
      .map(async (partNumber) => {
        const size = sizeOf(upload, partNumber)
        const sealed = await vault.seal({
          purpose: 'drive-upload-part',
          kind: config.kind,
          downloadId: scope.downloadId,
          storageId: scope.storageId,
          downloaderId: scope.downloaderId,
          userId: scope.userId,
          uploadId: upload.id,
          session,
          partNumber,
          size,
          expiresAt,
        } satisfies PartGrant)
        return {
          url: `${scope.resourceUrl}/downloads/${upload.downloadId}/uploads/${upload.id}/parts/${partNumber}`,
          method: 'PUT' as const,
          partNumber,
          expiresAt,
          headers: { Authorization: `Bearer part_${sealed}`, 'Content-Type': 'application/octet-stream' },
        }
      }),
  )
}

// [spec: cloud-drives/stream]
export function exactBody(body: ReadableStream<Uint8Array>, length: number) {
  const reader = body.getReader()
  let remaining = length
  let complete = false
  const stream = new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        const result = await reader.read()
        if (result.done) {
          if (remaining !== 0) throw new ResourceConflictError('Incomplete part body.')
          complete = true
          controller.close()
          return
        }
        remaining -= result.value.byteLength
        if (remaining < 0) {
          await reader.cancel()
          throw new ResourceConflictError('Part body exceeds the granted length.')
        }
        controller.enqueue(result.value)
      },
      cancel(reason) {
        return reader.cancel(reason)
      },
    },
    { highWaterMark: 0 },
  )
  return { stream, consumed: () => complete }
}

export async function relayUploadPart(
  deps: Deps,
  secret: string,
  input: {
    downloadId: string
    uploadId: string
    partNumber: number
    token: string
    size: number
    body: ReadableStream<Uint8Array>
  },
) {
  const grant = (await decryptConnectorPayload(secret, input.token).catch(() => null)) as PartGrant | null
  if (grant?.purpose !== 'drive-upload-part' || !Number.isSafeInteger(grant.expiresAt) || grant.expiresAt <= Date.now())
    throw new InvalidDownloadUploadTokenError()
  if (
    input.size <= 0 ||
    input.size > 4 * 1024 * 1024 ||
    input.partNumber < 1 ||
    grant.downloadId !== input.downloadId ||
    grant.uploadId !== input.uploadId ||
    grant.partNumber !== input.partNumber ||
    grant.size !== input.size
  )
    throw new UploadTokenScopeMismatchError()
  const key = `upload-part:${grant.uploadId}`
  const owner = crypto.randomUUID()
  const now = Date.now()
  if (!(await deps.leases.acquire(key, owner, now, now + 5 * 60_000)))
    throw new ResourceConflictError('An upload part is already in progress.')
  try {
    const repo = deps.downloadUploadsRepo
    if (!repo) throw new UploadTokenScopeMismatchError()
    const upload = await repo.get(grant.downloadId, grant.uploadId)
    const download = await deps.downloadsRepo.get(grant.userId, grant.downloadId)
    if (
      !upload ||
      !download ||
      download.storageId !== grant.storageId ||
      download.downloaderId !== grant.downloaderId ||
      upload.storageId !== grant.storageId ||
      grant.session !== (await hashSecret(upload.providerUploadId)) ||
      grant.partNumber > upload.partCount ||
      grant.size !== sizeOf(upload, grant.partNumber)
    )
      throw new UploadTokenScopeMismatchError()
    const held = new Set(upload.completedParts.map((part) => part.partNumber))
    let next = 1
    while (held.has(next)) next++
    if (
      upload.status !== 'open' ||
      upload.expiresAt <= Date.now() ||
      download.status !== 'running' ||
      grant.partNumber !== next
    ) {
      throw new ResourceConflictError('This upload is closed or the part is out of sequence.')
    }
    const { config } = await resolveStorageConfig(deps, secret, grant.storageId)
    const relay = grant.kind === config.kind && deps.storageGateways?.[config.kind]?.relayPart
    if (!relay) throw new UploadTokenScopeMismatchError()
    const { stream, consumed } = exactBody(input.body, grant.size)
    const value = await relay(config, {
      objectKey: upload.objectKey,
      providerUploadId: upload.providerUploadId,
      partNumber: grant.partNumber,
      size: grant.size,
      body: stream,
    }).catch(() => {
      throw new ResourceUpstreamError('The drive refused an upload part.')
    })
    if (!consumed() || !/^[a-f\d]{32}$/iu.test(value))
      throw new ResourceUpstreamError('The drive did not confirm this part.')
    const etag = `"${value}"`
    if (!(await repo.recordPart(upload, { partNumber: grant.partNumber, etag }))) throw new StaleWriteError()
    return etag
  } finally {
    await deps.leases.release(key, owner, Date.now())
  }
}

export function verifyRelayedParts(upload: DownloadUploadRecord, parts: DownloadUploadPartRecord[]) {
  const held = new Map(upload.completedParts.map((part) => [part.partNumber, part.etag]))
  if (
    held.size !== upload.partCount ||
    parts.length !== upload.partCount ||
    parts.some(({ partNumber, etag }, index) => partNumber !== index + 1 || held.get(partNumber) !== etag)
  ) {
    throw new ResourceConflictError('The instance has not received these upload parts.')
  }
}
