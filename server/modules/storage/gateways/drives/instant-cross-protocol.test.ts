import { upstream as driveUpstream } from '@server/test-support/drive-request-upstream'
import { MiB, upstream as pan123Upstream } from '@server/test-support/guangya-mobile-pan123-tianyi-fixtures'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { StorageConfig } from '../../ports'
import { guangyaStorageGateway } from './guangya'
import { pan123StorageGateway } from './pan123'
import { quarkStorageGateway } from './quark'

const MD5 = 'ab'.repeat(16)

const quarkOk = (data: unknown, metadata: Record<string, unknown> = {}) => ({ status: 200, code: 0, data, metadata })
const quarkToken = quarkOk({ stoken: 'ticket+/=', expired_at: 0 })
const quarkFile = {
  fid: 'movie',
  file_name: 'Film.mkv',
  file: true,
  size: 75,
  updated_at: 987,
  md5: MD5,
  share_fid_token: 'movie-token',
}
const quarkShare = quarkOk({ list: [quarkFile], share: { status: 1, partial_violation: false } }, { _total: 1 })

const pan123Ok = (data: unknown) => ({ code: 0, data })
const pan123Page = (...fileList: unknown[]) => pan123Ok({ lastFileId: -1, fileList })
const pan123File = { fileId: 42, filename: 'Film.mkv', type: 0, size: 75, etag: MD5, trashed: 0 }

afterEach(() => {
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

describe('cross-vendor instant transfer [spec: cloud-drives/instant-cross]', () => {
  it('reuses the md5 a Quark share lists through the real 123 Pan instant upload', async () => {
    const quark = driveUpstream('__uid=private; __puus=old', quarkToken, quarkShare)
    vi.stubGlobal('fetch', quark.context.fetch)
    const quarkConfig: StorageConfig = {
      kind: 'quark',
      bucket: '',
      region: 'auto',
      endpoint: '',
      prefix: '',
      options: { forcePathStyle: true },
      credentials: { driveSession: '__uid=private; __puus=old' },
    }
    const files = await quarkStorageGateway.listShareFiles!(quarkConfig, { url: 'https://pan.quark.cn/s/abc123' })
    expect(files[0].digests).toEqual([{ algorithm: 'md5', value: MD5 }])
    // [spec: requests/share-digest-trust]
    expect(quarkStorageGateway.shareDigests).toBeUndefined()
    expect(quark.calls.map((call) => call.url.pathname)).toEqual([
      '/1/clouddrive/share/sharepage/token',
      '/1/clouddrive/share/sharepage/detail',
    ])

    const pan123 = pan123Upstream(
      'account.token.secret',
      pan123Page(),
      pan123Ok({ dirID: 12 }),
      pan123Page(),
      pan123Ok({ reuse: true, fileID: 42 }),
      pan123Page(pan123File),
    )
    vi.stubGlobal('fetch', pan123.context.fetch)
    const pan123Config: StorageConfig = {
      kind: '123pan',
      bucket: '',
      region: 'auto',
      endpoint: '',
      prefix: '',
      options: { forcePathStyle: true },
      credentials: { driveSession: 'account.token.secret' },
      uploadState: {
        storageId: 'test',
        seal: async (value) => JSON.stringify(value),
        open: async (value) => JSON.parse(value),
      },
    }
    const result = await pan123StorageGateway.createMultipartUpload(pan123Config, {
      objectKey: 'Movies/Film.mkv',
      fileName: 'Film.mkv',
      totalBytes: files[0].sizeBytes,
      partSizeBytes: MiB,
      digests: { md5: files[0].digests![0].value },
    })
    expect(result).toMatchObject({ instant: true, resultEtag: MD5 })
    expect(pan123.calls[3].url.pathname).toBe('/upload/v1/file/create')
    expect(JSON.parse(pan123.calls[3].body)).toEqual({
      parentFileID: 12,
      filename: 'Film.mkv',
      etag: MD5,
      size: files[0].sizeBytes,
    })
  })

  it('[spec: cloud-drives/guangya-md5-reuse] reuses a large file on Guangya from an md5 with no gcid', async () => {
    const sizeBytes = 353 * MiB
    const ok = (data: unknown) => ({ code: 0, msg: 'success', data })
    const film = { resType: 1, fileId: '42', fileName: 'Film.mkv', fileSize: sizeBytes, gcid: 'EF'.repeat(20) }
    const guangya = pan123Upstream(
      'account',
      ok({ list: [], total: 0 }),
      { code: 156, data: { taskId: 'held' } },
      ok({ fileId: '42' }),
      ok({ list: [film], total: 1 }),
    )
    vi.stubGlobal('fetch', guangya.context.fetch)
    const config: StorageConfig = {
      kind: 'guangya',
      bucket: '',
      region: 'auto',
      endpoint: '',
      prefix: '',
      options: { forcePathStyle: true },
      credentials: { driveSession: 'account' },
      uploadState: { storageId: 'test', seal: async () => '', open: async () => null },
    }
    const result = await guangyaStorageGateway.createMultipartUpload(config, {
      objectKey: 'Film.mkv',
      fileName: 'Film.mkv',
      totalBytes: sizeBytes,
      partSizeBytes: MiB,
      digests: { md5: MD5 },
    })
    expect(result).toEqual({ providerUploadId: '42', instant: true, resultEtag: MD5 })
    expect(JSON.parse(guangya.calls[1].body).res).toEqual({ fileSize: sizeBytes, md5: MD5 })
  })
})
