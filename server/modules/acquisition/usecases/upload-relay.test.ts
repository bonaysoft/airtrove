import { ResourceConflictError } from '@server/kernel/errors'
import { decryptConnectorPayload, encryptConnectorPayload } from '@server/modules/platform'
import { createMemoryLeases } from '@server/modules/platform/testing'
import type { StorageConfig } from '@server/modules/storage'
import { expect, it, vi } from 'vitest'
import type { DownloadUploadRecord } from '../ports'
import type { Deps } from './deps'
import { InvalidDownloadUploadTokenError, UploadTokenScopeMismatchError } from './download-upload-token'
import { exactBody, relayGrants, relayUploadPart, routeGrants, verifyRelayedParts } from './upload-relay'

const part = (...data: number[]) =>
  new ReadableStream<Uint8Array>({
    start(c) {
      c.enqueue(new Uint8Array(data))
      c.close()
    },
  })
const secret = 'secret-at-least-thirty-two-bytes-long'
const value = 'abc12345678901234567890123456789'
const etag = `"${value}"`

async function setup() {
  const scope = {
    downloadId: 'download',
    storageId: 'store',
    userId: 'admin',
    downloaderId: 'node',
    exp: Date.now() + 100000,
    resourceUrl: 'https://app.test/api',
  }
  const config = {
    kind: 'baidu',
    uploadState: { storageId: 'store', seal: (v: unknown) => encryptConnectorPayload(secret, v) },
  } as StorageConfig
  const upload = {
    downloadId: scope.downloadId,
    id: 'upload',
    storageId: 'store',
    status: 'open',
    providerUploadId: 'private',
    objectKey: 'Movie',
    expiresAt: scope.exp,
    totalBytes: 10,
    partSizeBytes: 4,
    partCount: 3,
    completedParts: [{ partNumber: 2, etag }],
  } as DownloadUploadRecord
  const download = { storageId: scope.storageId, downloaderId: 'node', status: 'running' }
  const recordPart = vi.fn(async () => true)
  const relay = vi.fn(async (_config: StorageConfig, input: { body: ReadableStream<Uint8Array> }) => {
    await new Response(input.body).bytes()
    return value
  })
  const leases = createMemoryLeases()
  const storage = {
    id: 'store',
    kind: 'baidu',
    credentialsEncrypted: await encryptConnectorPayload(secret, { driveSession: 'account token' }),
  }
  const deps = {
    leases,
    downloadUploadsRepo: { get: async () => upload, recordPart },
    downloadsRepo: { get: async () => download },
    storagesRepo: { getEnabled: async () => storage },
    storageGateways: { baidu: { relayPart: relay } },
  } as unknown as Deps
  const gateway = { relayPart: relay }
  const grants = await relayGrants(gateway, config, scope, upload, [1, 3])
  const request = (index = 0) => ({
    downloadId: scope.downloadId,
    uploadId: upload.id,
    partNumber: grants[index].partNumber,
    token: grants[index].headers?.Authorization.split('part_')[1] ?? '',
    size: index ? 2 : 4,
    body: index ? part(9, 10) : part(1, 2, 3, 4),
  })
  return { gateway, grants, request, relay, upload, scope, download, deps, recordPart, config, storage }
}

it('[spec: cloud-drives/stream] waits for the upstream consumer before pulling bytes from a node', async () => {
  const pull = vi.fn()
  const source = new ReadableStream<Uint8Array>({ pull }, { highWaterMark: 0 })
  const { stream } = exactBody(source, 1)
  await Promise.resolve()
  await Promise.resolve()
  expect(pull).not.toHaveBeenCalled()
  await stream.cancel()
})

it('[spec: cloud-drives/stream] streams with backpressure and refuses long and short bodies', async () => {
  let controller: ReadableStreamDefaultController<Uint8Array> | undefined
  const source = new ReadableStream<Uint8Array>({
    start(c) {
      controller = c
    },
  })
  const { stream, consumed } = exactBody(source, 3)
  const reader = stream.getReader()
  controller?.enqueue(new Uint8Array([1]))
  expect(await reader.read()).toEqual({ done: false, value: new Uint8Array([1]) })
  expect(consumed()).toBe(false)
  controller?.enqueue(new Uint8Array([2, 3]))
  controller?.close()
  expect(await reader.read()).toEqual({ done: false, value: new Uint8Array([2, 3]) })
  expect((await reader.read()).done).toBe(true)
  expect(consumed()).toBe(true)
  for (const length of [1, 3])
    await expect(new Response(exactBody(part(1, 2), length).stream).bytes()).rejects.toBeInstanceOf(
      ResourceConflictError,
    )
  const cancel = vi.fn()
  await exactBody(new ReadableStream({ cancel }), 2).stream.cancel('stop')
  expect(cancel).toHaveBeenCalledWith('stop')
})

it('[spec: cloud-drives/stream] skips preexisting blocks and binds a grant to the task, storage, session and exact bytes', async () => {
  const { gateway, grants, request, relay, upload, scope, download, deps, recordPart, config } = await setup()
  expect(grants[0]).toMatchObject({
    partNumber: 1,
    url: 'https://app.test/api/downloads/download/uploads/upload/parts/1',
    expiresAt: scope.exp,
  })
  expect(JSON.stringify(grants)).not.toMatch(/private|account token/u)
  await expect(relayGrants({}, { ...config, kind: 'quark' }, scope, upload, [1])).rejects.toBeInstanceOf(
    UploadTokenScopeMismatchError,
  )
  for (const patch of [{ downloadId: 'bad' }, { uploadId: 'bad' }, { partNumber: 2 }, { size: 5 }]) {
    await expect(relayUploadPart(deps, secret, { ...request(), ...patch })).rejects.toBeInstanceOf(
      UploadTokenScopeMismatchError,
    )
  }
  await expect(relayUploadPart(deps, secret, { ...request(), token: 'invalid' })).rejects.toBeInstanceOf(
    InvalidDownloadUploadTokenError,
  )
  const [expired] = await relayGrants(gateway, config, { ...scope, exp: Date.now() }, upload, [1])
  await expect(
    relayUploadPart(deps, secret, { ...request(), token: expired.headers?.Authorization.slice(12) ?? '' }),
  ).rejects.toBeInstanceOf(InvalidDownloadUploadTokenError)
  download.storageId = 'other'
  await expect(relayUploadPart(deps, secret, request())).rejects.toBeInstanceOf(UploadTokenScopeMismatchError)
  download.storageId = scope.storageId
  upload.providerUploadId = 'another'
  await expect(relayUploadPart(deps, secret, request())).rejects.toBeInstanceOf(UploadTokenScopeMismatchError)
  upload.providerUploadId = 'private'
  await expect(relayUploadPart(deps, secret, request(1))).rejects.toBeInstanceOf(ResourceConflictError)
  expect(relay).not.toHaveBeenCalled()
  expect(await relayUploadPart(deps, secret, request())).toBe(etag)
  expect(recordPart).toHaveBeenCalledWith(upload, { partNumber: 1, etag })
  upload.completedParts.push({ partNumber: 1, etag })
  await expect(relayUploadPart(deps, secret, request())).rejects.toBeInstanceOf(ResourceConflictError)
  expect(await relayUploadPart(deps, secret, request(1))).toBe(etag)
  expect(relay).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({ size: 2, partNumber: 3 }))
  const all = [1, 2, 3].map((partNumber) => ({ partNumber, etag }))
  expect(() => verifyRelayedParts(upload, all)).toThrow()
  upload.completedParts.push({ partNumber: 3, etag })
  expect(() => verifyRelayedParts(upload, all)).not.toThrow()
  expect(() => verifyRelayedParts(upload, all.slice(0, -1))).toThrow()
  expect(() => verifyRelayedParts(upload, [...all.slice(0, 2), { partNumber: 3, etag: 'other' }])).toThrow()
})

it('fails closed on a busy session, ended task, missing adapter, dangling stream, bad provider reply or stale write', async () => {
  const { request, relay, deps, download, recordPart, storage } = await setup()
  vi.spyOn(deps.leases, 'acquire').mockResolvedValueOnce(false)
  await expect(relayUploadPart(deps, secret, request())).rejects.toThrow('in progress')
  download.status = 'completed'
  await expect(relayUploadPart(deps, secret, request())).rejects.toThrow('closed')
  download.status = 'running'
  storage.kind = 'quark'
  deps.storageGateways!.quark = deps.storageGateways!.baidu
  await expect(relayUploadPart(deps, secret, request())).rejects.toBeInstanceOf(UploadTokenScopeMismatchError)
  storage.kind = 'baidu'
  relay.mockResolvedValueOnce(value)
  await expect(relayUploadPart(deps, secret, request())).rejects.toThrow('did not confirm')
  relay.mockRejectedValueOnce(new Error('leaked token'))
  await expect(relayUploadPart(deps, secret, request())).rejects.toThrow('The drive refused an upload part.')
  expect(recordPart).not.toHaveBeenCalled()
  recordPart.mockResolvedValueOnce(false)
  await expect(relayUploadPart(deps, secret, request())).rejects.toThrow('resource changed')
})

it('rejects the part at the grant expiry time before touching storage', async () => {
  const { deps, request, scope, relay } = await setup()
  const now = vi.spyOn(Date, 'now').mockReturnValue(scope.exp)
  try {
    await expect(relayUploadPart(deps, secret, request())).rejects.toBeInstanceOf(InvalidDownloadUploadTokenError)
    expect(relay).not.toHaveBeenCalled()
  } finally {
    now.mockRestore()
  }
})

it('authorizes only the missing parts of the same upload, including the last partial block', async () => {
  const { gateway, config, scope, upload } = await setup()
  const otherStorage = { ...config, uploadState: { ...config.uploadState!, storageId: 'other' } }
  await expect(relayGrants(gateway, otherStorage, scope, upload, [1])).rejects.toBeInstanceOf(
    UploadTokenScopeMismatchError,
  )
  for (const invalid of [{ resourceUrl: undefined }, { downloadId: 'other' }, { storageId: 'elsewhere' }]) {
    await expect(relayGrants(gateway, config, { ...scope, ...invalid }, upload, [1])).rejects.toBeInstanceOf(
      UploadTokenScopeMismatchError,
    )
  }
  for (const invalid of [{ downloadId: 'other' }, { storageId: 'other' }]) {
    await expect(relayGrants(gateway, config, scope, { ...upload, ...invalid }, [1])).rejects.toBeInstanceOf(
      UploadTokenScopeMismatchError,
    )
  }
  await expect(relayGrants(gateway, { ...config, uploadState: undefined }, scope, upload, [1])).rejects.toBeInstanceOf(
    UploadTokenScopeMismatchError,
  )
  const grants = await relayGrants(gateway, config, scope, upload, [1, 2, 3])
  expect(grants.map((g) => g.partNumber)).toEqual([1, 3])
  expect(grants[1].headers).toMatchObject({ 'Content-Type': 'application/octet-stream' })
  expect(await decryptConnectorPayload(secret, grants[1].headers!.Authorization.slice(12))).toMatchObject({
    size: 2,
    partNumber: 3,
    downloadId: scope.downloadId,
    uploadId: upload.id,
    storageId: scope.storageId,
  })
})

it('enforces the grant size and index independently of the recorded session', async () => {
  const { gateway, deps, scope, upload, request, config, relay } = await setup()
  const max = 4 * 1024 * 1024
  const grant = (await decryptConnectorPayload(secret, request().token)) as Record<string, unknown>
  const acquire = vi.spyOn(deps.leases, 'acquire')
  for (const patch of [{ size: 0 }, { size: max + 1 }, { partNumber: 0 }]) {
    const token = await encryptConnectorPayload(secret, { ...grant, ...patch })
    await expect(relayUploadPart(deps, secret, { ...request(), token, ...patch })).rejects.toBeInstanceOf(
      UploadTokenScopeMismatchError,
    )
  }
  expect(acquire).not.toHaveBeenCalled()
  upload.totalBytes = upload.partSizeBytes = max
  upload.partCount = 1
  upload.completedParts = []
  const [full] = await relayGrants(gateway, config, scope, upload, [1])
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      c.enqueue(new Uint8Array(max))
      c.close()
    },
  })
  expect(
    await relayUploadPart(deps, secret, {
      ...request(),
      size: max,
      body,
      token: full.headers!.Authorization.slice(12),
    }),
  ).toBe(etag)
  expect(relay).toHaveBeenCalledOnce()
  const [key, owner, from, to] = acquire.mock.calls[0]
  expect(key).toBe('upload-part:upload')
  expect(owner).toBeTruthy()
  expect(to - from).toBe(300_000)
})

it('rejects a reassignment, missing record, expired session or changed part layout before forwarding bytes', async () => {
  const { deps, upload, request, download, relay } = await setup()
  const reject = async (update: Partial<Deps> = {}) =>
    expect(relayUploadPart({ ...deps, ...update }, secret, request())).rejects.toBeInstanceOf(
      UploadTokenScopeMismatchError,
    )
  await reject({ downloadUploadsRepo: undefined })
  vi.spyOn(deps.downloadUploadsRepo!, 'get').mockResolvedValueOnce(null)
  await reject()
  vi.spyOn(deps.downloadsRepo, 'get').mockResolvedValueOnce(null)
  await reject()
  await reject({ storageGateways: undefined })
  await reject({ storageGateways: {} })
  download.downloaderId = 'unassigned'
  await reject()
  download.downloaderId = 'node'
  for (const patch of [{ storageId: 'other' }, { partCount: 0 }, { totalBytes: 2 }]) {
    vi.spyOn(deps.downloadUploadsRepo!, 'get').mockResolvedValueOnce({ ...upload, ...patch })
    await reject()
  }
  const now = Date.now()
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now)
  try {
    for (const patch of [{ status: 'completed' as const }, { expiresAt: now }]) {
      vi.spyOn(deps.downloadUploadsRepo!, 'get').mockResolvedValueOnce({ ...upload, ...patch })
      await expect(relayUploadPart(deps, secret, request())).rejects.toBeInstanceOf(ResourceConflictError)
    }
  } finally {
    clock.mockRestore()
  }
  expect(relay).not.toHaveBeenCalled()
})

it('cancels the input on overflow and rejects a premature end', async () => {
  const cancel = vi.fn()
  const source = new ReadableStream<Uint8Array>({
    start(c) {
      c.enqueue(new Uint8Array(3))
    },
    cancel,
  })
  await expect(exactBody(source, 2).stream.getReader().read()).rejects.toThrow('Part body exceeds the granted length.')
  expect(cancel).toHaveBeenCalledOnce()
  await expect(new Response(exactBody(part(1), 2).stream).bytes()).rejects.toThrow('Incomplete part body.')
})

it('rejects a malformed receipt even after a complete body and validates every held part before commit', async () => {
  const { deps, request, relay, recordPart, upload } = await setup()
  for (const invalid of [`x${value}`, `${value}x`, value.slice(1), etag]) {
    relay.mockImplementationOnce(async (_config, input) => {
      await new Response(input.body).bytes()
      return invalid
    })
    await expect(relayUploadPart(deps, secret, request())).rejects.toThrow('did not confirm')
  }
  expect(recordPart).not.toHaveBeenCalled()
  const parts = [1, 2, 3].map((partNumber) => ({ partNumber, etag }))
  upload.completedParts = [...parts, { partNumber: 4, etag }]
  expect(() => verifyRelayedParts(upload, parts)).toThrow('has not received')
  upload.completedParts = parts
  expect(() => verifyRelayedParts(upload, [parts[1], parts[0], parts[2]])).toThrow('has not received')
  expect(() => verifyRelayedParts(upload, [parts[0], parts[1], { partNumber: 3, etag: value }])).toThrow(
    'has not received',
  )
})

it('[spec: upload-lines/route] forwards the granted bytes through Airtrove and strips upstream failures', async () => {
  const { scope, upload, config, deps, request } = await setup()
  const grant = { partNumber: 1, url: 'https://pds.uc.cn/put', method: 'PUT' as const, expiresAt: scope.exp - 1000 }
  const drive = { ...config, kind: 'uc' as const }
  expect(await routeGrants(drive, scope, upload, [grant])).toEqual([grant])
  upload.uploadRoute = 'airtrove'
  await expect(routeGrants(config, scope, upload, [grant])).rejects.toBeInstanceOf(UploadTokenScopeMismatchError)
  await expect(routeGrants(drive, scope, upload, [{ ...grant, url: 'http://example.com' }])).rejects.toBeInstanceOf(
    UploadTokenScopeMismatchError,
  )
  const [sealed] = await routeGrants(drive, scope, upload, [grant])
  expect(sealed.expiresAt).toBe(grant.expiresAt)
  const put = () => relayUploadPart(deps, secret, { ...request(), token: sealed.headers!.Authorization.slice(12) })
  upload.uploadRoute = 'apac-se'
  await expect(put()).rejects.toBeInstanceOf(UploadTokenScopeMismatchError)
  upload.uploadRoute = 'airtrove'
  const statuses = [403, 302, 200, 0]
  vi.stubGlobal(
    'FixedLengthStream',
    class extends TransformStream {
      constructor(size: number) {
        super()
        expect(size).toBe(4)
      }
    },
  )
  vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
    await new Response(init.body).bytes()
    const status = statuses.shift()
    if (!status) throw Error('sensitive')
    return new Response('provider information', { status, headers: { Location: 'https://untrusted.test' } })
  })
  try {
    const refused = await put()
    expect(refused).toBeInstanceOf(Response)
    if (typeof refused !== 'string') {
      expect(refused.status).toBe(403)
      expect(refused.headers.has('Location')).toBe(false)
      expect(await refused.text()).toBe('')
    }
    await expect(put()).rejects.toThrow('redirected')
    await expect(put()).rejects.toThrow('did not confirm')
    await expect(put()).rejects.toThrow('did not receive')
  } finally {
    vi.unstubAllGlobals()
  }
})
