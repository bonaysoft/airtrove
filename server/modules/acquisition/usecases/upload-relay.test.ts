import { ResourceConflictError } from '@server/kernel/errors'
import { encryptConnectorPayload } from '@server/modules/platform'
import { createMemoryLeases } from '@server/modules/platform/testing'
import type { StorageConfig } from '@server/modules/storage'
import { expect, it, vi } from 'vitest'
import type { DownloadUploadRecord } from '../ports'
import type { Deps } from './deps'
import { InvalidDownloadUploadTokenError, UploadTokenScopeMismatchError } from './download-upload-token'
import { exactBody, relayGrants, relayUploadPart, verifyRelayedParts } from './upload-relay'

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
  const grants = await relayGrants(config, scope, upload, [1, 3])
  const request = (index = 0) => ({
    downloadId: scope.downloadId,
    uploadId: upload.id,
    partNumber: grants[index].partNumber,
    token: grants[index].headers?.Authorization.split('part_')[1] ?? '',
    size: index ? 2 : 4,
    body: index ? part(9, 10) : part(1, 2, 3, 4),
  })
  return { grants, request, relay, upload, scope, download, deps, recordPart, config, storage }
}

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
  const { grants, request, relay, upload, scope, download, deps, recordPart, config } = await setup()
  expect(grants[0]).toMatchObject({
    partNumber: 1,
    url: 'https://app.test/api/downloads/download/uploads/upload/parts/1',
    expiresAt: scope.exp,
  })
  expect(JSON.stringify(grants)).not.toMatch(/private|account token/u)
  await expect(relayGrants({ ...config, kind: 'quark' }, scope, upload, [1])).rejects.toBeInstanceOf(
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
  const [expired] = await relayGrants(config, { ...scope, exp: Date.now() }, upload, [1])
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
