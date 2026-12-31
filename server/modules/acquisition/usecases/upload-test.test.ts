import { createHash } from 'node:crypto'
import type { Env } from '@server/env'
import { encryptConnectorPayload } from '@server/modules/platform'
import type { UploadTest } from '@shared/node-channel'
import { Hono } from 'hono'
import { afterEach, expect, it, vi } from 'vitest'
import { registerUploadTestPart } from '../http/download-uploads'
import type { AcquisitionEnv } from '../http/env'
import { registerUploadTests } from '../http/upload-tests'
import type { Deps } from './deps'

afterEach(() => vi.unstubAllGlobals())

async function fixture(kind = 'uc') {
  const secret = 'x'.repeat(32)
  const env = { PUBLIC_APP_ORIGIN: 'https://app.test', connectorCredentialsSecret: secret } as Env
  const app = new Hono<AcquisitionEnv>()
  const storageId = crypto.randomUUID(),
    downloaderId = crypto.randomUUID()
  const storage = {
    id: storageId,
    kind,
    prefix: 'library',
    options: {},
    credentialsEncrypted: await encryptConnectorPayload(secret, { driveSession: 'cookie' }),
  }
  const abortMultipartUpload = vi.fn(async () => {})
  const createMultipartUpload = vi.fn(async (_config: unknown, _input: { digests: { md5: string } }) => ({
    providerUploadId: 'pending',
  }))
  const url = 'https://ul-sz.pds.uc.cn/part'
  const gateway = {
    createMultipartUpload,
    abortMultipartUpload,
    presignUploadPart: async () => ({
      url,
      method: 'PUT',
      headers: { Authorization: 'OSS signed' },
      expiresAt: Date.now() + 60000,
    }),
  }
  const send = vi.fn(async (target: string, init?: RequestInit) => {
    if (!init) return new Response('colo=HKG\n')
    if (target.includes('cdn-cgi')) return new Response('colo=HKG\n')
    const data = await new Response(init.body).arrayBuffer()
    expect(createHash('md5').update(new Uint8Array(data)).digest('hex')).toBe(
      createMultipartUpload.mock.calls[0][1].digests.md5,
    )
    return new Response(null, { headers: { etag: 'part' } })
  })
  vi.stubGlobal(
    'FixedLengthStream',
    class extends TransformStream {
      constructor(_size: number) {
        super()
      }
    },
  )
  vi.stubGlobal('fetch', send)
  const testUpload = vi.fn(async (id: string, input: UploadTest) => {
    expect(id).toBe(downloaderId)
    const data = Buffer.alloc(input.size, Buffer.from(input.seed, 'hex'))
    if (input.url !== url) {
      const r = await app.request(
        input.url.replace('/api/', '/'),
        { method: 'PUT', headers: { ...input.headers, 'content-length': String(input.size) }, body: data },
        env,
      )
      if (r.status !== 204) throw Error('failed')
    }
    return { elapsedMs: 1000, colo: 'YYZ' }
  })
  const deps = {
    storagesRepo: { getEnabled: async () => storage },
    storageGateways: { uc: gateway },
    driveRelay: () => send,
    downloadersRepo: { getEnabled: async () => ({}) },
    downloaderHub: { getStatus: async () => ({ online: true }), testUpload },
  } as unknown as Deps
  app.use('*', async (c, next) => {
    c.set('deps', deps)
    c.set('principal', { role: 'admin' } as AcquisitionEnv['Variables']['principal'])
    await next()
  })
  registerUploadTests(app)
  registerUploadTestPart(app)
  const run = (route: string) =>
    app.request(
      `/storages/${storageId}/upload-tests`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ route, downloaderId }),
      },
      env,
    )
  return { app, env, run, testUpload, abortMultipartUpload, send, url }
}

it.each([
  ['direct', null],
  ['airtrove', 'YYZ'],
  ['apac-se', 'HKG'],
])('[spec: upload-lines/measure] times %s from the node and discards the upload', async (route, colo) => {
  const f = await fixture()
  const r = await f.run(route as string)
  expect(await r.json()).toEqual({ sizeBytes: 4194304, elapsedMs: 1000, colo })
  expect(f.abortMultipartUpload).toHaveBeenCalledExactlyOnceWith(expect.anything(), {
    providerUploadId: 'pending',
    objectKey: expect.stringMatching(/^library\/airtrove-test-/u),
  })
  const input = f.testUpload.mock.calls[0][1]
  if (route === 'direct') expect(input.url).toBe(f.url)
  else {
    expect(f.send).toHaveBeenCalledWith(
      f.url,
      expect.objectContaining({ method: 'PUT', headers: { Authorization: 'OSS signed' } }),
    )
    expect(JSON.stringify(input)).not.toContain('OSS signed')
    const invalid = await f.app.request(
      input.url.replace('/api/', '/'),
      { method: 'PUT', headers: { ...input.headers, 'content-length': '1' }, body: 'x' },
      f.env,
    )
    expect(invalid.status).toBe(401)
  }
})
it('reports an old node and retries cleanup even on a failed transfer', async () => {
  const f = await fixture()
  f.testUpload.mockRejectedValueOnce(Error('unsupported'))
  f.abortMultipartUpload.mockRejectedValueOnce(Error('temporary'))
  expect((await f.run('direct')).status).toBe(409)
  expect(f.abortMultipartUpload).toHaveBeenCalledTimes(2)
})

it('does not leave a test upload on a Quark connection that cannot abort it', async () => {
  const f = await fixture('quark')
  expect((await f.run('direct')).status).toBe(422)
  expect(f.testUpload).not.toHaveBeenCalled()
})
