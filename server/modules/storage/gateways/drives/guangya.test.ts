import { afterEach, describe, expect, it, vi } from 'vitest'
import { DriveError } from './client'
import { guangyaDrive, guangyaUpload } from './guangya'
import { input, MiB, movie, parts, upstream } from './guangya-mobile-pan123-tianyi-fixtures'

const token = 'test-personal-account-token'
const api = 'https://api.guangyapan.com/userres/v1/'
const film = { resType: 1, fileId: '42', fileName: movie.name, fileSize: movie.sizeBytes, gcid: 'v1' }
const folder = { resType: 2, fileId: '12', fileName: 'Movies', utime: 27 }
const share = { shareStatus: 1, needCode: true, leftTime: -1, shareId: 'public' }
const link = { code: share.shareId, passcode: 'AB12' }
const ok = (data: unknown) => ({ msg: 'success', data })
const saved = ok({ fileId: '42' })
const access = ok({ accessToken: 'share-ticket' })
const started = ok({ taskId: 'task' })
const uploadTask = {
  taskId: 'server-id',
  provider: 1,
  endPoint: 'https://oss-cn-beijing.aliyuncs.com',
  bucketName: 'drive-bucket',
  objectPath: '/uploads/movie name.mkv',
  creds: { accessKeyID: 'scoped-key', secretAccessKey: 'upload-private', sessionToken: 'oss-ticket' },
}
const large = { ...input, totalBytes: 8 * MiB + 1 }
const miss = ok({ canFlashUpload: false })
const ossStart = '<InitiateMultipartUploadResult><UploadId>oss-up</UploadId></InitiateMultipartUploadResult>'
const ossComplete = '<CompleteMultipartUploadResult><ETag>&quot;etag&quot;</ETag></CompleteMultipartUploadResult>'

afterEach(() => vi.useRealTimers())

describe('Guangya', () => {
  it('[spec: cloud-drives/providers] lists a paginated directory, makes a folder, renames and signs playback', async () => {
    const { context, calls } = upstream(
      `Bearer ${token}`,
      ok({ list: [folder, film], total: 101 }),
      { code: 0, data: { list: [film], total: 101 } },
      ok({ fileId: 'new' }),
      { code: 0 },
      ok({ signedURL: 'https://download.guangyacdn.com/film?sign=download' }),
    )
    const drive = guangyaDrive(context)
    expect(drive.rootId).toBe('root')
    const page = await drive.list(drive.rootId, null)
    expect(page).toEqual({
      next: '1',
      items: [
        { id: '12', name: 'Movies', folder: true, sizeBytes: 0, revision: '27' },
        { id: '42', name: movie.name, folder: false, sizeBytes: 75, revision: 'v1' },
      ],
    })
    expect((await drive.list(drive.rootId, page.next)).next).toBeNull()
    expect(await drive.createFolder('12', 'Films')).toBe('new')
    await drive.rename(page.items[1], 'Movie.mkv')
    expect(await drive.download(page.items[1])).toEqual({
      url: 'https://download.guangyacdn.com/film?sign=download',
      headers: {},
      getOnly: true,
    })
    expect(calls.map((call) => call.url.href)).toEqual(
      ['file/get_file_list', 'file/get_file_list', 'file/create_dir', 'file/rename', 'get_res_download_url'].map(
        (path) => api + path,
      ),
    )
    expect(
      calls.every(
        (c) =>
          c.method === 'POST' &&
          c.redirect === 'manual' &&
          c.headers.get('Authorization') === `Bearer ${token}` &&
          c.headers.get('Dt') === '4',
      ),
    ).toBe(true)
    expect(calls[0].headers.get('Did')).toMatch(/^[\da-f]{32}$/u)
    expect(calls.map((call) => JSON.parse(call.body))).toEqual([
      { parentId: '', page: 0, pageSize: 100, orderBy: 0, sortType: 0 },
      { parentId: '', page: 1, pageSize: 100, orderBy: 0, sortType: 0 },
      { parentId: '12', dirName: 'Films', failIfNameExist: true },
      { fileId: '42', newName: 'Movie.mkv' },
      { fileId: '42' },
    ])
  })

  it('[spec: cloud-drives/providers] sends only chosen share IDs and waits for the restore task', async () => {
    vi.useFakeTimers()
    const { context, calls } = upstream(
      token,
      ok(share),
      access,
      ok({ list: [folder], hasMore: true, cursor: 'next' }),
      ok({ list: [film, { ...film, fileId: '43' }] }),
      started,
      ok({ status: 1 }),
      ok({ status: 2, detail: { code: 0 } }),
    )
    const opened = await guangyaDrive(context).openShare(link)
    const top = await opened.list(opened.rootId, null)
    expect(top.next).toBe('next')
    const { items, next } = await opened.list(top.items[0].id, top.next)
    expect(next).toBeNull()
    const saving = opened.save('12', [items[0]], 'dest')
    await vi.runAllTimersAsync()
    await saving
    expect(calls.map((c) => c.url.href)).toEqual(
      [
        'get_share_summary',
        'get_share_access_token',
        'get_share_page_files_list',
        'get_share_page_files_list',
        'restore_share',
        'get_task_status',
        'get_task_status',
      ].map((path) => api + path),
    )
    expect(calls.map((c) => JSON.parse(c.body))).toEqual([
      { shareId: 'public' },
      { shareId: 'public', code: 'AB12' },
      { accessToken: 'share-ticket', parentId: '', pageSize: 100, orderBy: 0, sortType: 0 },
      { accessToken: 'share-ticket', parentId: '12', pageSize: 100, orderBy: 0, sortType: 0, cursor: 'next' },
      { accessToken: 'share-ticket', parentId: 'dest', fileIds: ['42'] },
      { taskId: 'task' },
      { taskId: 'task' },
    ])
  })

  it('[spec: cloud-drives/providers] refuses rejected, expired and incomplete shares and failed restores', async () => {
    const { context, calls } = upstream(
      token,
      ok({ ...share, leftTime: 0 }),
      ok(share),
      ok(share),
      { code: 400, msg: token },
      ok(share),
      access,
      ok({ list: [film], hasMore: true }),
      started,
      ok({ status: 2, detail: { code: 401 } }),
    )
    const drive = guangyaDrive(context)
    await expect(drive.openShare(link)).rejects.toMatchObject({ reason: 'share' })
    await expect(drive.openShare({ code: 'public' })).rejects.toMatchObject({ reason: 'share' })
    await expect(drive.openShare(link)).rejects.toEqual(new DriveError('share'))
    const opened = await drive.openShare(link)
    await expect(opened.list('root', null)).rejects.toMatchObject({ reason: 'invalid' })
    await expect(opened.save('root', [], 'dst')).rejects.toMatchObject({ reason: 'share' })
    await expect(opened.save('root', [movie], 'dst')).rejects.toMatchObject({ reason: 'rejected' })
    expect(calls).toHaveLength(9)
  })

  it('[spec: cloud-drives/providers] bounds pending restores and never treats an unfinished task as success', async () => {
    vi.useFakeTimers()
    const { context, calls } = upstream(token, ok(share), access, started, ...Array(5).fill(ok({ status: 0 })))
    const opened = await guangyaDrive(context).openShare(link)
    const result = expect(opened.save('root', [movie], 'dest')).rejects.toMatchObject({ reason: 'pending' })
    await vi.runAllTimersAsync()
    await result
    expect(calls).toHaveLength(8)
  })

  it.each([
    [{ code: 403, msg: token }, 'authorization'],
    [{ code: 159 }, 'conflict'],
    [{ msg: 'challenge', data: { list: [] } }, 'rejected'],
    [ok({ list: [], total: 1 }), 'invalid'],
    [ok({ list: [{ ...film, auditStatus: 3 }] }), 'invalid'],
    [ok({ list: [{ ...film, fileSize: -1 }] }), 'invalid'],
    [new Error(token), 'unavailable'],
    [new Response(null, { status: 302, headers: { Location: 'https://evil.test/' } }), 'rejected'],
    [new Response(null, { status: 401 }), 'authorization'],
    [new Response(null, { status: 409 }), 'conflict'],
    [new Response(null, { status: 500 }), 'unavailable'],
    [new Response(null, { status: 422 }), 'rejected'],
    [new Response(null, { status: 204 }), 'invalid'],
    ['invalid json', 'invalid'],
  ] as const)('[spec: cloud-drives/providers] sanitizes a failed listing (%#)', async (reply, reason) => {
    const { context } = upstream(token, reply)
    await expect(guangyaDrive(context).list('root', null)).rejects.toEqual(new DriveError(reason))
  })

  it('[spec: cloud-drives/providers] cancels unbounded metadata instead of buffering a file', async () => {
    const cancel = vi.fn()
    const body = new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array(4 * MiB + 1))
      },
      cancel,
    })
    const { context } = upstream(token, new Response(body))
    await expect(guangyaDrive(context).list('root', null)).rejects.toMatchObject({ reason: 'invalid' })
    expect(cancel).toHaveBeenCalledOnce()
  })

  it.each([
    'https://guangyapan.com.attacker.test/movie',
    'https://evil@cdn.guangyapan.com/a',
    'https://cdn.guangyapan.com:8000/a',
    'http://cdn.guangyapan.com/a',
    'bad-url',
  ])('[spec: cloud-drives/providers] rejects an unsafe playback origin (%#)', async (signedURL) => {
    const { context, calls } = upstream(token, ok({ signedURL }))
    await expect(guangyaDrive(context).download(movie)).rejects.toMatchObject({ reason: 'invalid' })
    expect(calls).toHaveLength(1)
  })

  it('[spec: cloud-drives/instant] verifies the small file MD5 reuse before skipping all parts', async () => {
    vi.useFakeTimers()
    const { context, calls } = upstream(token, { code: 156, data: { taskId: 'small' } }, { code: 145 }, saved)
    const start = guangyaUpload(context).start(input)
    await vi.runAllTimersAsync()
    expect(await start).toEqual({ instant: true, state: null, resultEtag: input.hashes.md5 })
    expect(calls[0].url.href).toBe('https://api.guangyapan.com/userres/v2/get_res_center_token')
    expect(JSON.parse(calls[0].body)).toEqual({
      capacity: 2,
      name: input.name,
      parentId: '12',
      res: { fileSize: movie.sizeBytes, md5: input.hashes.md5 },
    })
    expect(calls.slice(1).map((c) => c.url.href)).toEqual([
      `${api}file/get_info_by_task_id`,
      `${api}file/get_info_by_task_id`,
    ])
    expect(JSON.parse(calls[2].body)).toEqual({ taskId: 'small' })
  })

  it('[spec: cloud-drives/instant] proves a large file with both CID and GCID and verifies the resulting task', async () => {
    const { context, calls } = upstream(token, started, ok({ canFlashUpload: true, taskId: 'matched' }), saved)
    const start = await guangyaUpload(context).start({ ...input, totalBytes: MiB })
    expect(start).toEqual({ instant: true, state: null, resultEtag: 'EF'.repeat(20) })
    expect(calls).toHaveLength(3)
    expect(JSON.parse(calls[0].body).res).toEqual({ fileSize: MiB })
    expect(calls[1].url.href).toBe(`${api}check_can_flash_upload`)
    expect(JSON.parse(calls[1].body)).toEqual({ taskId: 'task', cid: '01'.repeat(20), gcid: 'EF'.repeat(20) })
    expect(JSON.parse(calls[2].body)).toEqual({ taskId: 'matched' })
  })

  it('[spec: cloud-drives/instant] cannot accept missing hashes, denied rapid checks or unverified files', async () => {
    const { context, calls } = upstream(token, started, { code: 400 }, { code: 156, data: { taskId: 'small' } }, ok({}))
    const upload = guangyaUpload(context)
    await expect(upload.start({ ...large, hashes: { gcid: large.hashes.gcid } })).rejects.toMatchObject({
      reason: 'invalid',
    })
    await expect(upload.start(large)).rejects.toMatchObject({ reason: 'rejected' })
    await expect(upload.start(input)).rejects.toMatchObject({ reason: 'invalid' })
    expect(calls).toHaveLength(4)
  })

  it('[spec: cloud-drives/uploads] a miss signs OSS PUTs only for requested parts, completes and verifies the file', async () => {
    const { context, calls } = upstream(token, ok(uploadTask), miss, ossStart, ossComplete, saved)
    const upload = guangyaUpload(context)
    const start = await upload.start(large)
    expect(start.instant).toBeUndefined()
    expect(start.partSizeBytes).toBe(8 * MiB)
    const state = JSON.parse(JSON.stringify(start.state))
    await expect(upload.grants?.(state, [0])).rejects.toMatchObject({ reason: 'invalid' })
    await expect(upload.complete(state, parts.slice(1))).rejects.toMatchObject({ reason: 'pending' })
    const grants = await upload.grants?.(state, [2, 1])
    const base = 'https://drive-bucket.oss-cn-beijing.aliyuncs.com/uploads/movie%20name.mkv?'
    expect(calls[2].url.href).toBe(`${base}uploads`)
    expect(calls[2].redirect).toBe('manual')
    expect(calls[2].headers.get('Authorization')).toMatch(/^OSS scoped-key:/u)
    expect(grants).toMatchObject(
      [2, 1].map((partNumber) => ({
        partNumber,
        method: 'PUT',
        url: `${base}partNumber=${partNumber}&uploadId=oss-up`,
        headers: { 'x-oss-security-token': 'oss-ticket', Authorization: expect.stringMatching(/^OSS scoped-key:/u) },
      })),
    )
    expect(JSON.stringify(grants)).not.toContain(token)
    expect(JSON.stringify(grants)).not.toContain(uploadTask.creds.secretAccessKey)
    expect(await upload.complete(state, [parts[1], parts[0]])).toBe('"etag"')
    expect(calls[3].url.href).toBe(`${base}uploadId=oss-up`)
    expect(calls[3].body).toContain('<ETag>"first"</ETag></Part><Part><PartNumber>2</PartNumber><ETag>"second"</ETag>')
    expect(calls[4].url.href).toBe(`${api}file/get_info_by_task_id`)
    expect(JSON.parse(calls[4].body)).toEqual({ taskId: 'server-id' })
  })

  it('[spec: cloud-drives/uploads] aborts just the issued multipart upload and its matching drive task', async () => {
    const { context, calls } = upstream(token, ok(uploadTask), ossStart, new Response(null, { status: 204 }), {
      code: 0,
    })
    const upload = guangyaUpload(context)
    const start = await upload.start(input)
    await upload.abort?.(start.state)
    expect(calls[2].method).toBe('DELETE')
    expect(calls[2].url.searchParams.get('uploadId')).toBe('oss-up')
    expect(calls[3].url.href).toBe(`${api}file/delete_upload_task`)
    expect(JSON.parse(calls[3].body)).toEqual({ taskIds: ['server-id'] })
  })

  it('[spec: cloud-drives/uploads] sanitizes transport failures before any OSS credentials can be exposed', async () => {
    const { context } = upstream(token, ok(uploadTask), new Error(uploadTask.creds.sessionToken))
    await expect(guangyaUpload(context).start(input)).rejects.toEqual(new DriveError('unavailable'))
  })

  it('[spec: cloud-drives/uploads] never delivers grants to a substituted OSS endpoint or unsupported cloud', async () => {
    const { context, calls } = upstream(
      token,
      ok({ ...uploadTask, endPoint: 'https://oss.bad.test' }),
      ok({ ...uploadTask, provider: 2 }),
    )
    const upload = guangyaUpload(context)
    await expect(upload.start(input)).rejects.toMatchObject({ reason: 'invalid' })
    await expect(upload.start(input)).rejects.toMatchObject({ reason: 'invalid' })
    expect(calls.every((call) => call.url.hostname === 'api.guangyapan.com')).toBe(true)
  })

  it('[spec: cloud-drives/uploads] withholds OSS headers if the drive echoes its account session as a grant', async () => {
    const { context, calls } = upstream(
      token,
      ok({ ...uploadTask, creds: { ...uploadTask.creds, sessionToken: token } }),
    )
    await expect(guangyaUpload(context).start(input)).rejects.toEqual(new DriveError('invalid'))
    expect(calls).toHaveLength(1)
  })

  it('[spec: cloud-drives/providers] reads a public share, detects a truncated page and rejects a denied HTTP response', async () => {
    const { context, calls } = upstream(
      token,
      ok({ ...share, needCode: false }),
      access,
      ok({ list: Array.from({ length: 100 }, (_, i) => ({ ...film, fileId: String(i + 1) })) }),
      ok({ list: [] }),
      new Response(null, { status: 400 }),
    )
    const drive = guangyaDrive(context)
    const opened = await drive.openShare({ code: link.code })
    expect(JSON.parse(calls[1].body)).toEqual({ shareId: link.code, code: '' })
    const first = await drive.list('root', null)
    expect(first.next).toBe('1')
    expect((await drive.list('root', first.next)).next).toBeNull()
    await expect(opened.list('root', null)).rejects.toMatchObject({ reason: 'share' })
  })
})
