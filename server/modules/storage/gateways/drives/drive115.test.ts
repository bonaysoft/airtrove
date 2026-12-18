import { Buffer } from 'node:buffer'
import { createHmac } from 'node:crypto'
import { combined, upstream } from '@server/test-support/quark-uc-115-baidu-upstream'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { StorageConfig } from '../../ports'
import { DriveError } from './client'
import { drive115 } from './drive115'
import { drive115StorageGateway, upload115 } from './drive115-upload'
import { DriveProofRequired } from './upload'

const id = '1934779007199254751'
const file = { id, name: 'Film.mkv', sizeBytes: 21, folder: false, extra: { pickCode: 'pc1' } }
const ok = (data: unknown) => ({ state: true, code: 0, data })
const failed = { state: false, code: 500, error: combined }
const form = (body: string) => Object.fromEntries(new URLSearchParams(body))
const shareInfo = { code: 's1234', passcode: '1234' }
const hashes = { sha1: 'ab'.repeat(20), prefixSha1: 'cd'.repeat(20) }
const proof = { key: 'range-key', sha1: 'ef'.repeat(20) }
const input = {
  parentId: id,
  name: '电影 1.mkv',
  objectKey: 'Movies/电影 1.mkv',
  totalBytes: 8388609,
  partSizeBytes: 8388608,
  hashes,
}
const hit = ok({ status: 2, pick_code: 'pc2' })
const callback = { callback: '{"callbackUrl":"https://proapi.115.com/callback"}', callback_var: '{"x:cid":"1"}' }
const miss = ok({ status: 1, bucket: 'fhnfile', object: 'files/abc', callback })
const access = {
  endpoint: 'http://oss-cn-shenzhen.aliyuncs.com',
  AccessKeyId: 'key',
  AccessKeySecret: 'private-signing-key',
  SecurityToken: 'upload-ticket',
  expiration: '2099-01-01T00:00:00Z',
}
const initiated = () =>
  new Response('<InitiateMultipartUploadResult><UploadId>upload-1</UploadId></InitiateMultipartUploadResult>')
const parts = [
  { partNumber: 1, etag: 'first' },
  { partNumber: 2, etag: '"last"' },
]

describe('115', () => {
  afterEach(() => vi.useRealTimers())

  it('[spec: cloud-drives/uploads] checks the OSS callback id against the listed file even when size and SHA1 match', async () => {
    const config: StorageConfig = {
      kind: '115',
      endpoint: '',
      bucket: 'disk',
      region: 'auto',
      prefix: '',
      options: { forcePathStyle: true },
      credentials: { driveSession: combined },
      uploadState: {
        storageId: 'disk',
        seal: async (value) => JSON.stringify(value),
        open: async (value) => JSON.parse(value),
      },
    }
    const gateway = drive115StorageGateway
    const request = { ...input, objectKey: input.name, fileName: input.name, digests: hashes }
    for (const [reply, conflict] of [
      [ok({ file_id: '42' }), true],
      [ok({ file_id: '99' }), false],
      [{ state: true }, false],
    ] as const) {
      const { context } = upstream(combined, { ...ok([]), count: 0 }, miss, ok(access), initiated(), reply, {
        ...ok([{ fid: '99', fn: input.name, fc: 1, fs: input.totalBytes, pc: 'pc', sha1: hashes.sha1 }]),
        count: 1,
      })
      vi.stubGlobal('fetch', context.fetch)
      try {
        const created = await gateway.createMultipartUpload(config, request)
        const completed = gateway.completeMultipartUpload(config, { ...request, ...created, parts })
        if (conflict) await expect(completed).rejects.toMatchObject({ reason: 'conflict' })
        else await expect(completed).resolves.toEqual({ etag: hashes.sha1 })
      } finally {
        vi.unstubAllGlobals()
      }
    }
  })

  it('[spec: cloud-drives/providers] uses the Open API for pages, folders, renames and playback with the matching pick code', async () => {
    const playback = 'https://dl.115cdn.net/files/dl302?token=signed'
    const { context, calls } = upstream(
      'private-access-token',
      {
        ...ok([
          { fid: '7', fn: 'Films', fc: '0', upt: 9, fta: '0' },
          { fid: '10', fn: 'partial', fc: '1', fta: '2' },
        ]),
        cid: 0,
        offset: 0,
        count: 3,
      },
      new Response(
        `{"state":true,"code":0,"count":"3","offset":"2","data":[{"fid":${id},"fn":"Film.mkv","fc":1,"fta":"1","pc":"pc1","fs":"21","sha1":"abcdef"}]}`,
      ),
      ok({ file_id: '123' }),
      ok({ file_name: 'Renamed.mkv' }),
      ok({ [id]: { url: { url: playback } } }),
    )
    const client = drive115(context)
    expect(client.rootId).toBe('0')
    await expect(client.openShare(shareInfo)).rejects.toMatchObject({ reason: 'authorization' })
    const first = await client.list('0', null)
    expect(first).toEqual({ items: [{ id: '7', name: 'Films', sizeBytes: 0, folder: true, revision: '9' }], next: '2' })
    const second = await client.list('0', first.next)
    expect(second).toEqual({
      items: [{ ...file, revision: 'abcdef', digest: { algorithm: 'sha1', value: 'abcdef' } }],
      next: null,
    })
    expect(await client.createFolder('7', 'New')).toBe('123')
    await client.rename(second.items[0], 'Renamed.mkv')
    const request = await client.download(second.items[0])
    expect(request).toEqual({
      url: playback,
      headers: { 'User-Agent': calls[4].headers.get('User-Agent') },
      getOnly: true,
    })
    expect(calls.map((c) => c.url.pathname)).toEqual([
      '/open/ufile/files',
      '/open/ufile/files',
      '/open/folder/add',
      '/open/ufile/update',
      '/open/ufile/downurl',
    ])
    for (const { url, headers, redirect } of calls) {
      expect(url.origin).toBe('https://proapi.115.com')
      expect(redirect).toBe('manual')
      expect(headers.get('Authorization')).toBe('Bearer private-access-token')
      expect(headers.get('Accept')).toBe('application/json')
      expect(headers.get('User-Agent')).toContain('Mozilla/5.0')
      expect(headers.has('cookie')).toBe(false)
    }
    expect(Object.fromEntries(calls[1].url.searchParams)).toMatchObject({
      cid: '0',
      offset: '2',
      limit: '100',
      asc: '1',
      o: 'file_name',
      show_dir: '1',
      cur: '1',
    })
    expect(form(calls[2].body)).toEqual({ pid: '7', file_name: 'New' })
    expect(form(calls[3].body)).toEqual({ file_id: id, file_name: 'Renamed.mkv' })
    expect(form(calls[4].body)).toEqual({ pick_code: 'pc1' })
  })

  it('[spec: cloud-drives/providers] distinguishes a stale offset from the end of an empty directory and accepts only provider download hosts', async () => {
    const urls = ['https://115.com/files/one', 'https://dl.115cdn.com/files/two']
    const { context, calls } = upstream(
      '  {"accessToken": "  private-access-token  "}  ',
      { ...ok([]), count: 0, offset: 1 },
      { ...ok([]), count: 0, offset: 0 },
      { ...ok([]), count: 0 },
      ...urls.map((url) => ok({ [id]: { url: { url } } })),
    )
    const client = drive115(context)
    for (const parent of ['other-1', '1/other']) {
      await expect(client.list(parent, null)).rejects.toMatchObject({ reason: 'invalid' })
    }
    expect(calls).toHaveLength(0)
    await expect(client.list('0', null)).rejects.toMatchObject({ reason: 'invalid' })
    await expect(client.list('0', null)).resolves.toEqual({ items: [], next: null })
    await expect(client.list('0', '100')).resolves.toEqual({ items: [], next: null })
    for (const url of urls) await expect(client.download(file)).resolves.toMatchObject({ url })
    expect(calls.every(({ headers }) => headers.get('Authorization') === 'Bearer private-access-token')).toBe(true)
  })

  it('[spec: cloud-drives/providers] uses a separate web session for the share and sends exactly the chosen file ids', async () => {
    const { context, calls } = upstream(
      combined,
      ok({
        count: 1,
        share_state: 1,
        shareinfo: { share_state: '1', forbid_reason: '' },
        list: [{ cid: '8', fc: 0, n: 'Movies' }],
      }),
      ok({
        count: 4,
        list: [
          { fid: id, fc: '1', cid: 8, n: 'Film.mkv', s: '21', sha: 'hash' },
          { fid: 5, n: 'Extras', s: 7 },
          { fid: 6, n: 'Film.srt', s: 4 },
        ],
      }),
      ok({ count: 4, list: [{ fid: 7, n: 'poster', s: 22 }] }),
      ok({}),
    )
    const share = await drive115(context).openShare(shareInfo)
    const folder = (await share.list(share.rootId, null)).items[0]
    expect(folder).not.toHaveProperty('digest')
    expect(folder).toMatchObject({ id: '8', folder: true, name: 'Movies', sizeBytes: 0 })
    const page = await share.list(folder.id, null)
    expect(page.items[0]).toMatchObject({
      id,
      name: 'Film.mkv',
      sizeBytes: 21,
      folder: false,
      revision: 'hash',
      digest: { algorithm: 'sha1', value: 'hash' },
    })
    expect(page.next).toBe('3')
    expect((await share.list(folder.id, page.next)).next).toBeNull()
    await expect(share.save('8', [], '9')).rejects.toMatchObject({ reason: 'share' })
    await expect(share.save('0', [folder], '9')).rejects.toMatchObject({ reason: 'share' })
    await expect(share.save('0', page.items, '9')).rejects.toMatchObject({ reason: 'share' })
    await share.save('8', [page.items[0], page.items[2]], '9')
    for (const { headers, url, redirect } of calls) {
      expect(url.origin).toBe('https://webapi.115.com')
      expect(headers.get('cookie')).toBe('SID=private-session')
      expect(headers.get('Referer')).toBe('https://115.com/s/s1234')
      expect(headers.get('X-Requested-With')).toBe('XMLHttpRequest')
      expect(headers.has('authorization')).toBe(false)
      expect(redirect).toBe('manual')
    }
    expect(calls[2].url.pathname).toBe('/share/snap')
    expect(Object.fromEntries(calls[2].url.searchParams)).toMatchObject({
      cid: '8',
      offset: '3',
      share_code: 's1234',
      receive_code: '1234',
    })
    expect(calls[3].url.pathname).toBe('/share/receive')
    expect(calls[3].method).toBe('POST')
    expect(form(calls[3].body)).toEqual({ share_code: 's1234', receive_code: '1234', file_id: `${id},6`, cid: '9' })
  })

  it('[spec: cloud-drives/providers] allows an empty child or later page, and rejects mixed or foreign selections before calling receive', async () => {
    const empty = ok({ count: 0, list: [] })
    const { context, calls } = upstream(
      combined,
      empty,
      empty,
      ok({
        count: 2,
        list: [
          { fid: id, n: 'Film.mkv', s: 21 },
          { cid: 42, n: 'Shows' },
        ],
      }),
    )
    const share = await drive115(context).openShare(shareInfo)
    await expect(share.list('42', null)).resolves.toEqual({ items: [], next: null })
    await expect(share.list('0', '100')).resolves.toEqual({ items: [], next: null })
    const { items } = await share.list('0', null)
    const [movie] = items
    for (const selection of [
      items,
      [{ ...movie, extra: undefined }],
      [{ ...movie, extra: { code: 'other', parentId: '0' } }],
      [{ ...movie, id: 'x123' }],
      [{ ...movie, id: '123x' }],
    ])
      await expect(share.save('0', selection, '7')).rejects.toMatchObject({ reason: 'share' })
    expect(calls.map((call) => call.url.pathname)).toEqual(['/share/snap', '/share/snap', '/share/snap'])
  })

  it('[spec: cloud-drives/providers] refuses malformed accounts, stale pages, errors and untrusted playback URLs', async () => {
    const { context } = upstream(
      combined,
      { state: false, code: 40140125, message: combined },
      { ...failed, code: 99 },
      failed,
      new Response(combined, { status: 403 }),
      { ...ok([]), count: 1 },
      { ...ok([]), count: 0, cid: 99 },
      { ...ok([{ fid: 1, fc: 1, fn: 'bad' }]), count: 1 },
      ok({}),
      ok({ [id]: { url: { url: 'https://dl.115cdn.net.bad.test/x' } } }),
      ok({ '2': { url: { url: 'https://dl.115cdn.net/other' } } }),
    )
    for (const credential of ['', 'Bearer token', 'SID=private', '{', '{}', '{"accessToken":"token","cookie":"bad"}']) {
      expect(() => drive115({ ...context, credential })).toThrow(DriveError)
      expect(() => drive115({ ...context, credential })).toThrow(expect.objectContaining({ reason: 'authorization' }))
    }
    const client = drive115(context)
    for (const reason of [
      'authorization',
      'authorization',
      'rejected',
      'authorization',
      'invalid',
      'invalid',
      'invalid',
      'invalid',
    ]) {
      const error = await client.list('0', null).catch((e) => e)
      expect(error).toMatchObject({ name: 'DriveError', reason })
      expect(String(error)).not.toContain('private')
      expect(error.cause).toBeUndefined()
    }
    for (const item of [file, file, { ...file, extra: undefined }])
      await expect(client.download(item)).rejects.toMatchObject({ reason: 'invalid' })
  })

  it('[spec: cloud-drives/providers] rejects a missing passcode, disabled shares and unsuccessful receives', async () => {
    const shared = { fid: 1, n: 'Film', s: 21 }
    const { context } = upstream(
      combined,
      failed,
      ok({ count: 0, list: [] }),
      ok({ count: 1, share_state: 4, list: [shared] }),
      ok({ count: 1, shareinfo: { forbid_reason: 'blocked' }, list: [shared] }),
      ok({ count: 1, list: [{ ...shared, fc: 0 }] }),
      ok({ count: 1, list: [shared] }),
      { state: true, errno: 10003 },
    )
    const client = drive115(context)
    await expect(client.openShare({ code: 'c' })).rejects.toMatchObject({ reason: 'share' })
    const share = await client.openShare(shareInfo)
    for (const reason of ['share', 'share', 'share', 'share', 'invalid'])
      await expect(share.list('0', null)).rejects.toMatchObject({ reason })
    const { items } = await share.list('0', null)
    await expect(share.save('0', items, '2')).rejects.toMatchObject({ reason: 'share' })
  })

  it('[spec: cloud-drives/instant] uppercases the full and prefix SHA1 and reuses an immediate hit', async () => {
    const { context, calls } = upstream('private-access-token', ok({ status: 2, file_id: id }))
    expect(await upload115(context).start(input)).toEqual({
      instant: true,
      state: null,
      resultEtag: hashes.sha1,
      fileId: id,
    })
    expect(calls).toHaveLength(1)
    expect(calls[0].url.href).toBe('https://proapi.115.com/open/upload/init')
    expect(calls[0].headers.get('authorization')).toBe('Bearer private-access-token')
    expect(calls[0].headers.has('cookie')).toBe(false)
    expect(form(calls[0].body)).toEqual({
      target: `U_1_${id}`,
      file_name: input.name,
      file_size: String(input.totalBytes),
      fileid: hashes.sha1.toUpperCase(),
      preid: hashes.prefixSha1.toUpperCase(),
      topupload: '0',
    })
  })

  it.each([
    6, 7, 8,
  ])('[spec: cloud-drives/instant] requests the inclusive range for status %i, then submits the node proof', async (status) => {
    const { context, calls } = upstream(combined, ok({ status, sign_key: proof.key, sign_check: '11-42' }), hit)
    const uploader = upload115(context)
    const challenge = await uploader.start(input).catch((e) => e)
    expect(challenge).toBeInstanceOf(DriveProofRequired)
    expect(challenge).toMatchObject({ start: 11, end: 42, key: proof.key })
    expect((await uploader.start({ ...input, hashes: { ...hashes, proof } })).instant).toBe(true)
    expect(form(calls[1].body)).toEqual({
      ...form(calls[0].body),
      sign_val: proof.sha1.toUpperCase(),
      sign_key: proof.key,
    })
  })

  it('[spec: cloud-drives/instant] accepts a single final byte as an inclusive proof and rejects a missing status', async () => {
    const { context } = upstream(
      combined,
      ok({ status: 7, sign_key: proof.key, sign_check: '8388608-8388608' }),
      ok({}),
    )
    const uploader = upload115(context)
    await expect(uploader.start(input)).rejects.toMatchObject({ key: proof.key, start: 8388608, end: 8388608 })
    await expect(uploader.start(input)).rejects.toMatchObject({ reason: 'invalid' })
  })

  it('[spec: cloud-drives/instant] rejects extra ranges or unsafe challenge keys before forwarding proof requests', async () => {
    const challenge = { status: 7, sign_key: proof.key, sign_check: '0-1' }
    const { context } = upstream(
      combined,
      ok({ ...challenge, sign_check: '1-2-3' }),
      ok({ ...challenge, sign_key: ' key' }),
      ok({ ...challenge, sign_key: 'key ' }),
    )
    const uploader = upload115(context)
    for (let n = 0; n < 3; n++) await expect(uploader.start(input)).rejects.toMatchObject({ reason: 'invalid' })
  })

  it('[spec: cloud-drives/instant] never accepts malformed ranges, repeated challenges or refusals', async () => {
    const request = (sign_check: string) => ok({ status: 7, sign_key: 'key', sign_check })
    const { context, calls } = upstream(
      combined,
      request('4-1'),
      request('0-8388609'),
      request('0--1'),
      ok({ status: 99 }),
      { ...failed, data: { status: 2 } },
      request('1-2'),
    )
    const uploader = upload115(context)
    await expect(uploader.start({ ...input, hashes: { sha1: hashes.sha1 } })).rejects.toMatchObject({
      reason: 'invalid',
    })
    for (const reason of ['invalid', 'invalid', 'invalid', 'rejected', 'rejected'])
      await expect(uploader.start(input)).rejects.toMatchObject({ reason })
    await expect(uploader.start({ ...input, hashes: { ...hashes, proof } })).rejects.toMatchObject({
      reason: 'rejected',
    })
    expect(calls).toHaveLength(6)
  })

  it('[spec: cloud-drives/instant] [spec: cloud-drives/uploads] on a miss, signs scoped sequential OSS parts and finishes through the 115 callback', async () => {
    const { context, calls } = upstream(
      JSON.stringify({ accessToken: 'private-access-token' }),
      miss,
      ok(access),
      initiated(),
      ok({ file_id: '42' }),
    )
    const uploader = upload115(context)
    const start = await uploader.start({ ...input, hashes: { ...hashes, proof } })
    expect(start.instant).toBeUndefined()
    expect(start.partSizeBytes).toBe(input.partSizeBytes)
    expect(calls[1].url.href).toBe('https://proapi.115.com/open/upload/get_token')
    expect(calls[1].method).toBe('GET')
    expect(calls[2].url.href).toBe('https://fhnfile.oss-cn-shenzhen.aliyuncs.com/files/abc?sequential&uploads')
    expect(calls[2].method).toBe('POST')
    expect(calls[2].headers.has('cookie')).toBe(false)
    const state = JSON.parse(JSON.stringify(start.state))
    const grants = await uploader.grants!(state, [1, 2])
    expect(JSON.stringify(grants)).not.toContain('private')
    for (const [index, grant] of grants.entries()) {
      const resource = `/files/abc?partNumber=${index + 1}&uploadId=upload-1`
      expect(grant.url).toBe(`https://fhnfile.oss-cn-shenzhen.aliyuncs.com${resource}`)
      expect(grant.method).toBe('PUT')
      expect(grant.headers?.['x-oss-security-token']).toBe(access.SecurityToken)
      const canonical = `PUT\n\napplication/octet-stream\n${grant.headers?.Date}\nx-oss-security-token:upload-ticket\n/fhnfile${resource}`
      const signature = createHmac('sha1', access.AccessKeySecret).update(canonical).digest('base64')
      expect(grant.headers?.Authorization).toBe(`OSS key:${signature}`)
    }
    await expect(uploader.grants!(state, [3])).rejects.toMatchObject({ reason: 'invalid' })
    await expect(uploader.complete(state, parts.slice(1))).rejects.toMatchObject({ reason: 'invalid' })
    await expect(uploader.complete(state, parts.slice(0, 1))).rejects.toMatchObject({ reason: 'invalid' })
    expect(calls).toHaveLength(3)
    await expect(uploader.complete(state, parts)).resolves.toEqual({ resultEtag: hashes.sha1, fileId: '42' })
    expect(calls[3].url.href).toBe('https://fhnfile.oss-cn-shenzhen.aliyuncs.com/files/abc?uploadId=upload-1')
    expect(calls[3].headers.get('x-oss-callback')).toBe(Buffer.from(callback.callback).toString('base64'))
    expect(calls[3].headers.get('x-oss-callback-var')).toBe(Buffer.from(callback.callback_var).toString('base64'))
    expect(calls[3].body).toContain('<PartNumber>2</PartNumber><ETag>"last"</ETag>')
    expect(calls.every(({ redirect }) => redirect === 'manual')).toBe(true)
  })

  it('[spec: cloud-drives/uploads] respects the OSS part minimum and renews exactly when the grant would reach ticket expiry', async () => {
    const refreshAt = Date.parse(access.expiration) - 720_000
    vi.useFakeTimers({ now: refreshAt - 1 })
    const { context, calls } = upstream(
      combined,
      miss,
      ok(access),
      initiated(),
      ok({ ...access, endpoint: 'oss-cn-shenzhen.aliyuncs.com/', SecurityToken: 'renewed' }),
    )
    const uploader = upload115(context)
    const { state, partSizeBytes } = await uploader.start({ ...input, partSizeBytes: 1024 })
    expect(partSizeBytes).toBe(102400)
    const [before] = await uploader.grants!(state, [1])
    expect(before.headers?.['x-oss-security-token']).toBe('upload-ticket')
    expect(calls).toHaveLength(3)
    vi.setSystemTime(refreshAt)
    const [after] = await uploader.grants!(state, [2])
    expect(after.headers?.['x-oss-security-token']).toBe('renewed')
    expect(new URL(after.url).origin).toBe('https://fhnfile.oss-cn-shenzhen.aliyuncs.com')
    expect(calls[3].url.pathname).toBe('/open/upload/get_token')
  })

  it('[spec: cloud-drives/uploads] renews expiring STS grants without changing the upload id and aborts interrupted uploads', async () => {
    for (const expiration of ['2000-01-01T00:00:00Z', undefined, 'unknown']) {
      const { context, calls } = upstream(
        combined,
        miss,
        ok({ ...access, expiration }),
        initiated(),
        ok({ ...access, SecurityToken: 'rotated' }),
        ok({ ...access, SecurityToken: 'rotated-again' }),
        new Response(null, { status: 204 }),
      )
      const uploader = upload115(context)
      const { state } = await uploader.start(input)
      const [part] = await uploader.grants!(state, [1])
      expect(part.headers?.['x-oss-security-token']).toBe('rotated')
      expect(part.url).toContain('uploadId=upload-1')
      await uploader.abort!(state)
      expect(calls.at(-1)?.method).toBe('DELETE')
      expect(calls.at(-1)?.headers.get('x-oss-security-token')).toBe('rotated-again')
      expect(calls.at(-1)?.url.href).toBe('https://fhnfile.oss-cn-shenzhen.aliyuncs.com/files/abc?uploadId=upload-1')
    }
  })

  it('[spec: cloud-drives/uploads] denies off-domain tickets and sanitizes network and callback failures', async () => {
    const invalidEndpoints = [
      'https://oss-cn-1.aliyuncs.com.bad.test',
      'https://fhnfile.oss-cn-shenzhen.aliyuncs.com',
      'https://oss-cn-1.aliyuncs.com.oss-cn-2.aliyuncs.com',
    ]
    const { context, calls } = upstream(
      combined,
      ...invalidEndpoints.flatMap((endpoint) => [miss, ok({ ...access, endpoint })]),
      miss,
      ok(access),
      new Error(combined),
      miss,
      ok(access),
      initiated(),
      failed,
      new Response(combined.slice(1)),
    )
    const uploader = upload115(context)
    for (const endpoint of invalidEndpoints)
      await expect(uploader.start(input), endpoint).rejects.toMatchObject({ reason: 'invalid' })
    expect(calls).toHaveLength(6)
    expect(calls.every((call) => call.url.hostname === 'proapi.115.com')).toBe(true)
    await expect(uploader.start(input)).rejects.toMatchObject({ reason: 'unavailable' })
    const { state } = await uploader.start(input)
    for (const reason of ['rejected', 'invalid']) {
      const result = await uploader.complete(state, parts).catch((e) => e)
      expect(result).toMatchObject({ name: 'DriveError', reason })
      expect(String(result)).not.toContain('private')
    }
    expect(calls.every((c) => !c.url.hostname.endsWith('bad.test'))).toBe(true)
  })
})
