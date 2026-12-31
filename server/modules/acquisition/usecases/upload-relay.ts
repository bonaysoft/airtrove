import { ResourceConflictError, ResourceUpstreamError, StaleWriteError } from '@server/kernel/errors'
import { hashSecret } from '@server/modules/identity'
import { decryptConnectorPayload } from '@server/modules/platform'
import { resolveStorageConfig, type StorageConfig, type StorageGateway } from '@server/modules/storage'
import { type DownloadUploadPartGrant, type UploadRoute, uploadRoutesOf } from '@shared/types/storage'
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
  destination?: { route: UploadRoute; url: string; headers?: Record<string, string> }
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
  if (!gateway.relayPart) throw new UploadTokenScopeMismatchError()
  const held = new Set(upload.completedParts.map(({ partNumber }) => partNumber))
  return sealParts(
    config,
    scope,
    upload,
    partNumbers.filter((n) => !held.has(n)).map((partNumber) => ({ partNumber })),
  )
}

async function sealParts(
  config: StorageConfig,
  scope: GrantScope,
  upload: DownloadUploadRecord,
  parts: Array<{ partNumber: number; destination?: PartGrant['destination']; expiresAt?: number }>,
) {
  const vault = config.uploadState
  if (
    !vault ||
    !scope.resourceUrl ||
    scope.storageId !== vault.storageId ||
    scope.storageId !== upload.storageId ||
    scope.downloadId !== upload.downloadId
  )
    throw new UploadTokenScopeMismatchError()
  const limit = Math.min(scope.exp, upload.expiresAt, Date.now() + 15 * 60_000)
  const session = await hashSecret(upload.providerUploadId)
  return Promise.all(
    parts.map(async ({ partNumber, destination, expiresAt: deadline }) => {
      const expiresAt = Math.min(limit, deadline ?? limit)
      const size = sizeOf(upload, partNumber)
      const sealed = await vault.seal({
        purpose: 'drive-upload-part',
        destination,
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

export function pipelineRegion(kind: StorageConfig['kind'], upload: DownloadUploadRecord) {
  const route = upload.uploadRoute
  return kind === 'aliyundrive' &&
    route &&
    route !== 'direct' &&
    route !== 'airtrove' &&
    upload.partCount > 1 &&
    upload.partSizeBytes <= 8 * 1024 * 1024
    ? route
    : undefined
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
    input.size > (grant.destination ? 100 : 4) * 1024 * 1024 ||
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
  if (!grant.destination && !(await deps.leases.acquire(key, owner, now, now + 5 * 60_000)))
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
    if (upload.status !== 'open' || upload.expiresAt <= Date.now() || download.status !== 'running')
      throw new ResourceConflictError('This upload is closed.')
    if (grant.destination) {
      if (upload.uploadRoute !== grant.destination.route) throw new UploadTokenScopeMismatchError()
      const region = pipelineRegion(grant.kind, upload)
      const send = region
        ? deps.driveRelay?.(region, { session: grant.session, part: grant.partNumber, expiresAt: upload.expiresAt })
        : undefined
      const response = await sendGrantedPart(
        deps,
        grant.destination.route,
        grant.destination,
        input.body,
        input.size,
        send,
      )
      await response.body?.cancel()
      if (!response.ok) return new Response(null, { status: response.status })
      const etag = response.headers.get('ETag')
      if (!etag && grant.kind === 'aliyundrive') return `"part-${input.partNumber}-${input.size}"`
      if (!etag) throw new ResourceUpstreamError('The drive did not confirm this part.')
      return etag
    }
    const held = new Set(upload.completedParts.map((part) => part.partNumber))
    let next = 1
    while (held.has(next)) next++
    if (grant.partNumber !== next)
      throw new ResourceConflictError('This upload is closed or the part is out of sequence.')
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
    if (!grant.destination) await deps.leases.release(key, owner, Date.now())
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

// [spec: upload-lines/route]
export async function routeGrants(
  config: StorageConfig,
  scope: GrantScope,
  upload: DownloadUploadRecord,
  parts: DownloadUploadPartGrant[],
) {
  const route = upload.uploadRoute ?? 'direct'
  if (route === 'direct') return parts
  if (!uploadRoutesOf(config.kind).includes(route)) throw new UploadTokenScopeMismatchError()
  return sealParts(
    config,
    scope,
    upload,
    parts.map(({ method, url, headers, partNumber, expiresAt }) => {
      if (method !== 'PUT' || !url.startsWith('https://')) throw new UploadTokenScopeMismatchError()
      return { partNumber, expiresAt, destination: { route, url, headers } }
    }),
  )
}

export async function sendGrantedPart(
  deps: Pick<Deps, 'driveRelay'>,
  route: UploadRoute,
  grant: { url: string; headers?: Record<string, string> },
  body: ReadableStream<Uint8Array>,
  size: number,
  send = route === 'airtrove' ? fetch : route === 'direct' ? undefined : deps.driveRelay?.(route),
): Promise<Response> {
  if (!send) throw new ResourceUpstreamError('The upload line is not configured.')
  const { readable, writable } = new FixedLengthStream(size)
  const sent = body.pipeTo(writable)
  const [response] = await Promise.all([
    send(grant.url, { method: 'PUT', headers: grant.headers, body: readable, redirect: 'manual' }),
    sent,
  ]).catch(() => {
    throw new ResourceUpstreamError('The drive did not receive the upload part.')
  })
  if (response.status >= 300 && response.status < 400) {
    await response.body?.cancel()
    throw new ResourceUpstreamError('The drive redirected an upload part.')
  }
  return response
}
