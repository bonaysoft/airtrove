import { Buffer } from 'node:buffer'
import { createHash, randomBytes } from 'node:crypto'
import { decryptConnectorPayload, encryptConnectorPayload } from '@server/modules/platform'
import { libraryRoot, requireStorageGateway, resolveStorageConfig } from '@server/modules/storage'
import { type UploadRoute, uploadRoutesOf } from '@shared/types/storage'
import type { Deps } from './deps'
import { sendGrantedPart } from './upload-relay'

const size = 4 * 1024 * 1024
interface TestGrant {
  purpose: 'upload-test'
  id: string
  expiresAt: number
  route: UploadRoute
  size: number
  url: string
  headers?: Record<string, string>
}

export async function measureUpload(
  deps: Deps,
  secret: string,
  resourceUrl: string,
  storageId: string,
  downloaderId: string,
  route: UploadRoute,
) {
  const hub = deps.downloaderHub
  if (!hub?.testUpload || !(await deps.downloadersRepo.getEnabled(downloaderId))) throw Error('offline')
  const status = await hub.getStatus(downloaderId)
  if (!status.online) throw Error('offline')
  if (status.supportsUploadTest === false) throw Error('unsupported')
  const { config } = await resolveStorageConfig(deps, secret, storageId)
  if ((config.kind === 'quark' && !config.options.cookieCloud) || !uploadRoutesOf(config.kind).includes(route))
    throw Error('unsupported-drive')
  const gateway = requireStorageGateway(deps, config.kind)
  const seed = randomBytes(32)
  const block = Buffer.alloc(65536, seed)
  const digest = (algorithm: string) => {
    const hash = createHash(algorithm)
    for (let n = 0; n < size; n += block.length) hash.update(block)
    return hash.digest('hex')
  }
  const id = crypto.randomUUID()
  const fileName = `airtrove-test-${id}.bin`
  const objectKey = [libraryRoot(config), fileName].filter(Boolean).join('/')
  const upload = await gateway.createMultipartUpload(config, {
    objectKey,
    fileName,
    totalBytes: size,
    partSizeBytes: size,
    digests: { md5: digest('md5'), sha1: digest('sha1') },
  })
  const ref = { objectKey, providerUploadId: upload.providerUploadId }
  try {
    const partSizeBytes = upload.partSizeBytes ?? size
    if (upload.instant || partSizeBytes < size) throw Error('unsupported-drive')
    const grant =
      upload.initialParts?.find((p) => p.partNumber === 1) ??
      (await gateway.presignUploadPart(config, {
        ...ref,
        partNumber: 1,
        totalBytes: size,
        partSizeBytes,
        expiresInSeconds: 120,
      }))
    if (grant.method !== 'PUT') throw Error('unsupported-drive')
    const { url, headers = {} } = grant
    const token =
      route === 'direct'
        ? null
        : await encryptConnectorPayload(secret, {
            purpose: 'upload-test',
            id,
            route,
            size,
            url,
            headers,
            expiresAt: Math.min(grant.expiresAt, Date.now() + 90000),
          } satisfies TestGrant)
    const result = await hub.testUpload(downloaderId, {
      seed: seed.toString('hex'),
      size,
      ...(token
        ? { url: `${resourceUrl}/upload-test-parts/${id}`, headers: { Authorization: `Bearer ${token}` } }
        : { url, headers }),
    })
    let colo = route === 'airtrove' ? result.colo : null
    if (route !== 'direct' && route !== 'airtrove' && deps.driveRelay) {
      const trace = await deps
        .driveRelay(route)('https://www.cloudflare.com/cdn-cgi/trace', { signal: AbortSignal.timeout(3000) })
        .then((r) => r.text())
        .catch(() => '')
      colo = /^colo=([A-Z]{3})$/mu.exec(trace)?.[1] ?? null
    }
    return { elapsedMs: result.elapsedMs, colo, sizeBytes: size }
  } finally {
    await gateway.abortMultipartUpload(config, ref).catch(() => gateway.abortMultipartUpload(config, ref))
  }
}

export async function forwardTest(
  deps: Deps,
  secret: string,
  id: string,
  token: string,
  body: ReadableStream<Uint8Array>,
  length: number,
  localColo: string | undefined,
) {
  const grant = (await decryptConnectorPayload(secret, token).catch(() => null)) as TestGrant | null
  if (grant?.purpose !== 'upload-test' || grant.id !== id || grant.expiresAt <= Date.now() || length !== grant.size)
    return null
  const response = await sendGrantedPart(deps, grant.route, grant, body, length)
  await response.body?.cancel()
  if (![200, 201, 204].includes(response.status)) throw Error('upload failed')
  return { colo: grant.route === 'airtrove' ? localColo : undefined }
}
