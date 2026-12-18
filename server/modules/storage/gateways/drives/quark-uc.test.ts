import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { DriveError } from './client'
import { quarkDrive, ucDrive } from './quark-uc'
import { upstream } from './quark-uc-115-baidu.fixture'
import { quarkUpload, ucUpload } from './quark-uc-upload'

const credential = '__uid=private; __puus=old'
const ok = (data: unknown, metadata = {}) => ({ status: 200, code: 0, data, metadata })
const rejected = { status: 400, code: 41001, message: credential }
const file = { fid: 'movie', file_name: 'Film.mkv', file: true, size: 41, updated_at: 987 }
const folder = { fid: 'shows', file_name: 'Shows', dir: true }
const film = { id: 'movie', name: 'Film.mkv', sizeBytes: 41, folder: false, revision: '987' }
const shared = { ...file, share_fid_token: 'movie-token' }
const sources = ok({ list: [shared] }, { _total: 1 })
const token = ok({ stoken: 'ticket+/=', expired_at: 0 })
const accepted = ok({ task_id: 'task' })
const hashes = { md5: 'a'.repeat(32), sha1: 'b'.repeat(40) }
const input = {
  totalBytes: 4194311,
  name: 'Film.mkv',
  parentId: 'movies',
  objectKey: 'Movies/Film.mkv',
  partSizeBytes: 8388608,
  hashes,
}
const prepare = (domain: string) =>
  ok(
    {
      task_id: 'task',
      upload_id: 'up-1',
      bucket: 'ul-zb',
      obj_key: 'object/key',
      auth_info: 'private-signing-context',
      upload_url: `http://pds.${domain}`,
      callback: { callbackUrl: `https://drive.${domain}/callback`, callbackBody: 'task=task' },
    },
    { part_size: 4194304 },
  )
const miss = ok({ finish: false })
const signed = ok({ auth_key: 'OSS key:signature=' })
const parts = [
  { partNumber: 2, etag: 'D'.repeat(32) },
  { partNumber: 1, etag: `"${'b'.repeat(32)}"` },
]

describe.each([
  {
    kind: 'quark',
    drive: quarkDrive,
    upload: quarkUpload,
    api: 'https://drive-pc.quark.cn',
    domain: 'quark.cn',
    pr: 'ucpro',
    origin: 'https://pan.quark.cn',
  },
  {
    kind: 'uc',
    drive: ucDrive,
    upload: ucUpload,
    api: 'https://pc-api.uc.cn',
    domain: 'uc.cn',
    pr: 'UCBrowser',
    origin: 'https://drive.uc.cn',
  },
])('$kind', ({ drive, upload, api, domain, pr, origin }) => {
  it('[spec: cloud-drives/providers] pages the signed-in drive, creates a folder, renames and opens a file on its own CDN', async () => {
    const url = `https://dl.${domain}/media?ticket=one`
    const { context, calls } = upstream(
      credential,
      Response.json(ok({ list: [folder] }, { _page: 1, _size: 1, _total: 2 }), {
        headers: { 'Set-Cookie': '__puus=rotated; Secure; Path=/' },
      }),
      ok({ list: [file] }, { _page: 2, _size: 1, _total: 2 }),
      ok({ fid: 'films' }),
      ok(null),
      ok([{ fid: file.fid, download_url: url }]),
    )
    const client = drive(context)
    expect(client.rootId).toBe('0')
    const first = await client.list(client.rootId, null)
    expect(first).toEqual({ items: [{ id: 'shows', name: 'Shows', folder: true, sizeBytes: 0 }], next: '2' })
    const second = await client.list('0', first.next)
    expect(second).toEqual({ items: [film], next: null })
    expect(await client.createFolder('shows', 'Films')).toBe('films')
    await client.rename(second.items[0], 'Movie.mkv')
    const playback = await client.download(second.items[0])
    expect(playback).toEqual({
      url,
      getOnly: true,
      headers: {
        Cookie: '__uid=private; __puus=rotated',
        Referer: `${origin}/`,
        'User-Agent': calls[4].headers.get('User-Agent'),
      },
    })
    expect(calls.map(({ url, method }) => [url.pathname, method])).toEqual([
      ['/1/clouddrive/file/sort', 'GET'],
      ['/1/clouddrive/file/sort', 'GET'],
      ['/1/clouddrive/file', 'POST'],
      ['/1/clouddrive/file/rename', 'POST'],
      ['/1/clouddrive/file/download', 'POST'],
    ])
    for (const call of calls) {
      expect(call.url.origin).toBe(api)
      expect(call.redirect).toBe('manual')
      expect(call.headers.get('origin')).toBe(origin)
      expect(call.headers.get('cookie')).toContain('__uid=private')
      expect(call.url.searchParams.get('pr')).toBe(pr)
      expect(call.url.searchParams.get('fr')).toBe('pc')
    }
    expect(Object.fromEntries(calls[1].url.searchParams)).toMatchObject({
      pdir_fid: '0',
      _page: '2',
      _size: '100',
      _fetch_total: '1',
    })
    expect(JSON.parse(calls[2].body)).toEqual({
      pdir_fid: 'shows',
      file_name: 'Films',
      dir_init_lock: false,
      dir_path: '',
    })
    expect(JSON.parse(calls[3].body)).toEqual({ fid: 'movie', file_name: 'Movie.mkv' })
    expect(JSON.parse(calls[4].body)).toEqual({ fids: ['movie'] })
  })

  it('[spec: cloud-drives/providers] saves only the selected child and checks the provider task', async () => {
    const { context, calls } = upstream(
      credential,
      token,
      ok({ list: [folder], share: { status: 1, partial_violation: false } }, { _total: 1 }),
      ok(
        { list: [shared, { ...shared, fid: 'trailer', file_name: 'Trailer.mkv', share_fid_token: 'unselected' }] },
        { _total: 2 },
      ),
      accepted,
      ok({ status: 1 }, { tq_gap: 0 }),
      ok({ status: 2, task_id: 'task' }),
    )
    const share = await drive(context).openShare({ code: 'code', passcode: 'pin' })
    const directory = (await share.list(share.rootId, null)).items[0]
    const { items } = await share.list(directory.id, null)
    expect(items[0]).toMatchObject(film)
    await expect(share.save('other', [items[0]], 'dest')).rejects.toMatchObject({ reason: 'share' })
    await expect(share.save('shows', [], 'dest')).rejects.toMatchObject({ reason: 'share' })
    await expect(share.save('0', [directory], 'dest')).rejects.toMatchObject({ reason: 'share' })
    await share.save(directory.id, [items[0]], 'dest')
    expect(calls.map((c) => c.url.pathname)).toEqual(
      [
        'share/sharepage/token',
        'share/sharepage/detail',
        'share/sharepage/detail',
        'share/sharepage/save',
        'task',
        'task',
      ].map((path) => `/1/clouddrive/${path}`),
    )
    expect(JSON.parse(calls[0].body)).toEqual({
      pwd_id: 'code',
      passcode: 'pin',
      support_visit_limit_private_share: true,
    })
    expect(Object.fromEntries(calls[2].url.searchParams)).toMatchObject({
      pwd_id: 'code',
      stoken: 'ticket+/=',
      ver: '2',
      pdir_fid: 'shows',
    })
    expect(JSON.parse(calls[3].body)).toEqual({
      fid_list: ['movie'],
      fid_token_list: ['movie-token'],
      to_pdir_fid: 'dest',
      pwd_id: 'code',
      stoken: 'ticket+/=',
      pdir_fid: 'shows',
      scene: 'link',
      pdir_save_all: false,
      exclude_fids: [],
    })
    expect(Object.fromEntries(calls[5].url.searchParams)).toMatchObject({ task_id: 'task', retry_index: '1' })
  })

  it('[spec: cloud-drives/providers] rejects expired authorization, malformed listings, provider errors and challenges without leaking them', async () => {
    const { context } = upstream(
      credential,
      { ...rejected, code: 31001 },
      rejected,
      ok({ list: [{ ...file, dir: true }] }, { _total: 1 }),
      ok({ list: [] }, { _total: 1 }),
      ok({}),
      new Response(credential),
      new Error(credential),
      { ...ok({ list: [] }, { _total: 0 }), need_captcha: true },
    )
    const client = drive(context)
    for (const reason of [
      'authorization',
      'rejected',
      'invalid',
      'invalid',
      'invalid',
      'invalid',
      'unavailable',
      'rejected',
    ]) {
      const result = await client.list('0', null).catch((error) => error)
      expect(result).toBeInstanceOf(DriveError)
      expect(result.reason).toBe(reason)
      expect(String(result)).not.toContain(credential)
      expect(result.cause).toBeUndefined()
    }
    expect(() => drive({ ...context, credential: 'uid=ok\r\nInjected: header' })).toThrow(DriveError)
    await expect(client.list('0', '0')).rejects.toMatchObject({ reason: 'invalid' })
  })

  it('[spec: cloud-drives/providers] refuses unsafe playback origins before returning any headers', async () => {
    const urls = [
      `http://dl.${domain}/x`,
      `https://${domain}.bad.test/x`,
      `https://bad.test@dl.${domain}/x`,
      `https://dl.${domain}:444/x`,
      'invalid',
    ]
    const { context } = upstream(credential, ...urls.map((download_url) => ok([{ download_url }])))
    for (const _url of urls) await expect(drive(context).download(film)).rejects.toMatchObject({ reason: 'invalid' })
  })

  it('[spec: cloud-drives/providers] never treats refused, expired or unfinished transfers as a saved file', async () => {
    const pending = ok({ status: 0 }, { tq_gap: 0 })
    const { context, calls } = upstream(
      credential,
      rejected,
      ok({ stoken: 's', expired_at: 1 }),
      token,
      ok({ list: [shared], is_expire: true }, { _total: 1 }),
      ok({ list: [] }, { _total: 0 }),
      sources,
      rejected,
      accepted,
      ok({ status: 3 }),
      accepted,
      pending,
      pending,
      pending,
    )
    const client = drive(context)
    await expect(client.openShare({ code: 'code' })).rejects.toMatchObject({ reason: 'share' })
    await expect(client.openShare({ code: 'code' })).rejects.toMatchObject({ reason: 'share' })
    const share = await client.openShare({ code: 'code' })
    await expect(share.list('0', null)).rejects.toMatchObject({ reason: 'share' })
    await expect(share.list('0', null)).rejects.toMatchObject({ reason: 'share' })
    const { items } = await share.list('0', null)
    for (const reason of ['share', 'share', 'pending'])
      await expect(share.save('0', items, 'dest')).rejects.toMatchObject({ reason })
    expect(calls).toHaveLength(13)
  })

  it('[spec: cloud-drives/instant] skips parts only on a confirmed hash hit', async () => {
    const { context, calls } = upstream(credential, accepted, ok({ finish: true, fid: 'film' }))
    const result = await upload(context).start(input)
    expect(result).toEqual({ instant: true, state: null, resultEtag: hashes.md5 })
    expect(calls.map((c) => c.url.pathname)).toEqual([
      '/1/clouddrive/file/upload/pre',
      '/1/clouddrive/file/update/hash',
    ])
    expect(JSON.parse(calls[0].body)).toMatchObject({
      pdir_fid: 'movies',
      file_name: 'Film.mkv',
      size: input.totalBytes,
      format_type: 'application/octet-stream',
      ccp_hash_update: true,
    })
    expect(JSON.parse(calls[1].body)).toEqual({ task_id: 'task', ...hashes })
  })

  it('[spec: cloud-drives/instant] [spec: cloud-drives/uploads] a miss signs only the requested parts and submits their ordered digests with the original callback', async () => {
    const { context, calls } = upstream(
      credential,
      prepare(domain),
      miss,
      signed,
      signed,
      signed,
      new Response('{}'),
      ok({ finish: true }),
    )
    const uploader = upload(context)
    const session = await uploader.start(input)
    expect(session.partSizeBytes).toBe(4194304)
    expect(session.instant).toBeUndefined()
    const state = JSON.parse(JSON.stringify(session.state))
    const grants = await uploader.grants!(state, [2, 1])
    expect(grants.map((g) => g.partNumber)).toEqual([2, 1])
    expect(JSON.stringify(grants)).not.toContain('private')
    for (const [index, grant] of grants.entries()) {
      const query = `partNumber=${grant.partNumber}&uploadId=up-1`
      expect(grant.url).toBe(`https://ul-zb.pds.${domain}/object/key?${query}`)
      expect(grant.method).toBe('PUT')
      expect(grant.expiresAt).toBeGreaterThan(Date.now())
      const date = grant.headers?.['x-oss-date']
      expect(grant.headers).toEqual({
        Authorization: 'OSS key:signature=',
        Referer: `${origin}/`,
        'Content-Type': 'application/octet-stream',
        'x-oss-date': date,
        'x-oss-user-agent': 'aliyun-sdk-js/6.6.1',
      })
      expect(JSON.parse(calls[index + 2].body)).toEqual({
        task_id: 'task',
        auth_info: 'private-signing-context',
        auth_meta: `PUT\n\napplication/octet-stream\n${date}\nx-oss-date:${date}\nx-oss-user-agent:aliyun-sdk-js/6.6.1\n/ul-zb/object/key?${query}`,
      })
    }
    await expect(uploader.complete(state, parts)).resolves.toBe(hashes.md5)
    const commit = calls[5]
    expect(commit.url.href).toBe(`https://ul-zb.pds.${domain}/object/key?uploadId=up-1`)
    expect(commit.method).toBe('POST')
    expect(commit.headers.has('Cookie')).toBe(false)
    expect(commit.headers.get('Authorization')).toBe('OSS key:signature=')
    expect(commit.body).toContain(
      `<PartNumber>1</PartNumber><ETag>${parts[1].etag}</ETag></Part><Part><PartNumber>2</PartNumber><ETag>"${parts[0].etag}"</ETag>`,
    )
    const callback = commit.headers.get('x-oss-callback')!
    expect(JSON.parse(Buffer.from(callback, 'base64').toString())).toEqual(state.callback)
    const digest = createHash('md5').update(commit.body).digest('base64')
    expect(commit.headers.get('Content-MD5')).toBe(digest)
    const date = commit.headers.get('x-oss-date')
    expect(JSON.parse(calls[4].body).auth_meta).toBe(
      `POST\n${digest}\napplication/xml\n${date}\nx-oss-callback:${callback}\nx-oss-date:${date}\nx-oss-user-agent:aliyun-sdk-js/6.6.1\n/ul-zb/object/key?uploadId=up-1`,
    )
    expect(calls[6].url.pathname).toBe('/1/clouddrive/file/upload/finish')
    expect(JSON.parse(calls[6].body)).toEqual({ task_id: 'task', obj_key: 'object/key' })
    for (const call of calls.filter((call) => call !== commit)) {
      expect(call.url.origin).toBe(api)
      expect(call.headers.get('cookie')).toBe(credential)
    }
  })

  it('[spec: cloud-drives/instant] refuses bad hashes, errors presented as hits, and unsafe upload destinations', async () => {
    const pre = prepare(domain)
    const { context, calls } = upstream(
      credential,
      accepted,
      { ...rejected, data: { finish: true } },
      accepted,
      ok({ finish: 'false' }),
      { ...pre, data: { ...(pre.data as object), upload_url: 'https://pds.quark.cn.bad.test' } },
      miss,
    )
    const uploader = upload(context)
    await expect(uploader.start({ ...input, hashes: {} })).rejects.toMatchObject({ reason: 'invalid' })
    for (const reason of ['rejected', 'invalid', 'invalid'])
      await expect(uploader.start(input)).rejects.toMatchObject({ reason })
    expect(calls).toHaveLength(6)
  })

  it('[spec: cloud-drives/uploads] requires a successful OSS callback and refuses a pending finish', async () => {
    const { context, calls } = upstream(
      credential,
      prepare(domain),
      miss,
      signed,
      new Response('{}', { status: 203 }),
      signed,
      new Response('{}'),
      ok({ finish: false }),
    )
    const uploader = upload(context)
    const { state } = await uploader.start(input)
    await expect(uploader.complete(state, parts)).rejects.toMatchObject({ reason: 'rejected' })
    await expect(uploader.complete(state, parts)).rejects.toMatchObject({ reason: 'pending' })
    expect(calls.filter(({ url }) => url.pathname.endsWith('/upload/finish'))).toHaveLength(1)
  })

  it('[spec: cloud-drives/uploads] rejects gaps and failed callbacks, aborts only that upload and never finalizes an incomplete upload', async () => {
    const { context, calls } = upstream(
      credential,
      prepare(domain),
      miss,
      signed,
      new Response('<Error/>'),
      signed,
      new Response(null, { status: 204 }),
    )
    const uploader = upload(context)
    const { state } = await uploader.start(input)
    await expect(uploader.grants!(state, [3])).rejects.toMatchObject({ reason: 'invalid' })
    await expect(uploader.complete(state, parts.slice(1))).rejects.toMatchObject({ reason: 'invalid' })
    await expect(uploader.complete(state, [parts[0], parts[0]])).rejects.toMatchObject({ reason: 'invalid' })
    await expect(uploader.complete(state, [parts[0], { ...parts[1], etag: '<bad/>' }])).rejects.toMatchObject({
      reason: 'invalid',
    })
    await expect(uploader.complete(state, parts)).rejects.toMatchObject({ reason: 'rejected' })
    await uploader.abort!(state)
    expect(JSON.parse(calls[4].body).auth_meta).toMatch(/^DELETE\n\n\n/)
    expect(calls[5].method).toBe('DELETE')
    expect(calls[5].url.href).toBe(`https://ul-zb.pds.${domain}/object/key?uploadId=up-1`)
    expect(calls[5].headers.has('cookie')).toBe(false)
    expect(calls).toHaveLength(6)
  })
})
