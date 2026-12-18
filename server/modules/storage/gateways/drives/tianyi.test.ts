import { Buffer } from 'node:buffer'
import { createDecipheriv, createHash, createHmac, generateKeyPairSync } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DriveError } from './client'
import { input, MiB, movie, parts, upstream } from './guangya-mobile-pan123-tianyi-fixtures'
import { tianyiDrive, tianyiUpload } from './tianyi'

const cookie = 'cloudSession=account-secret; device=test'
const root = 'https://cloud.189.cn'
const ok = { res_code: 0 }
const id = '9223372036854775689'
const film = { id, name: movie.name, size: movie.sizeBytes, md5: 'v1', lastOpTime: 'yesterday' }
const folder = { id: 50, name: 'Movies', lastOpTime: 'today' }
const fileListAO = { count: 2, folderList: [folder], fileList: [film] }
const cdn = 'https://files.ctyun.cn/resource?download=signed'
const link = { code: 'share', passcode: '1234' }
const share = {
  ...ok,
  shareId: 1001,
  fileId: 50,
  isFolder: true,
  shareMode: 1,
  reviewStatus: 1,
  needAccessCode: 1,
  accessCode: link.passcode,
  expireTime: 0,
}
const uploadHost = 'https://upload.cloud.189.cn'
const user = { sessionKey: 'session-for-control-only' }
const rsa = {
  pkId: 'test-key',
  pubKey: generateKeyPairSync('rsa', { modulusLength: 1024 })
    .publicKey.export({ format: 'der', type: 'spki' })
    .toString('base64'),
}
const hit = { code: 'SUCCESS', data: { uploadFileId: 'job', fileDataExists: '1' } }
const miss = { code: 'SUCCESS', data: { uploadFileId: 'job', fileDataExists: 0 } }
const committed = { code: 'SUCCESS' }
const single = {
  ...input,
  name: '电影 & Film.mkv',
  hashes: { md5: 'ab'.repeat(16), partMd5: ['ab'.repeat(16)], partSizeBytes: 10 * MiB },
}
const multiple = {
  ...single,
  totalBytes: 10 * MiB + 1,
  hashes: { ...single.hashes, partMd5: ['cd'.repeat(16), 'ef'.repeat(16)] },
}
const part = {
  requestURL: 'https://files.ctyunapi.cn/movie?part=1&sig=signed',
  requestHeader: 'Content-Type=application/octet-stream&Content-MD5=Ab%2BC%3D%3D&Authorization=AWS%20scoped%3Asig%3D',
}
const uuid = '01234567-89ab-4def-8123-456789abcdef'

function inspect(call: ReturnType<typeof upstream>['calls'][number], method: string) {
  const uri = `/person/${method}`
  const params = call.url.searchParams.get('params') ?? ''
  const date = call.headers.get('X-Request-Date')
  expect(call.url.origin + call.url.pathname).toBe(uploadHost + uri)
  expect(call.method).toBe('GET')
  expect(call.redirect).toBe('manual')
  expect(call.headers.has('Cookie')).toBe(false)
  expect(call.headers.get('SessionKey')).toBe(user.sessionKey)
  expect(call.headers.get('PkId')).toBe(rsa.pkId)
  expect(call.headers.get('X-Request-ID')).toBe(uuid)
  expect(Buffer.from(call.headers.get('EncryptionText') ?? '', 'base64')).toHaveLength(128)
  const secret = '0123456789ab4def81234567'
  const sign = `SessionKey=${user.sessionKey}&Operate=GET&RequestURI=${uri}&Date=${date}&params=${params}`
  expect(call.headers.get('Signature')).toBe(createHmac('sha1', secret).update(sign).digest('hex'))
  const aes = createDecipheriv('aes-128-ecb', Buffer.from(secret.slice(0, 16)), Buffer.alloc(0))
  return aes.update(params, 'hex', 'utf8') + aes.final('utf8')
}

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('Tianyi', () => {
  it('[spec: cloud-drives/providers] pages through special folders and exact long IDs, creates and renames folders and files', async () => {
    const data = { ...ok, fileListAO: { ...fileListAO, count: 61 } }
    const { context, calls } = upstream(
      cookie,
      JSON.stringify(data).replace(`"${id}"`, id),
      { ...ok, fileListAO: { count: 1, folderList: [{ id: -13, name: 'Video' }] } },
      { ...ok, id: 55, name: 'New' },
      ok,
      ok,
    )
    const drive = tianyiDrive(context)
    expect(drive.rootId).toBe('-11')
    const top = await drive.list(drive.rootId, null)
    expect(top).toEqual({
      next: '2',
      items: [
        { id: '50', name: 'Movies', folder: true, sizeBytes: 0, revision: 'today' },
        { id, name: movie.name, folder: false, sizeBytes: 75, revision: 'v1' },
      ],
    })
    expect(await drive.list('-11', top.next)).toEqual({
      items: [{ id: '-13', name: 'Video', folder: true, sizeBytes: 0 }],
      next: null,
    })
    expect(await drive.createFolder('50', 'New')).toBe('55')
    await drive.rename(top.items[1], 'New & Better.mkv')
    await drive.rename(top.items[0], 'Films')
    expect(calls.map((c) => c.url.pathname)).toEqual(
      ['listFiles', 'listFiles', 'createFolder', 'renameFile', 'renameFolder'].map(
        (path) => `/api/open/file/${path}.action`,
      ),
    )
    expect(
      calls.every((c) => c.url.origin === root && c.headers.get('Cookie') === cookie && c.redirect === 'manual'),
    ).toBe(true)
    expect(Object.fromEntries(calls[0].url.searchParams)).toMatchObject({
      pageNum: '1',
      pageSize: '60',
      folderId: '-11',
      mediaType: '0',
      orderBy: 'lastOpTime',
      descending: 'true',
    })
    expect(calls[1].url.searchParams.get('pageNum')).toBe('2')
    expect(calls.slice(2).every((c) => c.method === 'POST')).toBe(true)
    expect(calls.slice(2).map((c) => Object.fromEntries(new URLSearchParams(c.body)))).toEqual([
      { parentFolderId: '50', folderName: 'New' },
      { fileId: id, destFileName: 'New & Better.mkv' },
      { folderId: '50', destFolderName: 'Films' },
    ])
  })

  it('[spec: cloud-drives/providers] restricts cookie-bearing requests to the account origin and strips sign-in for playback', async () => {
    const { context, calls } = upstream(
      cookie,
      { ...ok, fileDownloadUrl: '//cloud.189.cn/play' },
      new Response(null, { status: 302, headers: { Location: cdn.replace('https:', 'http:') } }),
      { ...ok, downloadUrl: cdn },
      { ...ok, downloadUrl: `${root}/direct` },
      new Response('x', { status: 206 }),
    )
    const drive = tianyiDrive(context)
    const playback = { url: cdn, getOnly: true, headers: { Referer: `${root}/` } }
    expect(await drive.download(movie)).toEqual(playback)
    expect(await drive.download(movie)).toEqual(playback)
    expect((await drive.download(movie)).url).toBe(`${root}/direct`)
    expect(calls[0].url.pathname).toBe('/api/portal/getFileInfo.action')
    expect(calls[0].url.searchParams.get('fileId')).toBe('42')
    expect(calls[1].url.href).toBe(`${root}/play`)
    expect(calls[1].headers.get('Range')).toBe('bytes=0-0')
    expect(calls[1].redirect).toBe('manual')
    expect(calls.every((c) => c.url.origin === root && c.headers.get('Cookie') === cookie)).toBe(true)
  })

  it('[spec: cloud-drives/providers] rejects unsafe redirects, login pages and revoked or failed downloads', async () => {
    const ticket = { ...ok, downloadUrl: `${root}/play` }
    const { context, calls } = upstream(
      cookie,
      { ...ok, downloadUrl: 'https://cloud.189.cn.evil.test/' },
      ticket,
      new Response(null, { status: 302, headers: { Location: 'https://evil.test' } }),
      ticket,
      new Response(null, { status: 403 }),
      ticket,
      new Response('challenge', { headers: { 'Content-Type': 'text/html' } }),
      ticket,
      new Error(cookie),
    )
    const drive = tianyiDrive(context)
    for (const reason of ['invalid', 'invalid', 'authorization', 'rejected', 'unavailable'] as const) {
      await expect(drive.download(movie)).rejects.toEqual(new DriveError(reason))
    }
    expect(calls.every((c) => c.url.origin === root)).toBe(true)
  })

  it('[spec: cloud-drives/providers] opens code-protected shares, transfers the chosen long ID and checks final counts', async () => {
    vi.useFakeTimers()
    const { context, calls } = upstream(
      cookie,
      share,
      { ...ok, expireTime: 0, fileListAO },
      { ...ok, taskId: 'task' },
      { ...ok, taskStatus: 1 },
      { ...ok, taskStatus: 4, failedCount: 0, successedCount: 1, subTaskCount: 1 },
    )
    const opened = await tianyiDrive(context).openShare(link)
    expect(opened.rootId).toBe('50')
    const page = await opened.list(opened.rootId, null)
    expect(page.items[1].id).toBe(id)
    const saving = opened.save('50', [page.items[1]], 'dst')
    await vi.runAllTimersAsync()
    await saving
    expect(calls.map((c) => c.url.pathname)).toEqual([
      '/api/open/share/getShareInfoByCodeV2.action',
      '/api/open/share/listShareDir.action',
      '/api/open/batch/createBatchTask.action',
      '/api/open/batch/checkBatchTask.action',
      '/api/open/batch/checkBatchTask.action',
    ])
    expect(calls[0].url.searchParams.get('shareCode')).toBe('share（访问码：1234）')
    expect(calls[0].headers.get('Sign-Type')).toBe('1')
    expect(Object.fromEntries(calls[1].url.searchParams)).toMatchObject({
      shareId: '1001',
      fileId: '50',
      shareMode: '1',
      isFolder: 'true',
      accessCode: '1234',
    })
    expect(Object.fromEntries(new URLSearchParams(calls[2].body))).toEqual({
      type: 'SHARE_SAVE',
      shareId: '1001',
      targetFolderId: 'dst',
      taskInfos: JSON.stringify([{ fileId: id, fileName: movie.name, isFolder: 0, srcParentId: '50' }]),
    })
    expect(Object.fromEntries(new URLSearchParams(calls[3].body))).toEqual({ type: 'SHARE_SAVE', taskId: 'task' })
  })

  it('[spec: cloud-drives/providers] rejects invalid listings, stale credentials, expired shares, conflicts and partial saves', async () => {
    const started = { ...ok, taskId: 10 }
    const { context } = upstream(
      cookie,
      { errorCode: 'InvalidSessionKey', res_message: cookie },
      { ...ok, fileListAO: { count: 1 } },
      { success: false, fileListAO },
      { ...ok, id: '5', name: 'New (1)' },
      { res_code: 500 },
      share,
      { ...share, expireTime: 1 },
      { ...share, needAccessCode: 0 },
      started,
      { ...ok, taskStatus: 2 },
      started,
      { ...ok, taskStatus: 4, failedCount: 1 },
      started,
      { ...ok, taskStatus: 4, successedCount: 0 },
    )
    const drive = tianyiDrive(context)
    await expect(drive.list('-11', null)).rejects.toEqual(new DriveError('authorization'))
    await expect(drive.list('-11', null)).rejects.toMatchObject({ reason: 'invalid' })
    await expect(drive.list('-11', null)).rejects.toMatchObject({ reason: 'rejected' })
    await expect(drive.createFolder('-11', 'New')).rejects.toMatchObject({ reason: 'conflict' })
    await expect(drive.openShare(link)).rejects.toMatchObject({ reason: 'share' })
    await expect(drive.openShare({ ...link, passcode: 'wrong' })).rejects.toMatchObject({ reason: 'share' })
    await expect(drive.openShare(link)).rejects.toMatchObject({ reason: 'share' })
    const opened = await drive.openShare({ code: 'share' })
    await expect(opened.save('50', [movie], 'dst')).rejects.toMatchObject({ reason: 'conflict' })
    await expect(opened.save('50', [movie], 'dst')).rejects.toMatchObject({ reason: 'rejected' })
    await expect(opened.save('50', [movie], 'dst')).rejects.toMatchObject({ reason: 'rejected' })
  })

  it('[spec: cloud-drives/instant] commits a reuse hit using file and slice digests without overwriting or issuing part URLs', async () => {
    vi.spyOn(crypto, 'randomUUID').mockReturnValue(uuid)
    const { context, calls } = upstream(cookie, user, rsa, hit, committed)
    const result = await tianyiUpload(context).start(single)
    expect(result).toEqual({ state: null, instant: true, resultEtag: single.hashes.md5 })
    expect(calls).toHaveLength(4)
    expect(calls[0].url.pathname).toBe('/v2/getUserBriefInfo.action')
    expect(calls[1].url.pathname).toBe('/api/security/generateRsaKey.action')
    expect(calls.slice(0, 2).every((c) => c.url.origin === root && c.headers.get('Cookie') === cookie)).toBe(true)
    expect(Object.fromEntries(new URLSearchParams(inspect(calls[2], 'initMultiUpload')))).toEqual({
      fileMd5: single.hashes.md5,
      sliceMd5: single.hashes.md5,
      parentFolderId: '12',
      fileName: single.name,
      fileSize: '75',
      sliceSize: '10485760',
    })
    expect(Object.fromEntries(new URLSearchParams(inspect(calls[3], 'commitMultiUploadFile')))).toEqual({
      fileMd5: single.hashes.md5,
      sliceMd5: single.hashes.md5,
      uploadFileId: 'job',
      lazyCheck: '1',
      opertype: '1',
    })
  })

  it('[spec: cloud-drives/instant] rejects invalid local digests before contacting the drive', async () => {
    const { context, calls } = upstream(cookie)
    const writer = tianyiUpload(context)
    for (const change of [{ partSizeBytes: MiB }, { partMd5: ['11'.repeat(16)] }, { partMd5: [] }, { md5: 'bad' }]) {
      await expect(writer.start({ ...single, hashes: { ...single.hashes, ...change } })).rejects.toMatchObject({
        reason: 'invalid',
      })
    }
    expect(calls).toHaveLength(0)
  })

  it('[spec: cloud-drives/instant] refuses expired sessions, denied checks, missing confirmation, invalid keys and failed commits', async () => {
    const { context, calls } = upstream(
      cookie,
      user,
      rsa,
      { code: 'InvalidSessionKey' },
      { code: 'InfoSecurityErrorCode', msg: cookie },
      { code: 'SUCCESS', data: { uploadFileId: 'id' } },
      hit,
      { code: 'UploadFileAccessViolation' },
    )
    const writer = tianyiUpload(context)
    await expect(writer.start(single)).rejects.toEqual(new DriveError('authorization'))
    await expect(writer.start(single)).rejects.toEqual(new DriveError('rejected'))
    await expect(writer.start(single)).rejects.toMatchObject({ reason: 'invalid' })
    await expect(writer.start(single)).rejects.toMatchObject({ reason: 'rejected' })
    expect(calls).toHaveLength(7)
    const invalid = upstream(cookie, user, { ...rsa, pubKey: 'YmFk' })
    await expect(tianyiUpload(invalid.context).start(single)).rejects.toEqual(new DriveError('invalid'))
    expect(invalid.calls).toHaveLength(2)
  })

  it('[spec: cloud-drives/uploads] uses composite slice MD5 on a miss and converts selected part hashes to base64 for scoped PUTs', async () => {
    vi.spyOn(crypto, 'randomUUID').mockReturnValue(uuid)
    const second = { ...part, requestURL: part.requestURL.replace('part=1', 'part=2') }
    const { context, calls } = upstream(
      cookie,
      user,
      rsa,
      miss,
      {
        code: 'SUCCESS',
        uploadUrls: { partNumber_1: part, partNumber_2: second },
      },
      committed,
    )
    const writer = tianyiUpload(context)
    const start = await writer.start(multiple)
    expect(start.instant).toBeUndefined()
    expect(start.partSizeBytes).toBe(10 * MiB)
    const state = JSON.parse(JSON.stringify(start.state))
    const sliceMd5 = createHash('md5')
      .update(`${'CD'.repeat(16)}\n${'EF'.repeat(16)}`)
      .digest('hex')
    expect(new URLSearchParams(inspect(calls[2], 'initMultiUpload')).get('sliceMd5')).toBe(sliceMd5)
    await expect(writer.grants?.(state, [3])).rejects.toMatchObject({ reason: 'invalid' })
    await expect(writer.complete(state, [parts[0]])).rejects.toMatchObject({ reason: 'pending' })
    const grants = await writer.grants?.(state, [2, 1])
    expect(grants).toEqual(
      [second, part].map((value, i) => ({
        partNumber: 2 - i,
        method: 'PUT',
        url: value.requestURL,
        expiresAt: expect.any(Number),
        headers: {
          'Content-Type': 'application/octet-stream',
          'Content-MD5': 'Ab+C==',
          Authorization: 'AWS scoped:sig=',
        },
      })),
    )
    const proof = multiple.hashes.partMd5.map((hex) => Buffer.from(hex, 'hex').toString('base64'))
    expect(inspect(calls[3], 'getMultiUploadUrls')).toBe(`partInfo=2-${proof[1]},1-${proof[0]}&uploadFileId=job`)
    expect(JSON.stringify([grants, state])).not.toContain(cookie)
    expect(JSON.stringify([grants, state])).not.toContain(user.sessionKey)
    expect(await writer.complete(state, parts)).toBe(single.hashes.md5)
    expect(Object.fromEntries(new URLSearchParams(inspect(calls[4], 'commitMultiUploadFile')))).toEqual({
      fileMd5: multiple.hashes.md5,
      sliceMd5,
      uploadFileId: 'job',
      lazyCheck: '1',
      opertype: '1',
    })
  })

  it('[spec: cloud-drives/uploads] rejects missing proofs, substituted hosts and sign-in or malformed headers', async () => {
    const invalid = [
      {},
      { partNumber_1: { ...part, requestURL: 'https://evil.test/put' } },
      { partNumber_1: { ...part, requestURL: `${part.requestURL}&key=${user.sessionKey}` } },
      { partNumber_1: { ...part, requestHeader: `X-Amz-Security-Token=${user.sessionKey}` } },
      ...[`Cookie=${cookie}`, 'Authorization=Bearer%20secret', 'Content-Type=bad%0aheader', 'Invalid%'].map(
        (requestHeader) => ({ partNumber_1: { ...part, requestHeader } }),
      ),
    ]
    const { context, calls } = upstream(
      cookie,
      user,
      rsa,
      miss,
      ...invalid.map((uploadUrls) => ({ code: 'SUCCESS', uploadUrls })),
    )
    const writer = tianyiUpload(context)
    const { state } = await writer.start(single)
    for (let i = 0; i < invalid.length; i++)
      await expect(writer.grants?.(state, [1])).rejects.toEqual(new DriveError('invalid'))
    expect(calls.every((c) => [root, uploadHost].includes(c.url.origin))).toBe(true)
  })

  it('[spec: cloud-drives/providers] reads an unprotected single-file share with only a modification timestamp', async () => {
    const { context, calls } = upstream(
      cookie,
      { ...share, fileId: id, isFolder: false, needAccessCode: 0 },
      { ...ok, expireTime: 0, fileListAO: { count: 1, fileList: [{ ...film, md5: undefined }] } },
    )
    const opened = await tianyiDrive(context).openShare({ code: link.code })
    expect((await opened.list(opened.rootId, null)).items[0]).toMatchObject({ id, revision: 'yesterday' })
    expect(calls[1].url.searchParams.get('isFolder')).toBe('false')
    expect(calls[1].url.searchParams.get('accessCode')).toBe('')
  })
})
