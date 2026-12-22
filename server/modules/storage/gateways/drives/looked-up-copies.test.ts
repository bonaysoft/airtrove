import { Buffer } from 'node:buffer'
import { upstream } from '@server/test-support/drive-request-upstream'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { StorageConfig, StorageGateway } from '../../ports'
import { aliyunDriveStorageGateway } from '../aliyundrive'
import { baiduStorageGateway } from './baidu-upload'
import { guangyaStorageGateway } from './guangya'
import { mobileStorageGateway } from './mobile'
import { pan123StorageGateway } from './pan123'
import { pikpakStorageGateway } from './pikpak-upload'
import { quarkStorageGateway } from './quark'
import { ucStorageGateway } from './quark-uc-web'
import { tianyiStorageGateway } from './tianyi'

const MD5 = 'ab'.repeat(16)
const cookie = 'login=private'
const basic = Buffer.from('pc:13800000000:secret').toString('base64')
const film = { objectKey: 'Film.mkv', fileId: '42' }

function config(kind: StorageConfig['kind'], credentials: StorageConfig['credentials']): StorageConfig {
  return { kind, bucket: '', region: 'auto', endpoint: '', prefix: '', options: { forcePathStyle: true }, credentials }
}

function serve(...responses: unknown[]) {
  const { calls, context } = upstream('unused', ...responses)
  vi.stubGlobal('fetch', context.fetch)
  return calls
}

const form = (body: string) => Object.fromEntries(new URLSearchParams(body))
const json = (body: string) => JSON.parse(body)

afterEach(() => vi.unstubAllGlobals())

interface Removal {
  gateway: StorageGateway
  config: StorageConfig
  listing: unknown
  answers: unknown[]
  read: (body: string) => unknown
  path: string
  body: unknown
}

const tianyiOk = { res_code: 0 }
const removals: Record<string, Removal> = {
  '123 Pan with an application': {
    gateway: pan123StorageGateway,
    config: config('123pan', { driveSession: 'token', authMode: 'open' }),
    listing: {
      code: 0,
      data: {
        lastFileId: -1,
        fileList: [{ fileId: 42, filename: 'Film.mkv', type: 0, size: 75, etag: MD5, trashed: 0 }],
      },
    },
    answers: [{ code: 0 }],
    read: json,
    path: '/api/v1/file/trash',
    body: { fileIDs: [42] },
  },
  '123 Pan signed in on the web': {
    gateway: pan123StorageGateway,
    config: config('123pan', { driveSession: 'token', authMode: 'web' }),
    listing: {
      code: 0,
      data: { Next: '-1', InfoList: [{ FileId: 42, FileName: 'Film.mkv', Type: 0, Etag: MD5, Size: 75 }] },
    },
    answers: [{ code: 0 }],
    read: json,
    path: '/b/api/file/trash',
    body: { driveId: 0, operation: true, fileTrashInfoList: [{ FileId: 42 }] },
  },
  Tianyi: {
    gateway: tianyiStorageGateway,
    config: config('tianyi', { driveSession: cookie }),
    listing: { ...tianyiOk, fileListAO: { count: 1, fileList: [{ id: '42', name: 'Film.mkv', size: 75, md5: MD5 }] } },
    answers: [
      { ...tianyiOk, taskId: 'delete' },
      { ...tianyiOk, taskStatus: 4 },
    ],
    read: form,
    path: '/api/open/batch/createBatchTask.action',
    body: {
      type: 'DELETE',
      targetFolderId: '',
      taskInfos: JSON.stringify([{ fileId: '42', fileName: 'Film.mkv', isFolder: 0 }]),
    },
  },
  Guangya: {
    gateway: guangyaStorageGateway,
    config: config('guangya', { driveSession: 'token' }),
    listing: { code: 0, data: { total: 1, list: [{ fileId: '42', fileName: 'Film.mkv', resType: 1, fileSize: 75 }] } },
    answers: [
      { code: 0, data: { taskId: 'delete' } },
      { code: 0, data: { status: 2 } },
    ],
    read: json,
    path: '/userres/v1/file/delete_file',
    body: { fileIds: ['42'] },
  },
  PikPak: {
    gateway: pikpakStorageGateway,
    config: config('pikpak', { driveSession: 'token' }),
    listing: { files: [{ id: '42', name: 'Film.mkv', kind: 'drive#file', size: '75', phase: 'PHASE_TYPE_COMPLETE' }] },
    answers: [{}],
    read: json,
    path: '/drive/v1/files:batchTrash',
    body: { ids: ['42'] },
  },
  Baidu: {
    gateway: baiduStorageGateway,
    config: config('baidu', { driveSession: 'private-access-token' }),
    listing: { errno: 0, list: [{ fs_id: '42', path: '/Film.mkv', server_filename: 'Film.mkv', isdir: 0, size: 75 }] },
    answers: [{ errno: 0, info: [{ errno: 0 }] }],
    read: form,
    path: '/rest/2.0/xpan/file',
    body: { async: '0', filelist: JSON.stringify(['/Film.mkv']), ondup: 'fail' },
  },
  UC: {
    gateway: ucStorageGateway,
    config: config('uc', { driveSession: '__uid=private' }),
    listing: {
      status: 200,
      code: 0,
      data: { list: [{ fid: '42', file_name: 'Film.mkv', file: true, size: 75 }] },
      metadata: { _total: 1 },
    },
    answers: [{ status: 200, code: 0, data: {} }],
    read: json,
    path: '/1/clouddrive/file/delete',
    body: { action_type: 1, exclude_fids: [], filelist: ['42'] },
  },
  'China Mobile signed in on the web': {
    gateway: mobileStorageGateway,
    config: config('mobile', { driveSession: basic, authMode: 'web' }),
    listing: {
      success: true,
      code: '0000',
      data: { items: [{ type: 'file', fileId: '42', name: 'Film.mkv', size: 75 }] },
    },
    answers: [{ success: true, code: '0000' }],
    read: json,
    path: '/hcy/recyclebin/batchTrash',
    body: { fileIds: ['42'] },
  },
}

describe('a drive that copies from looked-up hashes', () => {
  it.each(
    Object.entries(removals),
  )('%s removes the one file it saved, and nothing that took its name [spec: downloads/hash-cache/look-ups/landing-undone]', async (_name, removal) => {
    const calls = serve(removal.listing, ...removal.answers)
    await removal.gateway.removeFile?.(removal.config, film)
    expect(calls[1].url.pathname).toBe(removal.path)
    expect(removal.read(calls[1].body)).toEqual(removal.body)
    expect(calls).toHaveLength(1 + removal.answers.length)

    const others = serve(removal.listing)
    await removal.gateway.removeFile?.(removal.config, { ...film, fileId: '43' })
    expect(others).toHaveLength(1)
  })

  it('removes a file it was not told the id of only when the size is the same [spec: downloads/hash-cache/torrents/torrent-saved-unnoticed]', async () => {
    const [removal] = Object.values(removals)
    const { objectKey } = film
    const same = serve(removal.listing, ...removal.answers)
    await removal.gateway.removeFile?.(removal.config, { objectKey, sizeBytes: 75 })
    expect(same).toHaveLength(1 + removal.answers.length)
    const other = serve(removal.listing)
    await removal.gateway.removeFile?.(removal.config, { objectKey, sizeBytes: 76 })
    expect(other).toHaveLength(1)
  })

  it('names the hashes it is sent, unlike one that checks the uploader has the file', () => {
    const web = config('mobile', { driveSession: basic, authMode: 'web' })
    const application = config('mobile', { driveSession: '{"accesstoken":"a"}', authMode: 'open' })
    expect(mobileStorageGateway.lookedUpHashes?.(web)).toEqual(['sha256'])
    expect(mobileStorageGateway.lookedUpHashes?.(application)).toBeNull()
    const sent: [StorageGateway, string[]][] = [
      [pan123StorageGateway, ['md5']],
      [guangyaStorageGateway, ['md5']],
      [pikpakStorageGateway, ['gcid']],
      [tianyiStorageGateway, ['md5', 'part10mMd5']],
      [baiduStorageGateway, ['md5', 'prefixMd5', 'part4mMd5']],
    ]
    for (const [gateway, hashes] of sent) expect(gateway.lookedUpHashes?.(web)).toEqual(hashes)
    expect(quarkStorageGateway.lookedUpHashes).toBeUndefined()
    expect(ucStorageGateway.lookedUpHashes?.(web)).toEqual(['md5', 'sha1'])
    expect(aliyunDriveStorageGateway.lookedUpHashes?.(web)).toEqual(['sha1'])
  })

  it('takes looked-up hashes only from a web sign-in [spec: downloads/hash-cache/shares/sign-in-without-look-ups]', () => {
    expect(mobileStorageGateway.signInTakesLookedUpHashes?.({ cookieCloud: true })).toBe(true)
    expect(mobileStorageGateway.signInTakesLookedUpHashes?.({ driveSession: basic })).toBe(true)
    expect(
      mobileStorageGateway.signInTakesLookedUpHashes?.({
        clientId: 'app',
        clientSecret: 'secret',
        refreshToken: '{"deviceId":"d","token":"t","expiresAt":1}',
      }),
    ).toBe(false)
    expect(mobileStorageGateway.signInTakesLookedUpHashes?.({ driveSession: '{"accesstoken":"a"}' })).toBe(false)
    for (const gateway of [
      pan123StorageGateway,
      guangyaStorageGateway,
      pikpakStorageGateway,
      tianyiStorageGateway,
      baiduStorageGateway,
      quarkStorageGateway,
      ucStorageGateway,
      aliyunDriveStorageGateway,
    ]) {
      expect(gateway.signInTakesLookedUpHashes).toBeUndefined()
    }
  })
})

describe('the hash a share is looked up by [spec: downloads/hash-cache/shares/share-keys]', () => {
  function listedByBaidu(md5: string) {
    const text = md5.slice(8, 16) + md5.slice(0, 8) + md5.slice(24, 32) + md5.slice(16, 24)
    return Array.from(text, (char, index) => {
      const digit = Number.parseInt(char, 16) ^ (index & 15)
      return index === 9 ? String.fromCharCode('g'.charCodeAt(0) + digit) : digit.toString(16)
    }).join('')
  }

  it.each([
    ['decoded', listedByBaidu('0123456789abcdef0123456789abcdef'), '0123456789abcdef0123456789abcdef'],
    ['as listed when it is not obfuscated', MD5.toUpperCase(), MD5],
    ['not at all when it is neither', 'z'.repeat(32), undefined],
  ])('is the md5 Baidu lists, %s', async (_case, listed, md5) => {
    serve(
      new Response('<script>{"shareid":"555","share_uk":"99999","bdstoken":"local-token","loginstate":1}</script>'),
      {
        errno: 0,
        list: [{ fs_id: '5', path: '/Film.mkv', server_filename: 'Film.mkv', isdir: 0, size: 41, md5: listed }],
      },
    )
    const [file] = (await baiduStorageGateway.listShareFiles?.(
      config('baidu', { driveSession: 'private-access-token', shareSession: 'BDUSS=auth' }),
      { url: 'https://pan.baidu.com/s/1abcd-5' },
    )) as { digests?: unknown }[]
    expect(file.digests).toEqual(md5 && [{ algorithm: 'md5', value: md5 }])
    expect(baiduStorageGateway.lookupDigests).toEqual(['md5'])
    expect(baiduStorageGateway.shareDigests).toBeUndefined()
  })

  it('is never the one Quark lists', () => {
    expect(quarkStorageGateway.shareDigests).toBeUndefined()
    expect(quarkStorageGateway.lookupDigests).toBeUndefined()
  })
})

describe('reading ranges of a share [spec: downloads/hash-cache/look-ups/landing-checked]', () => {
  const file = { id: 'movie', path: 'Film.mkv', sizeBytes: 75 }
  const range = { offset: 10, length: 4 }
  const part = () => new Response('film', { status: 206, headers: { 'Content-Range': 'bytes 10-13/75' } })
  const film = new TextEncoder().encode('film')

  it('goes through the UC share itself', async () => {
    const ok = (data: unknown, metadata = {}) => ({ status: 200, code: 0, data, metadata })
    const url = 'https://video.uc.cn/film?signature=temporary'
    const calls = serve(
      ok({ stoken: 'ticket', expired_at: 0 }),
      ok(
        {
          list: [{ fid: 'movie', file_name: 'Film.mkv', file: true, size: 75, share_fid_token: 'movie-token' }],
          share: { status: 1, partial_violation: false },
        },
        { _total: 1 },
      ),
      ok([{ fid: 'movie', download_url: url }]),
      part(),
      new Response('whole', { status: 200 }),
    )
    const read = await ucStorageGateway.readShareRanges?.(config('uc', { driveSession: '__uid=private' }), {
      url: 'https://drive.uc.cn/s/abc123',
      file,
      ranges: [range, { offset: 0, length: 5 }],
    })
    expect(read).toEqual([film, null])
    expect(json(calls[2].body)).toEqual({
      fids: ['movie'],
      pwd_id: 'abc123',
      stoken: 'ticket',
      fids_token: ['movie-token'],
    })
    expect(calls[3].url.href).toBe(url)
    expect(calls[3].headers.get('range')).toBe('bytes=10-13')
    expect(calls[3].headers.get('cookie')).toBe('__uid=private')
  })

  it('asks Aliyun Drive for the file with the signed-in session', async () => {
    const url = 'https://cn-beijing-data.aliyundrive.net/item?Signature=temporary'
    const calls = serve(
      { share_token: 'share-session', share_id: 'share' },
      { items: [{ file_id: 'movie', name: 'Film.mkv', size: 75, type: 'file', content_hash: 'AB' }] },
      { download_url: url },
      part(),
    )
    const read = await aliyunDriveStorageGateway.readShareRanges?.(
      config('aliyundrive', { shareSession: 'web-access' }),
      { url: 'https://www.alipan.com/s/share', file, ranges: [range] },
    )
    expect(read).toEqual([film])
    expect(calls[2].headers.get('x-share-token')).toBe('share-session')
    expect(calls[2].headers.get('authorization')).toBe('Bearer web-access')
    expect(json(calls[2].body)).toEqual({ share_id: 'share', file_id: 'movie', expire_sec: 600 })
    expect(calls[3].headers.has('authorization')).toBe(false)
  })

  it('reads no more than a check needs, so a share is never downloaded this way', async () => {
    const calls = serve()
    await expect(
      ucStorageGateway.readShareRanges?.(config('uc', { driveSession: '__uid=private' }), {
        url: 'https://drive.uc.cn/s/abc123',
        file,
        ranges: [{ offset: 0, length: 1024 * 1024 + 1 }],
      }),
    ).rejects.toMatchObject({ reason: 'invalid' })
    expect(calls).toHaveLength(0)
  })
})
