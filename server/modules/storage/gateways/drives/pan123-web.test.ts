import { Buffer } from 'node:buffer'
import { crc32 } from 'node:zlib'
import { input, MiB, movie, parts, upstream } from '@server/test-support/guangya-mobile-pan123-tianyi-fixtures'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DriveError, SaveUnconfirmedError } from './client'
import { pan123WebDrive as drive123, pan123WebUpload as upload123 } from './pan123-web'

const token = 'account.token.secret'
const personal = 'https://yun.123pan.cn'
const control = 'https://api.123278.com'
const sharing = 'https://www.123865.com'
const cdn = 'https://cdn.123pan.cn/movie?sig=read'
const stored = { FileId: '42', FileName: movie.name, Size: 75, Etag: 'v1', S3KeyFlag: 'flag', Type: 0 }
const folder = { FileId: 12, FileName: 'Movies', Type: 1, UpdateAt: 'now' }
const opened = { code: 'link-id', passcode: 'code' }
const ok = (data: unknown) => ({ code: 0, data })
const wrap = (url: string) =>
  ok({
    DownloadUrl: `${personal}/download?params=${encodeURIComponent(Buffer.from(url).toString('base64'))}`,
  })
const transfer = {
  FileId: 42,
  StorageNode: 'A',
  Bucket: 'uploads',
  Key: 'only/film',
  UploadId: 'id',
  Reuse: false,
  SliceSize: '16777216',
  SecretAccessKey: 'backend-only',
}
const first = 'https://upload.123pan.com/part1?sig=one'
const second = 'https://upload.123pan.com/part2?sig=two'
const large = { ...input, totalBytes: 16 * MiB + 1 }

afterEach(() => vi.useRealTimers())

function checkSignature(url: URL) {
  const pair = [...url.searchParams].find(([key]) => /^\d+$/u.test(key))
  expect(pair).toBeDefined()
  if (!pair) return
  const [name, value] = pair
  const [time, nonce, sum] = value.split('-')
  const clean = new URL(url)
  clean.searchParams.delete(name)
  const path = clean.origin === sharing ? clean.pathname + clean.search : clean.pathname
  expect(sum).toBe(String(crc32([time, nonce, path, 'web', 3, name].join('|'))))
}

describe('123 Pan', () => {
  it('[spec: cloud-drives/providers] preserves 64-bit IDs across browsing, folder creation, rename and playback', async () => {
    vi.useFakeTimers().setSystemTime(new Date('2026-03-01T16:05:06.789Z'))
    const id = '9223372036854775689'
    const page = JSON.stringify(ok({ Next: 'page-token', InfoList: [folder, stored] })).replace('"42"', id)
    const { context, calls } = upstream(
      `Bearer ${token}`,
      page,
      ok({ Next: -1, InfoList: [stored] }),
      ok({ Info: { FileId: 44 } }),
      { code: 0 },
      wrap(`${personal}/ticket`),
      new Response(null, { status: 302, headers: { Location: cdn } }),
    )
    const drive = drive123(context)
    expect(drive.rootId).toBe('0')
    const top = await drive.list(drive.rootId, null)
    expect(top.items).toEqual([
      { id: '12', name: 'Movies', folder: true, sizeBytes: 0, revision: 'now' },
      { ...movie, id, digest: { algorithm: 'md5', value: stored.Etag } },
    ])
    expect((await drive.list('0', top.next)).next).toBeNull()
    expect(await drive.createFolder('0', 'Films')).toBe('44')
    const film = top.items[1]
    await drive.rename(film, 'New name')
    expect(await drive.download(film)).toEqual({ url: cdn, getOnly: true, headers: { Referer: `${personal}/` } })
    const requests = calls.slice(0, -1)
    expect(requests.map((c) => c.url.pathname)).toEqual(
      ['list/new', 'list/new', 'upload_request', 'rename', 'download_info'].map((path) => `/b/api/file/${path}`),
    )
    for (const c of requests) {
      expect(c.url.origin).toBe(control)
      expect(c.headers.get('Origin')).toBe(personal)
      expect(c.headers.get('Referer')).toBe(`${personal}/`)
      expect(c.headers.get('Authorization')).toBe(`Bearer ${token}`)
      expect(c.headers.get('platform')).toBe('web')
      expect(c.headers.get('app-version')).toBe('3')
      expect(c.headers.get('Content-Type')).toBe('application/json')
      expect(c.url.searchParams.get('1153062606')).toMatch(/^1772381106-\d{1,7}-\d+$/u)
      expect(c.redirect).toBe('manual')
      checkSignature(c.url)
    }
    expect(Object.fromEntries(calls[0].url.searchParams)).toMatchObject({
      next: '0',
      Page: '1',
      limit: '100',
      orderBy: 'file_id',
      orderDirection: 'desc',
      parentFileId: '0',
      driveId: '0',
      trashed: 'false',
      SearchData: '',
      OnlyLookAbnormalFile: '0',
      event: 'homeListFile',
      operateType: '4',
      inDirectSpace: 'false',
    })
    expect(Object.fromEntries(calls[1].url.searchParams)).toMatchObject({ Page: '2', next: '0' })
    expect(JSON.parse(calls[2].body)).toEqual({
      driveId: 0,
      fileName: 'Films',
      type: 1,
      parentFileId: 0,
      etag: '',
      size: 0,
    })
    expect(calls[3].body).toBe(`{"driveId":0,"fileId":${id},"fileName":"New name"}`)
    expect(calls[4].body).toContain(`"fileId":${id}`)
    expect(JSON.parse(calls[4].body)).toMatchObject({ s3keyFlag: 'flag', etag: 'v1', size: 75 })
    expect(calls[5].url.href).toBe(`${personal}/ticket`)
    expect(calls[5].headers.has('Authorization')).toBe(false)
    expect(calls[5].headers.get('Referer')).toBe(`${personal}/`)
    expect(calls[5].redirect).toBe('manual')
  })

  it.each([
    '-1',
    '1.5',
  ])('[spec: cloud-drives/providers] refuses a noncanonical numeric parent ID %s before serializing it', async (parentId) => {
    const { context, calls } = upstream(token)
    await expect(drive123(context).createFolder(parentId, 'Films')).rejects.toEqual(new DriveError('invalid'))
    expect(calls).toHaveLength(0)
  })

  it('[spec: cloud-drives/providers] resolves JSON tickets and byte URLs without forwarding sign-in', async () => {
    const { context, calls } = upstream(
      token,
      ok({ DownloadUrl: personal }),
      Response.json({ data: { redirect_url: cdn } }),
      ok({ DownloadUrl: cdn }),
      new Response(new Uint8Array([1]), { status: 206 }),
      ok({ DownloadUrl: cdn }),
      new Response('x', { status: 206, headers: { 'Content-Type': 'video/mp4' } }),
      ok({ DownloadUrl: cdn }),
      new Response('sign-in', { headers: { 'Content-Type': 'text/html' } }),
    )
    const drive = drive123(context)
    expect((await drive.download(movie)).url).toBe(cdn)
    expect((await drive.download(movie)).url).toBe(cdn)
    expect((await drive.download(movie)).url).toBe(cdn)
    await expect(drive.download(movie)).rejects.toEqual(new DriveError('rejected'))
    expect(calls[1].headers.get('Range')).toBe('bytes=0-0')
    expect(calls[3].headers.has('Authorization')).toBe(false)
  })

  it('[spec: cloud-drives/providers] permits the provider ticket and CDN hosts without forwarding account headers', async () => {
    const ticket = 'https://download.123278.com/ticket'
    const location = 'https://media.123865.com/file'
    const { context, calls } = upstream(token, wrap(ticket), new Response(null, { status: 302, headers: { location } }))
    expect((await drive123(context).download(movie)).url).toBe(location)
    expect(calls[1].url.href).toBe(ticket)
    expect(calls[1].headers.has('Authorization')).toBe(false)
  })

  it('[spec: cloud-drives/providers] follows the CDN ticket chain 123 hands the web client', async () => {
    const ticket = 'https://user-other-pay-download-cdn.123295.com/file?sig=a'
    const media = 'https://223-109-125-229-v3.pd1.cjjd19.com/file?sig=b'
    const outer = `https://web-pro2.cjjd18.com/download-v2/?params=${encodeURIComponent(Buffer.from(ticket).toString('base64'))}`
    const { context, calls } = upstream(
      token,
      ok({ DownloadUrl: outer }),
      Response.json({ data: { redirect_url: media } }),
    )
    expect((await drive123(context).download(movie)).url).toBe(media)
    expect(calls[1].url.href).toBe(ticket)
    expect(calls[1].headers.has('Authorization')).toBe(false)
  })

  it('[spec: cloud-drives/providers] restricts each ticket hop and reports provider and network errors safely', async () => {
    const { context, calls } = upstream(
      token,
      wrap('https://123pan.cn.evil.test/file'),
      wrap(cdn),
      new Response(null, { status: 302, headers: { Location: 'https://evil.test/movie' } }),
      wrap(cdn),
      new Response(null, { status: 403 }),
      wrap(cdn),
      new Error(token),
    )
    const drive = drive123(context)
    await expect(drive.download(movie)).rejects.toMatchObject({ reason: 'invalid' })
    await expect(drive.download(movie)).rejects.toMatchObject({ reason: 'invalid' })
    await expect(drive.download(movie)).rejects.toMatchObject({ reason: 'rejected' })
    await expect(drive.download(movie)).rejects.toEqual(new DriveError('unavailable'))
    expect(calls.every((c) => [control, 'https://cdn.123pan.cn'].includes(c.url.origin))).toBe(true)
  })

  it('[spec: cloud-drives/providers] copies one selected item from a protected share and polls only that task', async () => {
    vi.useFakeTimers()
    const { context, calls } = upstream(
      token,
      ok({ Expired: false, Next: '1', InfoList: [folder] }),
      ok({ Expired: false, Next: '-1', InfoList: [stored, { ...stored, FileId: 77 }] }),
      ok({ taskID: 'transfer-id' }),
      ok({ status: 0 }),
      ok({ status: 2, errorCode: 0 }),
    )
    const share = await drive123(context).openShare(opened)
    const top = await share.list(share.rootId, null)
    const nested = await share.list(top.items[0].id, null)
    expect(nested.next).toBeNull()
    const saving = share.save('12', [nested.items[0]], '31')
    await vi.runAllTimersAsync()
    await saving
    const copy = '/api/restful/goapi/v1/file/copy/save'
    expect(calls.map((c) => c.url.pathname)).toEqual([
      '/api/share/get',
      '/api/share/get',
      copy,
      `${copy}/get`,
      `${copy}/get`,
    ])
    expect(calls.every((c) => c.url.origin === sharing && c.headers.get('Authorization') === `Bearer ${token}`)).toBe(
      true,
    )
    for (const c of calls) checkSignature(c.url)
    expect(Object.fromEntries(calls[1].url.searchParams)).toMatchObject({
      ParentFileId: '12',
      SharePwd: 'code',
      shareKey: 'link-id',
    })
    expect(JSON.parse(calls[2].body)).toEqual({
      fileList: [{ fileID: 42, size: 75, etag: 'v1', type: 0, parentFileID: 31, fileName: movie.name, driveID: 0 }],
      shareKey: 'link-id',
      sharePwd: 'code',
      currentLevel: 1,
      superAdmin: null,
    })
    expect(calls[3].url.searchParams.get('taskID')).toBe('transfer-id')
  })

  it('[spec: cloud-drives/providers] rejects invalid lists, revoked credentials, paid or expired shares and failed copies', async () => {
    const { context, calls } = upstream(
      token,
      { code: 401 },
      ok({ InfoList: [], Next: null }),
      { code: 5103, message: token },
      ok({ InfoList: [], Next: '-1', Expired: true }),
      ok({ InfoList: [], Next: '-1', Expired: false, IsPaidPreview: true }),
      ok({ taskID: 123 }),
      ok({ status: 3 }),
    )
    const drive = drive123(context)
    await expect(drive.list('0', null)).rejects.toEqual(new DriveError('authorization'))
    await expect(drive.list('0', null)).rejects.toMatchObject({ reason: 'invalid' })
    const share = await drive.openShare({ code: 'public' })
    for (let i = 0; i < 3; i++) await expect(share.list('0', null)).rejects.toEqual(new DriveError('share'))
    await expect(share.save('0', [movie], '12')).rejects.toMatchObject({ reason: 'rejected' })
    expect(JSON.parse(calls[5].body)).toMatchObject({ sharePwd: null, currentLevel: 0 })
    expect(calls[6].url.searchParams.get('taskID')).toBe('123')
  })

  it('[spec: cloud-drives/providers] follows public share cursors across full pages, including a first token of zero', async () => {
    const page = (Next: string) => ok({ Expired: false, Next, InfoList: [stored], Len: 1 })
    const { context, calls } = upstream(token, page('0'), page('second'), page('-1'), { code: 403 })
    const share = await drive123(context).openShare({ code: 'public' })
    expect(share.rootId).toBe('0')
    const first = await share.list(share.rootId, null)
    expect(first.next).toBe('[2,"0"]')
    const second = await share.list(share.rootId, first.next)
    expect(second.next).toBe('[3,"second"]')
    expect((await share.list(share.rootId, second.next)).next).toBeNull()
    expect(Object.fromEntries(calls[2].url.searchParams)).toMatchObject({
      ParentFileId: '0',
      Page: '3',
      SharePwd: '',
      next: 'second',
    })
    await expect(share.list(share.rootId, null)).rejects.toEqual(new DriveError('authorization'))
  })

  it.each([
    { status: -1 },
    { status: 2, errorCode: 9 },
  ])('[spec: cloud-drives/providers] stops a failed copy without polling again (%#)', async (result) => {
    vi.useFakeTimers()
    const { context, calls } = upstream(token, ok({ taskID: 45 }), ok(result), ok({ status: 2 }))
    const share = await drive123(context).openShare(opened)
    const copy = expect(share.save('0', [movie], '12')).rejects.toEqual(new DriveError('rejected'))
    await vi.runAllTimersAsync()
    await copy
    expect(calls).toHaveLength(2)
  })

  it('[spec: cloud-drives/instant] uses the created file info when reuse also returns a separate account upload id', async () => {
    const { context } = upstream(
      token,
      ok({
        FileId: 171676530329395,
        Reuse: true,
        Key: 'dedup',
        Info: {
          FileId: 39902486,
          FileName: input.name,
          ParentFileId: Number(input.parentId),
          Type: 0,
          Size: input.totalBytes,
          Etag: input.hashes.md5,
        },
      }),
    )
    await expect(upload123(context).start(input)).resolves.toEqual({
      instant: true,
      state: null,
      resultEtag: input.hashes.md5,
      fileId: '39902486',
    })
  })

  it('[spec: cloud-drives/instant] accepts explicit MD5 reuse for this file and stops before any PUT', async () => {
    const { context, calls } = upstream(token, ok({ FileId: 42, Reuse: true }))
    const result = await upload123(context).start(input)
    expect(result).toEqual({ instant: true, state: null, resultEtag: input.hashes.md5, fileId: '42' })
    expect(calls).toHaveLength(1)
    expect(calls[0].url.pathname).toBe('/b/api/file/upload_request')
    expect(JSON.parse(calls[0].body)).toEqual({
      driveId: 0,
      RequestSource: null,
      etag: input.hashes.md5,
      fileName: movie.name,
      parentFileId: 12,
      size: 75,
      type: 0,
    })
  })

  it('[spec: cloud-drives/instant] refuses missing or ambiguous reuse responses and never overwrites a conflict', async () => {
    const { context, calls } = upstream(
      token,
      { code: 5060, message: token },
      { ...ok({ FileId: 42, Reuse: true }), success: false },
      ok({ FileId: 42 }),
      ok({ FileId: 42, Reuse: false, Key: '' }),
      ok({ Reuse: true }),
    )
    const upload = upload123(context)
    await expect(upload.start({ ...input, hashes: {} })).rejects.toMatchObject({ reason: 'invalid' })
    await expect(upload.start(input)).rejects.toEqual(new DriveError('rejected'))
    for (let i = 0; i < 4; i++) await expect(upload.start(input)).rejects.toMatchObject({ reason: 'invalid' })
    expect(calls).toHaveLength(5)
    expect(calls.every((c) => !('duplicate' in JSON.parse(c.body)))).toBe(true)
  })

  it('[spec: cloud-drives/uploads] a single PUT uses object auth and completes with isMultipart false', async () => {
    vi.useFakeTimers().setSystemTime(1_800_000_000_000)
    const { context, calls } = upstream(token, ok(transfer), ok({ presignedUrls: { 1: first } }), { code: 0 })
    const upload = upload123(context)
    const start = await upload.start(input)
    expect(start.instant).toBeUndefined()
    expect(start.partSizeBytes).toBe(16 * MiB)
    expect(JSON.stringify(start.state)).not.toContain(transfer.SecretAccessKey)
    const grants = await upload.grants?.(start.state, [1])
    expect(grants).toEqual([
      { partNumber: 1, method: 'PUT', url: first, headers: { Referer: `${personal}/` }, expiresAt: 1_800_000_600_000 },
    ])
    expect(calls[1].url.pathname).toBe('/b/api/file/s3_upload_object/auth')
    expect(JSON.parse(calls[1].body)).toMatchObject({ partNumberStart: 1, partNumberEnd: 2 })
    expect(await upload.complete(start.state, parts.slice(0, 1))).toEqual({
      resultEtag: input.hashes.md5,
      fileId: '42',
    })
    expect(JSON.parse(calls[2].body)).toMatchObject({ isMultipart: false, fileId: 42, fileSize: 75 })
  })

  it('[spec: cloud-drives/uploads] completes exactly one slice as a single PUT without listing multipart data', async () => {
    const { context, calls } = upstream(token, ok(transfer), ok({ presignedUrls: { 1: first } }), ok({}))
    const writer = upload123(context)
    const { state } = await writer.start({ ...input, totalBytes: 16 * MiB })
    expect((await writer.grants?.(state, [1]))?.[0].url).toBe(first)
    expect(await writer.complete(state, [parts[0]])).toEqual({ resultEtag: input.hashes.md5, fileId: '42' })
    expect(calls[1].url.pathname).toBe('/b/api/file/s3_upload_object/auth')
    expect(JSON.parse(calls[2].body).isMultipart).toBe(false)
  })

  it('[spec: cloud-drives/uploads] allows ten thousand slices and requests only the noncontiguous parts still needed', async () => {
    const { context, calls } = upstream(
      token,
      ok(transfer),
      ok({ Parts: [] }),
      ok({ presignedUrls: { 1: first } }),
      ok({ presignedUrls: { 10000: second } }),
    )
    const writer = upload123(context)
    const { state } = await writer.start({ ...input, totalBytes: 10_000 * 16 * MiB })
    expect((await writer.grants?.(state, [1, 10000]))?.map((g) => g.partNumber)).toEqual([1, 10000])
    expect(calls.slice(2).map((call) => JSON.parse(call.body))).toMatchObject([
      { partNumberStart: 1, partNumberEnd: 2 },
      { partNumberStart: 10000, partNumberEnd: 10001 },
    ])
  })

  it('[spec: cloud-drives/uploads] a miss grants requested contiguous parts without account keys and requires every part before committing', async () => {
    const { context, calls } = upstream(
      token,
      ok(transfer),
      ok({ Parts: null }),
      ok({ presignedUrls: { 1: first, 2: second } }),
      ok({}),
    )
    const upload = upload123(context)
    const { state } = await upload.start(large)
    await expect(upload.grants?.(state, [1, 1])).rejects.toMatchObject({ reason: 'invalid' })
    await expect(upload.grants?.(state, [3])).rejects.toMatchObject({ reason: 'invalid' })
    await expect(upload.complete(state, parts.slice(1))).rejects.toMatchObject({ reason: 'pending' })
    const grants = await upload.grants?.(state, [1, 2])
    expect(grants?.map(({ url }) => url)).toEqual([first, second])
    expect(JSON.stringify(grants)).not.toContain(token)
    expect(JSON.stringify(grants)).not.toContain(transfer.SecretAccessKey)
    expect(calls[2].url.pathname).toBe('/b/api/file/s3_repare_upload_parts_batch')
    const body = { bucket: 'uploads', key: 'only/film', uploadId: 'id', StorageNode: 'A' }
    expect(calls[1].url.pathname).toBe('/b/api/file/s3_list_upload_parts')
    expect(JSON.parse(calls[1].body)).toEqual(body)
    expect(JSON.parse(calls[2].body)).toEqual({ ...body, partNumberStart: 1, partNumberEnd: 3 })
    expect(await upload.complete(state, parts)).toEqual({ resultEtag: input.hashes.md5, fileId: '42' })
    expect(calls[3].url.pathname).toBe('/b/api/file/upload_complete/v2')
    expect(JSON.parse(calls[3].body)).toEqual({ ...body, fileId: 42, fileSize: large.totalBytes, isMultipart: true })
  })

  it('[spec: cloud-drives/uploads] splits grant batches, rejects missing or unsafe URLs and propagates a rejected commit', async () => {
    const presignedUrls = Object.fromEntries(Array.from({ length: 11 }, (_, i) => [i + 1, first + i]))
    const { context, calls } = upstream(
      token,
      ok(transfer),
      ok({ Parts: null }),
      ok({ presignedUrls }),
      ok({ presignedUrls }),
      ok({ presignedUrls: {} }),
      ok({ presignedUrls: { 1: 'https://unrelated.test' } }),
      { code: 409 },
    )
    const upload = upload123(context)
    const start = await upload.start({ ...input, totalBytes: 11 * 16 * MiB })
    const numbers = Array.from({ length: 11 }, (_, i) => i + 1)
    expect(await upload.grants?.(start.state, numbers)).toHaveLength(11)
    expect(JSON.parse(calls[2].body)).toMatchObject({ partNumberStart: 1, partNumberEnd: 11 })
    expect(JSON.parse(calls[3].body)).toMatchObject({ partNumberStart: 11, partNumberEnd: 12 })
    await expect(upload.grants?.(start.state, [1])).rejects.toMatchObject({ reason: 'invalid' })
    await expect(upload.grants?.(start.state, [1])).rejects.toMatchObject({ reason: 'invalid' })
    await expect(
      upload.complete(
        start.state,
        numbers.map((partNumber) => ({ partNumber, etag: 'ok' })),
      ),
    ).rejects.toMatchObject({ reason: 'rejected' })
  })

  it('[spec: cloud-drives/providers] accepts a terminal empty share cursor only with a consistent length', async () => {
    const { context } = upstream(
      token,
      ok({ Expired: false, InfoList: [stored], Next: '', Len: 1 }),
      ok({ Expired: false, InfoList: [stored], Next: '', Len: 2 }),
      ok({ InfoList: [], Next: '-1', Total: 3 }),
    )
    const drive = drive123(context)
    const share = await drive.openShare(opened)
    expect((await share.list('0', null)).next).toBeNull()
    await expect(share.list('0', null)).rejects.toMatchObject({ reason: 'invalid' })
    await expect(drive.list('0', null)).rejects.toMatchObject({ reason: 'invalid' })
  })

  it('[spec: cloud-drives/instant] verifies zero-ID reuse against a destination page containing a positive ID and matching MD5', async () => {
    const rapid = ok({ Reuse: true, FileId: 0, Key: 'dedup' })
    const actual = { ...stored, Etag: input.hashes.md5 }
    const { context, calls } = upstream(
      token,
      rapid,
      ok({ InfoList: [folder], Next: '1' }),
      ok({ InfoList: [actual], Next: '-1' }),
      rapid,
      ok({ InfoList: [stored], Next: '-1' }),
      rapid,
      ok({ InfoList: [], Next: '-1' }),
    )
    const writer = upload123(context)
    expect((await writer.start(input)).instant).toBe(true)
    expect(calls.map((c) => c.url.pathname)).toEqual([
      '/b/api/file/upload_request',
      '/b/api/file/list/new',
      '/b/api/file/list/new',
    ])
    expect(calls[1].url.searchParams.get('parentFileId')).toBe('12')
    expect(calls[2].url.searchParams.get('Page')).toBe('2')
    await expect(writer.start(input)).rejects.toMatchObject({ reason: 'conflict' })
    await expect(writer.start(input)).rejects.toMatchObject({ reason: 'pending' })
  })

  it('[spec: cloud-drives/instant] rejects ambiguous zero-ID reuse even when a second match is on a later page', async () => {
    const file = { ...stored, Etag: input.hashes.md5 }
    const { context, calls } = upstream(
      token,
      ok({ Reuse: true, FileId: 0, Key: 'dedup' }),
      ok({ InfoList: [file], Next: '1' }),
      ok({ InfoList: [{ ...file, FileId: 43 }], Next: '-1' }),
    )
    await expect(upload123(context).start(input)).rejects.toEqual(new DriveError('conflict'))
    expect(calls).toHaveLength(3)
  })

  it('[spec: cloud-drives/instant] verifies the identity embedded in a reuse receipt and refuses mismatched files', async () => {
    const Info = { ...stored, ParentFileId: 12, Etag: input.hashes.md5 }
    for (const FileId of [undefined, 0, '0', 42]) {
      const { context, calls } = upstream(token, ok({ Reuse: true, FileId, Info }))
      expect((await upload123(context).start(input)).instant).toBe(true)
      expect(calls).toHaveLength(1)
    }
    for (const mismatch of [
      { Info: { ...Info, Size: 2 } },
      { Info: { ...Info, ParentFileId: 13 } },
      { Info: { ...Info, FileName: 'Different.mkv' } },
    ]) {
      const { context } = upstream(token, ok({ Reuse: true, ...mismatch }))
      await expect(upload123(context).start(input)).rejects.toMatchObject({ reason: 'conflict' })
    }
    const { context, calls } = upstream(token, ok({ Reuse: true, FileId: 0 }))
    await expect(upload123(context).start(input)).rejects.toMatchObject({ reason: 'invalid' })
    expect(calls).toHaveLength(1)
  })

  it.each(['-42', '42.0'])('[spec: cloud-drives/instant] refuses noncanonical reuse IDs (%s)', async (FileId) => {
    const { context } = upstream(token, ok({ Reuse: true, FileId }))
    await expect(upload123(context).start(input)).rejects.toEqual(new DriveError('invalid'))
  })

  it('[spec: cloud-drives/uploads] respects 32 MiB slices and validates the final copy even if its ID changed', async () => {
    const totalBytes = 160 * MiB + 1
    const file_info = { ...stored, ParentFileId: 12, FileId: 97, Etag: input.hashes.md5, Size: totalBytes }
    const { context, calls } = upstream(
      token,
      ok({ ...transfer, SliceSize: '33554432' }),
      ok({ Parts: null }),
      ok({ presignedUrls: { 6: second } }),
      ok({ file_info }),
      ok({ file_info: { ...file_info, Etag: 'wrong' } }),
    )
    const writer = upload123(context)
    const start = await writer.start({ ...input, totalBytes })
    expect(start.partSizeBytes).toBe(32 * MiB)
    await expect(writer.grants?.(start.state, [7])).rejects.toMatchObject({ reason: 'invalid' })
    expect((await writer.grants?.(start.state, [6]))?.[0].url).toBe(second)
    expect(JSON.parse(calls[2].body)).toMatchObject({ partNumberStart: 6, partNumberEnd: 7 })
    const received = Array.from({ length: 6 }, (_, i) => ({ partNumber: i + 1, etag: 'etag' }))
    expect(await writer.complete(start.state, received)).toEqual({ resultEtag: input.hashes.md5, fileId: '97' })
    await expect(writer.complete(start.state, received)).rejects.toMatchObject({ reason: 'conflict' })
  })

  it('[spec: cloud-drives/uploads] takes the larger slices 123 hands a multi-gigabyte file', async () => {
    const totalBytes = 4729724227
    const { context } = upstream(token, ok({ ...transfer, SliceSize: '67108864' }), ok({ Parts: null }))
    const start = await upload123(context).start({ ...input, totalBytes })
    expect(start.partSizeBytes).toBe(64 * MiB)
  })

  it('[spec: cloud-drives/uploads] refuses unknown part sizes, excessive part counts and an unverified prior upload', async () => {
    const { context, calls } = upstream(
      token,
      ok({ ...transfer, SliceSize: '5' }),
      ok(transfer),
      ok(transfer),
      ok({ Parts: [{ PartNumber: 1 }] }),
    )
    const writer = upload123(context)
    await expect(writer.start(input)).rejects.toMatchObject({ reason: 'invalid' })
    await expect(writer.start({ ...input, totalBytes: 10000 * 16 * MiB + 1 })).rejects.toMatchObject({
      reason: 'rejected',
    })
    await expect(writer.start(large)).rejects.toMatchObject({ reason: 'invalid' })
    expect(calls).toHaveLength(4)
  })

  it('[spec: cloud-drives/uploads] withholds even a trusted part URL containing the account token', async () => {
    const { context } = upstream(`Bearer ${token}`, ok(transfer), ok({ presignedUrls: { 1: `${first}&key=${token}` } }))
    const writer = upload123(context)
    const { state } = await writer.start(input)
    await expect(writer.grants?.(state, [1])).rejects.toEqual(new DriveError('invalid'))
  })

  it('[spec: cloud-drives/uploads] rejects malformed escaped paths instead of issuing an unchecked grant', async () => {
    const { context } = upstream(token, ok(transfer), ok({ presignedUrls: { 1: 'https://upload.123pan.com/bad%zz' } }))
    const writer = upload123(context)
    const { state } = await writer.start(input)
    await expect(writer.grants?.(state, [1])).rejects.toEqual(new DriveError('invalid'))
  })

  it('[spec: cloud-drives/providers] accepts the directly created folder ID and rejects a repeated listing cursor', async () => {
    const listed = ok({ InfoList: [stored], Next: 'unchanged' })
    const { context } = upstream(token, ok({ FileId: 20 }), listed, listed)
    const drive = drive123(context)
    expect(await drive.createFolder('0', 'Films')).toBe('20')
    const first = await drive.list('20', null)
    await expect(drive.list('20', first.next)).rejects.toMatchObject({ reason: 'invalid' })
  })

  it('[spec: cloud-drives/unanswered-save-not-repeated] treats a failed copy poll as an unconfirmed save but a failed task as a refusal', async () => {
    const pollError = upstream(token, ok({ taskID: 'transfer-id' }), { code: 401 })
    const shareError = await drive123(pollError.context).openShare(opened)
    const failedPoll = await shareError.save('0', [movie], '12').catch((error: unknown) => error)
    expect(failedPoll).toBeInstanceOf(SaveUnconfirmedError)
    expect(failedPoll).toMatchObject({ reason: 'authorization' })

    const taskFailed = upstream(token, ok({ taskID: 'transfer-id' }), ok({ status: -1 }))
    const shareFailed = await drive123(taskFailed.context).openShare(opened)
    const failedTask = await shareFailed.save('0', [movie], '12').catch((error: unknown) => error)
    expect(failedTask).toBeInstanceOf(DriveError)
    expect(failedTask).not.toBeInstanceOf(SaveUnconfirmedError)
    expect(failedTask).toMatchObject({ reason: 'rejected' })
  })
})
