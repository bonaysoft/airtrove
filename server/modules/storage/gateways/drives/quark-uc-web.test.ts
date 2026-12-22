import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'
import { upstream } from '@server/test-support/drive-request-upstream'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { StorageConfig } from '../../ports'
import { PlaybackRefusedError } from '../../ports'
import { DriveError, SaveUnconfirmedError } from './client'
import { quarkWebDrive, quarkWebUpload, ucStorageGateway, ucWebDrive, ucWebUpload } from './quark-uc-web'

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
const hashes = { md5: 'a'.repeat(32), sha1: 'b2'.repeat(20) }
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
  { partNumber: 2, etag: 'D1'.repeat(16) },
  { partNumber: 1, etag: `"${'b2'.repeat(16)}"` },
]

afterEach(() => vi.useRealTimers())

it('[spec: cloud-drives/uploads] aborts the upload task through the Quark API', async () => {
  const { context, calls } = upstream(credential, prepare('quark.cn'), miss, ok({ status_code: 204 }))
  const uploader = quarkWebUpload(context)
  const { state } = await uploader.start(input)
  await uploader.abort!(state)
  expect(calls).toHaveLength(3)
  expect(calls[2].method).toBe('POST')
  expect(calls[2].url.href).toBe('https://drive-pc.quark.cn/1/clouddrive/file/upload/abort?pr=ucpro&fr=pc')
  expect(JSON.parse(calls[2].body)).toEqual({ task_id: 'task' })
})

it('[spec: cloud-drives/quark-large-file-playback] asks Quark for a large file as its PC client and plays it with the same headers', async () => {
  const { context, calls } = upstream(
    credential,
    ok([{ fid: file.fid, download_url: 'https://dl.quark.cn/media?ticket=one' }]),
  )
  const playback = await quarkWebDrive(context).download({ ...film, name: 'Album.flac' })
  const agent = calls[0].headers.get('User-Agent')
  expect(agent).toContain('quark-cloud-drive/')
  expect(playback.headers?.['User-Agent']).toBe(agent)

  const uc = upstream(credential, ok([{ fid: file.fid, download_url: 'https://dl.uc.cn/media?ticket=one' }]))
  await ucWebDrive(uc.context).download({ ...film, name: 'Album.flac' })
  expect(uc.calls[0].headers.get('User-Agent')).not.toContain('quark-cloud-drive/')
})

it('[spec: cloud-drives/quark-playback] plays a Quark video from the best transcode its account may watch', async () => {
  const video = (resolution: string, accessable: boolean, url?: string) => ({
    resolution,
    accessable,
    video_info: url ? { url } : {},
  })
  const { context, calls } = upstream(
    credential,
    ok({
      video_list: [
        video('super', false),
        video('low', true, 'https://video-play-c-sz.drive.quark.cn/low.mp4'),
        video('normal', true, 'https://video-play-c-sz.drive.quark.cn/normal.mp4'),
      ],
    }),
    ok({ video_list: [video('super', false), video('low', false)] }),
    ok([{ fid: file.fid, download_url: 'https://dl.quark.cn/film.mkv' }]),
    ok([{ fid: file.fid, download_url: 'https://dl.quark.cn/film.srt' }]),
  )
  const client = quarkWebDrive(context)
  const played = await client.download(film)
  expect(played).toMatchObject({ url: 'https://video-play-c-sz.drive.quark.cn/normal.mp4', getOnly: true })
  expect(played.headers.Cookie).toContain('__uid=private')
  expect(JSON.parse(calls[0].body)).toMatchObject({ fid: 'movie' })
  expect((await client.download(film)).url).toBe('https://dl.quark.cn/film.mkv')
  expect((await client.download({ ...film, name: 'Film.srt' })).url).toBe('https://dl.quark.cn/film.srt')
  expect(calls.map(({ url }) => url.pathname)).toEqual([
    '/1/clouddrive/file/v2/play',
    '/1/clouddrive/file/v2/play',
    '/1/clouddrive/file/download',
    '/1/clouddrive/file/download',
  ])
})

it('[spec: cloud-drives/quark-hls-playback] marks a film Quark offers only as HLS so that Airtrove serves it as HLS', async () => {
  const low = 'https://video-play-p-zb.pds.quark.cn/film/media.m3u8?auth_key=one'
  const { context } = upstream(
    credential,
    ok({
      video_list: [
        { resolution: 'super', accessable: false },
        { resolution: 'low', video_info: { url: low } },
      ],
    }),
    ok({
      video_list: [{ resolution: 'low', video_info: { url: 'https://video-play-p-zb.pds.quark.cn/film/low.mp4' } }],
    }),
  )
  const client = quarkWebDrive(context)
  const played = await client.download(film)
  expect(played).toMatchObject({ url: low, getOnly: true, hls: { domains: ['quark.cn'] } })
  expect(played.headers.Cookie).toContain('__uid=private')
  expect(await client.download(film)).not.toHaveProperty('hls')
})

it('keeps Quark refusal details from the API response', async () => {
  const { context } = upstream(credential, { ...rejected, message: 'file size limit' })
  await expect(quarkWebDrive(context).list('0', null)).rejects.toMatchObject({
    reason: 'rejected',
    detail: expect.stringContaining('file size limit'),
  })
})

it('[spec: cloud-drives/providers] reports a CAPTCHA refusal from a non-2xx Quark response', async () => {
  const { context } = upstream(
    credential,
    new Response(JSON.stringify({ need_captcha: true }), { status: 400 }),
    new Response(JSON.stringify({ data: { need_captcha: true } }), { status: 400 }),
  )
  for (let attempt = 0; attempt < 2; attempt++)
    await expect(quarkWebDrive(context).list('0', null)).rejects.toMatchObject({
      reason: 'rejected',
      detail: 'Quark requires a CAPTCHA.',
    })
})

it('[spec: cloud-drives/providers] rejects a non-2xx Quark response carrying an authorization code without leaking the credential', async () => {
  const { context } = upstream(credential, new Response(JSON.stringify({ code: 31001 }), { status: 400 }))
  const error = await quarkWebDrive(context)
    .list('0', null)
    .catch((failure: unknown) => failure)
  expect(error).toMatchObject({ reason: 'authorization', detail: undefined })
  expect(String(error)).not.toContain(credential)
})

it('[spec: cloud-drives/providers] keeps the status, code and message of a refused Quark upload preflight', async () => {
  const { context } = upstream(
    credential,
    new Response(JSON.stringify({ status: 400, code: 23008, message: 'capacity limit' }), { status: 400 }),
  )
  await expect(quarkWebUpload(context).start(input)).rejects.toMatchObject({
    reason: 'rejected',
    detail: 'HTTP 400: 400: 23008: capacity limit',
  })
})

it('[spec: cloud-drives/providers] summarizes unlisted non-2xx Quark error fields while omitting credentials', async () => {
  const { context } = upstream(
    credential,
    new Response(JSON.stringify({ reason_flag: 'quota_full', cookie: credential }), { status: 400 }),
  )
  const error = await quarkWebDrive(context)
    .list('0', null)
    .catch((failure: unknown) => failure)
  expect(error).toMatchObject({ reason: 'rejected', detail: 'HTTP 400: reason_flag=quota_full' })
  expect(String(error)).not.toContain(credential)
})

it('[spec: cloud-drives/providers] reads an HTML title from a non-2xx Quark refusal', async () => {
  const { context } = upstream(credential, new Response('<title>413 Request Entity Too Large</title>', { status: 413 }))
  await expect(quarkWebDrive(context).list('0', null)).rejects.toMatchObject({
    reason: 'rejected',
    detail: 'HTTP 413: 413 Request Entity Too Large',
  })
})

it('[spec: cloud-drives/providers] redacts secrets from a plain-text non-2xx Quark refusal', async () => {
  const { context } = upstream(
    credential,
    new Response(`${credential} authorization=secret https://pan.quark.cn/check?token=abc`, { status: 400 }),
  )
  const error = await quarkWebDrive(context)
    .list('0', null)
    .catch((failure: unknown) => failure)
  expect(error).toMatchObject({ reason: 'rejected' })
  const detail = (error as DriveError).detail ?? ''
  expect(detail.startsWith('HTTP 400:')).toBe(true)
  expect(detail).toContain('authorization=[redacted]')
  expect(detail).toContain('[redacted-cookie]')
  expect(detail).toContain('https://pan.quark.cn/check')
  expect(String(error)).not.toContain(credential)
  expect(String(error)).not.toContain('secret')
  expect(String(error)).not.toContain('token=abc')
})

it('[spec: cloud-drives/providers] names the HTTP status when a non-2xx Quark refusal has an empty body', async () => {
  const { context } = upstream(credential, new Response(null, { status: 400 }))
  await expect(quarkWebDrive(context).list('0', null)).rejects.toMatchObject({
    reason: 'rejected',
    detail: 'HTTP 400',
  })
})

it('[spec: cloud-drives/providers] reports a redirect refusal by its target origin and path without its query', async () => {
  const cancel = vi.fn(async () => {})
  const redirected = upstream(
    credential,
    new Response(new ReadableStream({ cancel }), {
      status: 302,
      headers: { Location: 'https://pan.quark.cn/captcha?ticket=secret' },
    }),
  )
  const error = await quarkWebDrive(redirected.context)
    .list('0', null)
    .catch((failure: unknown) => failure)
  expect(error).toMatchObject({ reason: 'rejected', detail: 'HTTP 302 -> https://pan.quark.cn/captcha' })
  expect(String(error)).not.toContain('ticket=secret')
  expect(cancel).toHaveBeenCalledOnce()

  const bare = upstream(credential, new Response(null, { status: 302 }))
  await expect(quarkWebDrive(bare.context).list('0', null)).rejects.toMatchObject({
    reason: 'rejected',
    detail: 'HTTP 302',
  })
})

it('[spec: cloud-drives/providers] maps non-2xx Quark statuses to authorization, conflict and unavailable', async () => {
  const cases = [
    { response: new Response('denied', { status: 401 }), reason: 'authorization', detail: undefined },
    { response: new Response('denied', { status: 403 }), reason: 'authorization', detail: undefined },
    { response: new Response('conflict', { status: 409 }), reason: 'conflict', detail: undefined },
    { response: new Response(null, { status: 503 }), reason: 'unavailable', detail: 'HTTP 503' },
  ]
  for (const item of cases) {
    const { context } = upstream(credential, item.response)
    await expect(quarkWebDrive(context).list('0', null)).rejects.toMatchObject({
      reason: item.reason,
      detail: item.detail,
    })
  }
})

describe.each([
  {
    kind: 'quark',
    drive: quarkWebDrive,
    upload: quarkWebUpload,
    api: 'https://drive-pc.quark.cn',
    shareApi: 'https://drive-h.quark.cn',
    domain: 'quark.cn',
    pr: 'ucpro',
    origin: 'https://pan.quark.cn',
  },
  {
    kind: 'uc',
    drive: ucWebDrive,
    upload: ucWebUpload,
    api: 'https://pc-api.uc.cn',
    shareApi: 'https://pc-api.uc.cn',
    domain: 'uc.cn',
    pr: 'UCBrowser',
    origin: 'https://drive.uc.cn',
  },
])('$kind', ({ kind, drive, upload, api, shareApi, domain, pr, origin }) => {
  it('[spec: cloud-drives/providers] pages the signed-in drive, creates a folder, renames and opens a file on its own CDN', async () => {
    const url = `https://dl.${domain}/media?ticket=one`
    const { context, calls } = upstream(
      credential,
      Response.json(ok({ list: [folder] }, { _page: 1, _size: 1, _total: 2 }), {
        headers: { 'Set-Cookie': '__puus=rotated; Secure; Path=/' },
      }),
      ok({ list: [{ ...file, md5: hashes.md5 }] }, { _page: 2, _size: 1, _total: 2 }),
      ok({ fid: 'films' }),
      ok(null),
      ...(kind === 'quark' ? [ok({ video_list: [] })] : []),
      ok([{ fid: file.fid, download_url: url }]),
    )
    const client = drive(context)
    expect(client.rootId).toBe('0')
    const first = await client.list(client.rootId, null)
    expect(first).toEqual({ items: [{ id: 'shows', name: 'Shows', folder: true, sizeBytes: 0 }], next: '2' })
    const second = await client.list('0', first.next)
    expect(second).toEqual({ items: [{ ...film, digest: { algorithm: 'md5', value: hashes.md5 } }], next: null })
    expect(await client.createFolder('shows', 'Films')).toBe('films')
    await client.rename(second.items[0], 'Movie.mkv')
    const playback = await client.download(second.items[0])
    expect(playback).toEqual({
      url,
      getOnly: true,
      headers: {
        Cookie: '__uid=private; __puus=rotated',
        Referer: `${origin}/`,
        'User-Agent': calls.at(-1)?.headers.get('User-Agent'),
      },
    })
    expect(calls.map(({ url, method }) => [url.pathname, method])).toEqual([
      ['/1/clouddrive/file/sort', 'GET'],
      ['/1/clouddrive/file/sort', 'GET'],
      ['/1/clouddrive/file', 'POST'],
      ['/1/clouddrive/file/rename', 'POST'],
      ...(kind === 'quark' ? [['/1/clouddrive/file/v2/play', 'POST']] : []),
      ['/1/clouddrive/file/download', 'POST'],
    ])
    for (const call of calls) {
      expect(call.url.origin).toBe(api)
      expect(call.redirect).toBe('manual')
      expect(call.headers.get('origin')).toBe(origin)
      expect(call.headers.get('Content-Type')).toBe('application/json')
      expect(call.headers.get('Accept')).toBe('application/json')
      expect(call.headers.get('User-Agent')).toContain('Mozilla/5.0')
      expect(call.headers.get('cookie')).toContain('__uid=private')
      expect(call.url.searchParams.get('pr')).toBe(pr)
      expect(call.url.searchParams.get('fr')).toBe('pc')
    }
    expect(Object.fromEntries(calls[1].url.searchParams)).toMatchObject({
      pdir_fid: '0',
      _page: '2',
      _size: '100',
      _fetch_total: '1',
      _sort: 'file_type:asc,file_name:asc',
      fetch_all_file: '1',
    })
    expect(JSON.parse(calls[2].body)).toEqual({
      pdir_fid: 'shows',
      file_name: 'Films',
      dir_init_lock: false,
      dir_path: '',
    })
    expect(JSON.parse(calls[3].body)).toEqual({ fid: 'movie', file_name: 'Movie.mkv' })
    expect(JSON.parse(calls.at(-1)?.body ?? '')).toEqual({ fids: ['movie'] })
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
    vi.useFakeTimers()
    const saved = share.save(directory.id, [items[0]], 'dest').catch((error: unknown) => error)
    await vi.runAllTimersAsync()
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
    expect(calls.map((c) => c.url.origin)).toEqual(Array(6).fill(shareApi))
    expect(await saved).toBeUndefined()
    expect(JSON.parse(calls[0].body)).toEqual({
      pwd_id: 'code',
      passcode: 'pin',
    })
    expect(Object.fromEntries(calls[2].url.searchParams)).toMatchObject({
      pwd_id: 'code',
      stoken: 'ticket+/=',
      _fetch_share: '1',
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
    })
    expect(Object.fromEntries(calls[5].url.searchParams)).toMatchObject({ task_id: 'task', retry_index: '1' })
  })

  it('[spec: cloud-drives/providers] rotates both session cookies, leaves unrelated cookies alone and ignores spacing', async () => {
    const { context, calls } = upstream(
      '  __uid=private;__puus=old;  __pus=stale  ',
      Response.json(ok({ list: [] }, { _total: 0 }), {
        headers: { 'Set-Cookie': 'other=value; Path=/,   __puus=first; Secure,__pus=second; Path=/' },
      }),
      ok({ list: [] }, { _total: 0 }),
    )
    const client = drive(context)
    await client.list('0', null)
    await client.list('0', null)
    expect(calls[1].headers.get('cookie')).toBe('__uid=private; __puus=first; __pus=second')
  })

  it('[spec: cloud-drives/providers] rejects malformed session names before making any request', () => {
    const { context, calls } = upstream('bad\u0000name=value')
    expect(() => drive(context)).toThrow(expect.objectContaining({ reason: 'authorization' }))
    expect(calls).toHaveLength(0)
  })

  it('[spec: cloud-drives/providers] rejects expired authorization, malformed listings, provider errors and challenges without leaking them', async () => {
    const { context } = upstream(
      credential,
      { ...rejected, code: 31001 },
      { ...ok({ list: [] }, { _total: 0 }), status: 403 },
      { ...ok({ list: [] }, { _total: 0 }), status: 400 },
      { ...ok({ list: [] }, { _total: 0 }), code: 41001 },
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
      'authorization',
      'rejected',
      'rejected',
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
    expect(() => drive({ ...context, credential: 'invalid' })).toThrow(
      expect.objectContaining({ reason: 'authorization' }),
    )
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
    for (const _url of urls)
      await expect(drive(context).download({ ...film, name: 'Film.srt' })).rejects.toMatchObject({ reason: 'invalid' })
  })

  it('[spec: cloud-drives/providers] checks expiry at the exact cutoff and accepts only valid, readable share pages', async () => {
    const now = Date.UTC(2030, 0, 1)
    vi.useFakeTimers({ now })
    const { context, calls } = upstream(
      credential,
      ok({ stoken: 'gone', expired_at: now }),
      ok({ stoken: 'active', expired_at: now + 1 }),
      rejected,
      ok({ list: [shared], share: { status: 0 } }, { _total: 1 }),
      ok({ list: [file] }, { _total: 1 }),
      ok({ list: [] }, { _total: 0 }),
      ok({ list: [] }, { _page: 2, _size: 5, _total: 5 }),
      sources,
      accepted,
      rejected,
    )
    const client = drive(context)
    await expect(client.openShare({ code: 'code' })).rejects.toMatchObject({ reason: 'share' })
    const share = await client.openShare({ code: 'code' })
    expect(JSON.parse(calls[1].body).passcode).toBe('')
    for (let n = 0; n < 3; n++) await expect(share.list('0', null)).rejects.toMatchObject({ reason: 'share' })
    expect(await share.list('child', null)).toEqual({ items: [], next: null })
    expect(await share.list('0', '2')).toEqual({ items: [], next: null })
    const { items } = await share.list('0', null)
    await expect(
      share.save('0', [{ ...items[0], extra: { code: 'other', parentId: '0', token: 'other' } }], 'dest'),
    ).rejects.toMatchObject({ reason: 'share' })
    expect(calls).toHaveLength(8)
    await expect(share.save('0', items, 'dest')).rejects.toMatchObject({ reason: 'share' })
    expect(calls.at(-1)?.url.pathname).toBe('/1/clouddrive/task')
  })

  it('[spec: cloud-drives/providers] honors the reported page size and rejects zero or stale page metadata', async () => {
    const { context } = upstream(
      credential,
      ok({ list: [file] }, { _total: 1, _size: 0 }),
      ok({ list: [file] }, { _total: 1, _page: 2 }),
      ok({ list: [{ ...file, fid: '../movie' }] }, { _total: 1 }),
      ok({ list: [{ ...file, fid: 'movie/..' }] }, { _total: 1 }),
      ok({ list: [file, folder] }, { _total: 2, _size: 2 }),
    )
    const client = drive(context)
    await expect(client.list('0', null)).rejects.toMatchObject({ reason: 'invalid' })
    await expect(client.list('0', null)).rejects.toMatchObject({ reason: 'invalid' })
    await expect(client.list('0', null)).rejects.toMatchObject({ reason: 'invalid' })
    await expect(client.list('0', null)).rejects.toMatchObject({ reason: 'invalid' })
    expect((await client.list('0', null)).next).toBeNull()
  })

  it('[spec: cloud-drives/providers] polls at the default and capped intervals and stops immediately on the last pending reply', async () => {
    vi.useFakeTimers({ now: Date.UTC(2030, 0, 1) })
    const { context, calls } = upstream(
      credential,
      token,
      sources,
      accepted,
      { status: 200, code: 0, data: { status: 0 } },
      ok({ status: 1 }, { tq_gap: 5000 }),
      ...Array.from({ length: 8 }, () => ok({ status: 1 }, { tq_gap: 250 })),
    )
    const share = await drive(context).openShare({ code: 'code' })
    const { items } = await share.list('0', null)
    const start = Date.now()
    const result = expect(share.save('0', items, 'dest')).rejects.toMatchObject({ reason: 'pending' })
    await vi.advanceTimersByTimeAsync(499)
    expect(calls).toHaveLength(4)
    await vi.advanceTimersByTimeAsync(1)
    expect(calls).toHaveLength(5)
    await vi.advanceTimersByTimeAsync(1499)
    expect(calls).toHaveLength(5)
    await vi.runAllTimersAsync()
    await result
    expect(Date.now() - start).toBe(500 + 1500 + 7 * 250)
    expect(calls.slice(3).map((c) => c.url.searchParams.get('retry_index'))).toEqual(
      Array.from({ length: 10 }, (_, i) => String(i)),
    )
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
      ...Array.from({ length: 10 }, () => pending),
    )
    const client = drive(context)
    await expect(client.openShare({ code: 'code' })).rejects.toMatchObject({ reason: 'share' })
    await expect(client.openShare({ code: 'code' })).rejects.toMatchObject({ reason: 'share' })
    const share = await client.openShare({ code: 'code' })
    await expect(share.list('0', null)).rejects.toMatchObject({ reason: 'share' })
    await expect(share.list('0', null)).rejects.toMatchObject({ reason: 'share' })
    const { items } = await share.list('0', null)
    for (const reason of ['share', 'share'])
      await expect(share.save('0', items, 'dest')).rejects.toMatchObject({ reason })
    vi.useFakeTimers()
    const unfinished = share.save('0', items, 'dest').catch((error: unknown) => error)
    await vi.runAllTimersAsync()
    expect(calls).toHaveLength(20)
    expect(await unfinished).toMatchObject({ reason: 'pending' })
  })

  it('[spec: cloud-drives/instant] skips parts only on a confirmed hash hit', async () => {
    const { context, calls } = upstream(credential, accepted, ok({ finish: true, fid: 'film' }))
    const result = await upload(context).start(input)
    expect(result).toEqual({ instant: true, state: null, resultEtag: hashes.md5, fileId: 'film' })
    expect(calls.map((c) => c.url.pathname)).toEqual([
      '/1/clouddrive/file/upload/pre',
      '/1/clouddrive/file/update/hash',
    ])
    expect(JSON.parse(calls[0].body)).toMatchObject({
      pdir_fid: 'movies',
      file_name: 'Film.mkv',
      size: input.totalBytes,
      format_type: 'application/octet-stream',
      parallel_upload: true,
      dir_name: '',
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
    vi.useFakeTimers({ now: Date.UTC(2030, 0, 1) })
    const grants = await uploader.grants!(state, [2, 1])
    expect(grants.map((g) => g.partNumber)).toEqual([2, 1])
    expect(JSON.stringify(grants)).not.toContain('private')
    for (const [index, grant] of grants.entries()) {
      const query = `partNumber=${grant.partNumber}&uploadId=up-1`
      expect(grant.url).toBe(`https://ul-zb.pds.${domain}/object/key?${query}`)
      expect(grant.method).toBe('PUT')
      expect(grant.expiresAt).toBeGreaterThan(Date.now())
      expect(grant.expiresAt).toBe(Date.now() + 720_000)
      expect(calls[index + 2].url.pathname).toBe('/1/clouddrive/file/upload/auth')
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
    await expect(uploader.complete(state, parts)).resolves.toEqual({ resultEtag: hashes.md5 })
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

  it('[spec: cloud-drives/parts-follow-hash] signs each part after the first with the hash state of the bytes before it', async () => {
    const { context, calls } = upstream(credential, prepare(domain), miss, signed, signed)
    const uploader = upload(context)
    const state = '0123456789abcdef0123456789abcdef01234567'
    const totalBytes = 129 * 4194304
    const session = await uploader.start({ ...input, totalBytes })
    const grants = await uploader.grants!(session.state, [2, 129], {
      partSizeBytes: 4194304,
      sha1States: [state, state],
    })
    const expected = [
      'eyJoYXNoX3R5cGUiOiJzaGExIiwiaDAiOiIxOTA4ODc0MyIsImgxIjoiMjMwOTczNzk2NyIsImgyIjoiMTkwODg3NDMiLCJoMyI6IjIzMDk3Mzc5NjciLCJoNCI6IjE5MDg4NzQzIiwiTmwiOiIzMzU1NDQzMiIsIk5oIjoiMCIsImRhdGEiOiIiLCJudW0iOiIwIn0=',
      'eyJoYXNoX3R5cGUiOiJzaGExIiwiaDAiOiIxOTA4ODc0MyIsImgxIjoiMjMwOTczNzk2NyIsImgyIjoiMTkwODg3NDMiLCJoMyI6IjIzMDk3Mzc5NjciLCJoNCI6IjE5MDg4NzQzIiwiTmwiOiIwIiwiTmgiOiIxIiwiZGF0YSI6IiIsIm51bSI6IjAifQ==',
    ]
    expect(grants.map((grant) => grant.partNumber)).toEqual([2, 129])
    for (const [index, grant] of grants.entries()) {
      expect(grant.headers?.['x-oss-hash-ctx']).toBe(expected[index])
      const date = grant.headers?.['x-oss-date']
      const authMeta = JSON.parse(calls[index + 2].body).auth_meta as string
      expect(authMeta).toContain(
        `\nx-oss-date:${date}\nx-oss-hash-ctx:${expected[index]}\nx-oss-user-agent:aliyun-sdk-js/6.6.1\n`,
      )
    }
  })

  it('[spec: cloud-drives/parts-follow-hash] leaves the first part without a hash state even when one is given', async () => {
    const { context, calls } = upstream(credential, prepare(domain), miss, signed)
    const uploader = upload(context)
    const session = await uploader.start(input)
    const [grant] = await uploader.grants!(session.state, [1], {
      partSizeBytes: 4194304,
      sha1States: ['0123456789abcdef0123456789abcdef01234567'],
    })
    expect(grant.headers).not.toHaveProperty('x-oss-hash-ctx')
    expect(JSON.parse(calls[2].body).auth_meta).not.toContain('x-oss-hash-ctx')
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
    for (const key of ['md5', 'sha1'] as const) {
      for (const bad of [`!${hashes[key]}`, `${hashes[key]}!`]) {
        await expect(uploader.start({ ...input, hashes: { ...hashes, [key]: bad } })).rejects.toMatchObject({
          reason: 'invalid',
        })
      }
    }
    expect(calls).toHaveLength(0)
    for (const reason of ['rejected', 'invalid', 'invalid'])
      await expect(uploader.start(input)).rejects.toMatchObject({ reason })
    expect(calls).toHaveLength(6)
  })

  it('[spec: cloud-drives/uploads] accepts nested objects on regional OSS endpoints but rejects ambiguous targets and incomplete callbacks', async () => {
    const pre = prepare(domain)
    const targets = [
      { upload_id: '&upload' },
      { upload_id: 'upload&x' },
      { obj_key: '/object/key' },
      { obj_key: 'object/key?' },
      { bucket: 'other.ul-zb' },
      { bucket: 'ul-zb.other' },
      { upload_url: `https://bad.test/https://pds.${domain}` },
      { callback: { callbackBody: 'missing URL' } },
    ]
    const prepared = (target: object) => ({ ...pre, data: { ...(pre.data as object), ...target } })
    const { context, calls } = upstream(
      credential,
      ...targets.flatMap((target) => [prepared(target), miss]),
      prepared({ upload_url: 'https://oss-cn-shenzhen.aliyuncs.com/', obj_key: 'nested/object/key.part' }),
      miss,
      signed,
    )
    const uploader = upload(context)
    for (const _target of targets) await expect(uploader.start(input)).rejects.toMatchObject({ reason: 'invalid' })
    const { state } = await uploader.start(input)
    const [grant] = await uploader.grants!(state, [1])
    expect(grant.url).toBe(
      'https://ul-zb.oss-cn-shenzhen.aliyuncs.com/nested/object/key.part?partNumber=1&uploadId=up-1',
    )
    expect(calls.filter((c) => c.url.pathname.endsWith('/upload/auth'))).toHaveLength(1)
  })

  it('[spec: cloud-drives/uploads] refuses path normalization, malformed OSS signatures and partially quoted digests before submitting parts', async () => {
    const { context, calls } = upstream(
      credential,
      prepare(domain),
      miss,
      ok({ auth_key: 'prefix OSS key:signature=' }),
      ok({ auth_key: 'OSS key:signature= suffix' }),
    )
    const uploader = upload(context)
    const { state } = await uploader.start(input)
    for (const obj_key of ['object/./key', 'object/../key']) {
      await expect(uploader.grants!({ ...(state as object), obj_key }, [1])).rejects.toMatchObject({
        reason: 'invalid',
      })
    }
    for (const etag of [`x${parts[0].etag}`, `${parts[1].etag}x`]) {
      await expect(uploader.complete(state, [{ partNumber: 1, etag }, parts[0]])).rejects.toMatchObject({
        reason: 'invalid',
      })
    }
    expect(calls).toHaveLength(2)
    await expect(uploader.grants!(state, [1])).rejects.toMatchObject({ reason: 'invalid' })
    await expect(uploader.grants!(state, [2])).rejects.toMatchObject({ reason: 'invalid' })
    expect(calls).toHaveLength(4)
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
      signed,
      new Response('{}'),
      ok(null),
    )
    const uploader = upload(context)
    const { state } = await uploader.start(input)
    await expect(uploader.complete(state, parts)).rejects.toMatchObject({ reason: 'rejected' })
    await expect(uploader.complete(state, parts)).rejects.toMatchObject({ reason: 'pending' })
    expect(calls.filter(({ url }) => url.pathname.endsWith('/upload/finish'))).toHaveLength(1)
    await expect(uploader.complete(state, parts)).resolves.toEqual({ resultEtag: hashes.md5 })
  })

  it('[spec: cloud-drives/uploads] rejects gaps and failed callbacks, aborts only that upload and never finalizes an incomplete upload', async () => {
    const { context, calls } = upstream(
      credential,
      prepare(domain),
      miss,
      signed,
      new Response('<Error/>'),
      ok({ status_code: 204 }),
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
    expect(calls[4].method).toBe('POST')
    expect(calls[4].url.href).toBe(`${api}/1/clouddrive/file/upload/abort?pr=${pr}&fr=pc`)
    expect(JSON.parse(calls[4].body)).toEqual({ task_id: 'task' })
    expect(calls).toHaveLength(5)
  })

  it(`[spec: cloud-drives/unanswered-save-not-repeated] treats a failed ${kind} task poll as an unconfirmed save but a failed task as a refusal`, async () => {
    const pollError = upstream(credential, token, sources, accepted, rejected)
    const shareError = await drive(pollError.context).openShare({ code: 'code' })
    const listedError = await shareError.list('0', null)
    const failedPoll = await shareError.save('0', listedError.items, 'dest').catch((error: unknown) => error)
    expect(failedPoll).toBeInstanceOf(SaveUnconfirmedError)
    expect(failedPoll).toMatchObject({ reason: 'share' })

    const taskFailed = upstream(credential, token, sources, accepted, ok({ status: 3 }))
    const shareFailed = await drive(taskFailed.context).openShare({ code: 'code' })
    const listedFailed = await shareFailed.list('0', null)
    const failedTask = await shareFailed.save('0', listedFailed.items, 'dest').catch((error: unknown) => error)
    expect(failedTask).toBeInstanceOf(DriveError)
    expect(failedTask).not.toBeInstanceOf(SaveUnconfirmedError)
    expect(failedTask).toMatchObject({ reason: 'share' })
  })
})

describe('UC playback of a file UC hands out something else in place of', () => {
  afterEach(() => vi.unstubAllGlobals())
  const own = 'https://dl.uc.cn/film?ticket=one'
  const config: StorageConfig = {
    kind: 'uc',
    bucket: '',
    region: 'auto',
    endpoint: '',
    prefix: '',
    options: { forcePathStyle: true },
    credentials: { driveSession: credential },
  }
  const listing = ok({ list: [file] }, { _total: 1 })
  const download = ok([{ fid: file.fid, download_url: own }])
  const ownRange = new Response(null, { status: 206, headers: { 'Content-Range': 'bytes 0-0/41' } })
  const clip = new Response(null, { status: 206, headers: { 'Content-Range': 'bytes 0-0/15340287' } })
  const high = 'https://video-play-h-zb.drive.uc.cn/film/high.mp4'
  const low = 'https://video-play-c-zb.pds.uc.cn/film/low.m3u8'
  const play = (videoList: unknown[]) => ok({ video_list: videoList })
  const request = () => ucStorageGateway.createDownloadRequest!(config, { objectKey: 'Film.mkv' })
  function serve(...responses: unknown[]) {
    const { calls, context } = upstream(credential, ...responses)
    vi.stubGlobal('fetch', context.fetch)
    return calls
  }

  it('[spec: cloud-drives/uc-playback] streams a UC file whose link answers with its own size, without asking for a transcode', async () => {
    const calls = serve(listing, download, ownRange)
    const result = await request()
    expect(result).toEqual({ url: own, headers: expect.objectContaining({ Cookie: credential }), getOnly: true })
    expect(calls.map((call) => call.url.pathname)).toEqual([
      '/1/clouddrive/file/sort',
      '/1/clouddrive/file/download',
      '/film',
    ])
    expect(calls[2].method).toBe('GET')
    expect(calls[2].headers.get('Range')).toBe('bytes=0-0')
    expect(calls.some((call) => call.url.pathname === '/1/clouddrive/file/v2/play')).toBe(false)
  })

  it('[spec: cloud-drives/uc-playback] plays the best version a free account may watch when UC answers with an advert clip', async () => {
    serve(
      listing,
      download,
      clip,
      play([
        { resolution: 'super', accessable: false },
        { resolution: 'high', accessable: true, video_info: { url: high } },
        { resolution: 'low', accessable: true, video_info: { url: low } },
      ]),
    )
    const result = await request()
    expect(result.url).toBe(high)
    expect(result).not.toHaveProperty('hls')
    expect(result.url).not.toBe(own)
  })

  it('[spec: cloud-drives/uc-playback] marks an HLS version of a UC advert-clip file for streaming as HLS', async () => {
    serve(
      listing,
      download,
      clip,
      play([
        { resolution: 'high', accessable: true, video_info: {} },
        { resolution: 'low', accessable: true, video_info: { url: low } },
      ]),
    )
    expect(await request()).toMatchObject({ url: low, getOnly: true, hls: { domains: ['uc.cn'] } })
  })

  it('[spec: cloud-drives/uc-playback] carries the cookie renewed by file/download through the size check, play call and result', async () => {
    const calls = serve(
      listing,
      Response.json(download, { headers: { 'Set-Cookie': '__puus=renewed; Secure; Path=/' } }),
      clip,
      play([{ resolution: 'high', accessable: true, video_info: { url: high } }]),
    )
    const result = await request()
    expect(calls[2].headers.get('cookie')).toBe('__uid=private; __puus=renewed')
    expect(calls[3].headers.get('cookie')).toBe('__uid=private; __puus=renewed')
    expect(result.headers.Cookie).toBe('__uid=private; __puus=renewed')
  })

  it.each([
    [
      'a transcoding refusal',
      new Response(JSON.stringify({ status: 400, code: 21002, message: 'video is transcoding [转码中]' }), {
        status: 400,
      }),
    ],
    [
      'a list where no version has a url',
      play([
        { resolution: 'high', accessable: true, video_info: {} },
        { resolution: 'low', accessable: true },
      ]),
    ],
    ['an empty list', play([])],
  ])('[spec: cloud-drives/uc-playback] refuses playback for %s', async (_case, playResponse) => {
    serve(listing, download, clip, playResponse)
    const error = await request().catch((failure: unknown) => failure)
    expect(error).toBeInstanceOf(PlaybackRefusedError)
    expect((error as Error).message).toBe(
      "This UC account can't play this file outside UC. UC may still be preparing a version that can: try again in a few minutes.",
    )
  })

  it.each([
    ['authorization', new Response('denied', { status: 401 }), 'authorization'],
    ['unavailable', new Response(null, { status: 503 }), 'unavailable'],
  ])('[spec: cloud-drives/uc-playback] leaves a play call that fails with %s as its own drive error', async (_case, playResponse, reason) => {
    serve(listing, download, clip, playResponse)
    const error = await request().catch((failure: unknown) => failure)
    expect(error).not.toBeInstanceOf(PlaybackRefusedError)
    expect(error).toMatchObject({ reason })
  })

  it.each([
    ['HTTP 403', new Response('no', { status: 403 }), 'HTTP 403'],
    ['a network error', new Error('offline'), undefined],
    ['HTTP 206 without Content-Range', new Response(null, { status: 206 }), 'HTTP 206'],
  ])('[spec: cloud-drives/uc-playback] never plays a UC link whose size cannot be read (%s)', async (_case, linkResponse, status) => {
    const calls = serve(listing, download, linkResponse)
    const error = await request().catch((failure: unknown) => failure)
    expect(error).toMatchObject({ reason: 'unavailable' })
    expect(calls).toHaveLength(3)
    expect(calls.some((call) => call.url.pathname === '/1/clouddrive/file/v2/play')).toBe(false)
    const message = String(error)
    expect(message).not.toContain('ticket=one')
    expect(message).not.toContain('__puus')
    expect(message).not.toContain('__uid')
    expect(message).not.toContain('private')
    if (status) expect(message).toContain(status)
  })

  it('[spec: cloud-drives/uc-playback] streams a UC link that answers 200 with its Content-Length', async () => {
    serve(listing, download, new Response(null, { status: 200, headers: { 'Content-Length': '41' } }))
    expect((await request()).url).toBe(own)
  })

  it('[spec: cloud-drives/uc-playback] refuses a play link off the drive domain and never fetches it', async () => {
    const calls = serve(
      listing,
      download,
      clip,
      play([{ resolution: 'high', accessable: true, video_info: { url: 'https://evil.test/film.mp4' } }]),
    )
    const error = await request().catch((failure: unknown) => failure)
    expect(error).toMatchObject({ reason: 'invalid' })
    expect(calls).toHaveLength(4)
    expect(calls.some((call) => call.url.hostname === 'evil.test')).toBe(false)
  })

  it('[spec: cloud-drives/uc-playback] streams a UC file listed as empty without checking its size', async () => {
    const calls = serve(ok({ list: [{ ...file, size: 0 }] }, { _total: 1 }), download)
    expect((await request()).url).toBe(own)
    expect(calls.map((call) => call.url.pathname)).toEqual(['/1/clouddrive/file/sort', '/1/clouddrive/file/download'])
  })
})

describe('UC share digests', () => {
  it('[spec: requests/share-digest-trust] reads a UC share file md5 through file/download under the listing session', async () => {
    const md5 = 'C'.repeat(32)
    const { context, calls } = upstream(
      credential,
      token,
      sources,
      ok([{ fid: 'movie', md5: Buffer.from(md5, 'hex').toString('base64') }]),
    )
    const share = await ucWebDrive(context).openShare({ code: 'code', passcode: 'pin' })
    const [item] = (await share.list(share.rootId, null)).items
    expect(item.digest).toBeUndefined()
    expect(await share.digests?.(item)).toEqual([{ algorithm: 'md5', value: md5.toLowerCase() }])
    expect(calls.map((call) => `${call.url.origin}${call.url.pathname}`)).toEqual(
      ['share/sharepage/token', 'share/sharepage/detail', 'file/download'].map(
        (path) => `https://pc-api.uc.cn/1/clouddrive/${path}`,
      ),
    )
    expect(JSON.parse(calls[2].body)).toEqual({
      fids: ['movie'],
      pwd_id: 'code',
      stoken: 'ticket+/=',
      fids_token: ['movie-token'],
    })
  })

  it('[spec: requests/share-digest-trust] answers no digest for a reply without a readable md5, and Quark offers no read', async () => {
    const { context } = upstream(credential, token, sources, ok([{ fid: 'movie', md5: 'not-an-md5' }]))
    const share = await ucWebDrive(context).openShare({ code: 'code' })
    const [item] = (await share.list(share.rootId, null)).items
    expect(await share.digests?.(item)).toEqual([])

    const quark = upstream(credential, token)
    expect((await quarkWebDrive(quark.context).openShare({ code: 'code' })).digests).toBeUndefined()
  })
})
