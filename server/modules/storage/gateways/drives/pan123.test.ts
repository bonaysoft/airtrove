import { input, MiB, movie, parts, upstream } from '@server/test-support/guangya-mobile-pan123-tianyi-fixtures'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { StorageConfig } from '../../ports'
import { pan123StorageGateway as gateway, pan123Token } from './pan123'

const token = 'account.token.secret'
const origin = 'https://open-api.123pan.com'
const cdn = 'https://download-cdn.cjjd19.com/movie?sig=read'
const etag = input.hashes.md5
const file = { fileId: 42, filename: movie.name, type: 0, size: movie.sizeBytes, etag, trashed: 0 }
const upload = {
  objectKey: movie.name,
  fileName: movie.name,
  totalBytes: file.size,
  partSizeBytes: MiB,
  digests: { md5: etag },
}
const ok = (data: unknown) => ({ code: 0, data })
const page = (...fileList: unknown[]) => ok({ lastFileId: -1, fileList })
const transfer = ok({ reuse: false, preuploadID: 'task', sliceSize: 16 * MiB, fileID: 0 })
const url = 'https://m74.123624.com/part?sig='
function setup(...responses: unknown[]) {
  const { context, calls } = upstream(token, ...responses)
  vi.stubGlobal('fetch', context.fetch)
  const config: StorageConfig = {
    kind: '123pan',
    bucket: '',
    region: 'auto',
    endpoint: '',
    prefix: '',
    options: { forcePathStyle: true },
    credentials: { driveSession: token },
    uploadState: {
      storageId: 'test',
      seal: async (value) => JSON.stringify(value),
      open: async (value) => JSON.parse(value),
    },
  }
  return { config, calls }
}
afterEach(() => {
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

describe('123 Pan open platform', () => {
  it('[spec: cloud-drives/providers] obtains a renewable developer token using only the client credentials', async () => {
    const expiredAt = '2099-03-23T15:48:37+08:00'
    const { context, calls } = upstream('', ok({ accessToken: token, expiredAt }))
    vi.stubGlobal('fetch', context.fetch)
    expect(await gateway.authorizeApplication!('client', 'secret')).toEqual({
      accessToken: token,
      expiresAt: Date.parse(expiredAt),
    })
    const [call] = calls
    expect(call.url.href).toBe(`${origin}/api/v1/access_token`)
    expect(call.method).toBe('POST')
    expect(call.redirect).toBe('manual')
    expect(call.headers.get('Platform')).toBe('open_platform')
    expect(call.headers.has('Authorization')).toBe(false)
    expect(JSON.parse(call.body)).toEqual({ clientID: 'client', clientSecret: 'secret' })
  })
  it.each([
    'invalid',
    '2020-01-01T00:00:00Z',
  ])('[spec: cloud-drives/providers] rejects unusable expiry %s', async (expiredAt) => {
    const { context } = upstream('', ok({ accessToken: token, expiredAt }))
    await expect(pan123Token('client', 'secret', context.fetch)).rejects.toMatchObject({ reason: 'invalid' })
  })
  it('[spec: cloud-drives/providers] skips trash and preserves large cursor and file ids through playback', async () => {
    const id = '9223372036854775689'
    const { config, calls } = setup(
      JSON.stringify(ok({ lastFileId: 'id', fileList: [{ ...file, trashed: 1 }] })).replace('"id"', id),
      JSON.stringify(page(file)).replace('42', id),
      ok({ downloadUrl: cdn }),
    )
    expect(await gateway.createDownloadRequest!(config, { objectKey: movie.name })).toEqual({
      url: cdn,
      headers: {},
      getOnly: true,
    })
    expect(calls.map((c) => c.url.href)).toEqual([
      `${origin}/api/v2/file/list?parentFileId=0&limit=100`,
      `${origin}/api/v2/file/list?parentFileId=0&limit=100&lastFileId=${id}`,
      `${origin}/api/v1/file/download_info?fileId=${id}`,
    ])
    for (const c of calls) {
      expect(c.method).toBe('GET')
      expect(c.headers.get('Authorization')).toBe(`Bearer ${token}`)
      expect(c.headers.get('Platform')).toBe('open_platform')
      expect(c.headers.has('Cookie')).toBe(false)
      expect(c.redirect).toBe('manual')
    }
    expect(gateway.transferShare).toBeTypeOf('function')
  })
  it('[spec: cloud-drives/providers] keeps 123 refusal details when playback cannot get a download URL', async () => {
    const { config } = setup(page(file), { code: 5113, message: 'daily download traffic exceeded', data: null })
    await expect(gateway.createDownloadRequest!(config, { objectKey: movie.name })).rejects.toMatchObject({
      reason: 'rejected',
      detail: '5113: daily download traffic exceeded',
      message: 'The drive refused the operation. (5113: daily download traffic exceeded)',
    })
  })
  it('[spec: cloud-drives/providers] creates a directory and verifies instant upload by id, size and md5', async () => {
    const { config, calls } = setup(page(), ok({ dirID: 12 }), page(), ok({ reuse: true, fileID: 42 }), page(file))
    expect(await gateway.createMultipartUpload(config, { ...upload, objectKey: input.objectKey })).toEqual({
      instant: true,
      providerUploadId: '42',
      resultEtag: etag,
    })
    expect(calls[1].url.pathname).toBe('/upload/v1/file/mkdir')
    expect(JSON.parse(calls[1].body)).toEqual({ parentID: 0, name: 'Movies' })
    expect(calls[3].url.pathname).toBe('/upload/v1/file/create')
    expect(JSON.parse(calls[3].body)).toEqual({ parentFileID: 12, filename: movie.name, size: file.size, etag })
  })
  it('[spec: cloud-drives/instant] counts content already at the target path as already there', async () => {
    const { config, calls } = setup(page(file))
    expect(await gateway.createMultipartUpload(config, upload)).toEqual({
      instant: true,
      providerUploadId: '42',
      resultEtag: etag,
    })
    expect(calls.map((c) => c.url.pathname)).toEqual(['/api/v2/file/list'])
  })
  it.each([
    ['a different md5', { ...file, etag: 'ef'.repeat(16) }],
    ['a different size', { ...file, size: 76 }],
  ])('[spec: cloud-drives/instant] refuses a file already at the target path with %s', async (_label, existing) => {
    const { config, calls } = setup(page(existing))
    await expect(gateway.createMultipartUpload(config, upload)).rejects.toMatchObject({ reason: 'conflict' })
    expect(calls.map((c) => c.url.pathname)).toEqual(['/api/v2/file/list'])
  })
  it('[spec: cloud-drives/providers] rejects conflicting reuse', async () => {
    const { config } = setup(page(), ok({ reuse: true, fileID: 42 }), page({ ...file, etag: 'ef'.repeat(16) }))
    await expect(gateway.createMultipartUpload(config, upload)).rejects.toMatchObject({ reason: 'conflict' })
  })
  it('[spec: cloud-drives/providers] grants credential-free PUTs and polls asynchronous completion at one second intervals', async () => {
    vi.useFakeTimers()
    const totalBytes = 16 * MiB + 1
    const { config, calls } = setup(
      page(),
      transfer,
      ok({ presignedURL: `${url}one` }),
      ok({ presignedURL: `${url}two` }),
      ok({ async: true, completed: false, fileID: 0 }),
      ok({ completed: false, fileID: 0 }),
      ok({ completed: true, fileID: 42 }),
      page({ ...file, size: totalBytes }),
    )
    const start = await gateway.createMultipartUpload(config, { ...upload, totalBytes })
    expect(start.partSizeBytes).toBe(16 * MiB)
    const ref = { objectKey: movie.name, providerUploadId: start.providerUploadId }
    const grants = await gateway.presignUploadParts!(config, {
      ...ref,
      totalBytes,
      partSizeBytes: 16 * MiB,
      partNumbers: [1, 2],
      expiresInSeconds: 600,
    })
    expect(grants).toEqual(
      ['one', 'two'].map((sig, i) => ({
        url: url + sig,
        method: 'PUT',
        partNumber: i + 1,
        expiresAt: expect.any(Number),
      })),
    )
    for (const i of [1, 2]) {
      expect(calls[i + 1].url.pathname).toBe('/upload/v1/file/get_upload_url')
      expect(JSON.parse(calls[i + 1].body)).toEqual({ preuploadID: 'task', sliceNo: i })
    }
    const result = gateway.completeMultipartUpload(config, { ...ref, parts })
    await vi.advanceTimersByTimeAsync(1999)
    expect(calls.slice(4).map((c) => c.url.pathname)).toEqual([
      '/upload/v1/file/upload_complete',
      '/upload/v1/file/upload_async_result',
    ])
    await vi.advanceTimersByTimeAsync(1)
    expect(await result).toEqual({ etag })
    for (const c of calls.slice(4, 7)) expect(JSON.parse(c.body)).toEqual({ preuploadID: 'task' })
  })
  it('[spec: cloud-drives/providers] accepts synchronous completion without polling', async () => {
    const { config } = setup(page(), transfer, ok({ async: false, completed: true, fileID: 42 }), page(file))
    const { providerUploadId } = await gateway.createMultipartUpload(config, upload)
    expect(
      await gateway.completeMultipartUpload(config, {
        objectKey: movie.name,
        providerUploadId,
        parts: parts.slice(0, 1),
      }),
    ).toEqual({ etag })
  })
  it.each([
    'https://evil.example/',
    url + token,
  ])('[spec: cloud-drives/providers] refuses unsafe node URLs %s', async (presignedURL) => {
    const { config } = setup(page(), transfer, ok({ presignedURL }))
    const { providerUploadId } = await gateway.createMultipartUpload(config, upload)
    await expect(
      gateway.presignUploadPart(config, {
        ...upload,
        providerUploadId,
        partNumber: 1,
        partSizeBytes: 16 * MiB,
        expiresInSeconds: 600,
      }),
    ).rejects.toMatchObject({ reason: 'invalid' })
  })
  it('[spec: cloud-drives/providers] reports expired authorization without a web login', async () => {
    const { config, calls } = setup({ code: 401 })
    await expect(gateway.probe(config)).rejects.toMatchObject({ reason: 'authorization' })
    expect(calls).toHaveLength(1)
  })
  it.each([
    'https://evil.example/',
    cdn + token,
  ])('[spec: cloud-drives/providers] rejects unsafe playback URL %s', async (downloadUrl) => {
    const { config } = setup(page(file), ok({ downloadUrl }))
    await expect(gateway.createDownloadRequest!(config, { objectKey: movie.name })).rejects.toMatchObject({
      reason: 'invalid',
    })
  })
  it('[spec: cloud-drives/providers] lists only live directories', async () => {
    const folder = { fileId: 12, type: 1, filename: 'Movies', trashed: 0 }
    const { config } = setup(page(folder, { ...folder, fileId: 13, trashed: 1 }, file))
    expect(await gateway.listFolders!(config, { parent: '' })).toEqual([{ name: 'Movies', locator: 'Movies' }])
  })
  it('[spec: cloud-drives/providers] bounds polling without claiming an unconfirmed upload', async () => {
    vi.useFakeTimers()
    const { config, calls } = setup(
      page(),
      transfer,
      ok({ async: true, completed: false, fileID: 0 }),
      ...Array(10).fill(ok({ completed: false, fileID: 0 })),
    )
    const { providerUploadId } = await gateway.createMultipartUpload(config, upload)
    const check = expect(
      gateway.completeMultipartUpload(config, { objectKey: movie.name, providerUploadId, parts: parts.slice(0, 1) }),
    ).rejects.toMatchObject({ reason: 'pending' })
    await vi.advanceTimersByTimeAsync(10000)
    await check
    expect(calls).toHaveLength(13)
  })
})

it('[spec: cloud-drives/uploads] refuses a file beyond the V1 size limit before creating an upload', async () => {
  const { config, calls } = setup(page())
  await expect(
    gateway.createMultipartUpload(config, { ...upload, totalBytes: 10 * 1024 ** 3 + 1 }),
  ).rejects.toMatchObject({ reason: 'rejected' })
  expect(calls.map((c) => c.method)).toEqual(['GET'])
})
