import { Buffer } from 'node:buffer'
import { createDecipheriv, createHash, createHmac, generateKeyPairSync } from 'node:crypto'
import { input, MiB, movie, parts, upstream } from '@server/test-support/guangya-mobile-pan123-tianyi-fixtures'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DriveError, SaveUnconfirmedError } from './client'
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
  expect(call.headers.get('Accept')).toBe('application/json;charset=UTF-8')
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
  it('[spec: cloud-drives/providers] reads capacity and nickname from the portal user info', async () => {
    const { context, calls } = upstream(
      cookie,
      {
        ...ok,
        loginName: '185****4536@189.cn',
        available: 9062491107,
        capacity: 32212254720,
        userExtResp: { nickName: '185****4536' },
      },
      { ...ok, capacity: 0 },
    )
    const drive = tianyiDrive(context)
    expect(await drive.quota?.()).toEqual({
      totalBytes: 32212254720,
      usedBytes: 23149763613,
      account: { name: '185****4536' },
    })
    expect(await drive.quota?.()).toBeNull()
    expect(calls.map((call) => call.url.origin + call.url.pathname)).toEqual([
      'https://cloud.189.cn/api/open/user/getUserInfoForPortal.action',
      'https://cloud.189.cn/api/open/user/getUserInfoForPortal.action',
    ])
  })

  it('[spec: cloud-drives/providers] pages through special folders and exact long IDs, creates and renames folders and files', async () => {
    const data = { ...ok, fileListAO: { ...fileListAO, count: 61 } }
    const { context, calls } = upstream(
      ` \t${cookie}  `,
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
        {
          id,
          name: movie.name,
          folder: false,
          sizeBytes: 75,
          revision: 'v1',
          digest: { algorithm: 'md5', value: 'v1' },
        },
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
    for (const call of calls) {
      expect(call.url.searchParams.get('noCache')).toBeTruthy()
      expect(call.headers.get('Referer')).toBe(`${root}/`)
      expect(call.headers.has('Sign-Type')).toBe(false)
      expect(call.headers.get('Content-Type')).toBe(
        call.method === 'POST' ? 'application/x-www-form-urlencoded;charset=UTF-8' : null,
      )
    }
    expect(Object.fromEntries(calls[0].url.searchParams)).toMatchObject({
      pageNum: '1',
      pageSize: '60',
      folderId: '-11',
      mediaType: '0',
      iconOption: '5',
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

  it.each([
    'bad cookie=value',
    'sid=value\ninjected',
  ])('[spec: cloud-drives/providers] refuses malformed cookies (%#)', (credential) => {
    expect(() => tianyiDrive(upstream(credential).context)).toThrow(new DriveError('authorization'))
  })

  it('[spec: cloud-drives/providers] distinguishes expired sessions from application errors with an otherwise valid listing', async () => {
    const { context } = upstream(
      cookie,
      { res_code: 401 },
      { ...ok, errorCode: 'NotInvalidSessionKey', fileListAO },
      { ...ok, errorCode: 'InvalidSessionKeyAgain', fileListAO },
      { res_code: 500, fileListAO },
      { success: true, fileListAO },
    )
    const drive = tianyiDrive(context)
    await expect(drive.list('-11', null)).rejects.toEqual(new DriveError('authorization'))
    for (let i = 0; i < 3; i++) await expect(drive.list('-11', null)).rejects.toEqual(new DriveError('rejected'))
    await expect(drive.list('-11', null)).rejects.toEqual(new DriveError('invalid'))
  })

  it.each([
    'SessionKeyExpired',
    'UserNotLogin',
    'InvalidAccessToken',
  ])('[spec: cloud-drives/providers] requires a new sign-in for %s', async (errorCode) => {
    const { context } = upstream(cookie, { errorCode })
    await expect(tianyiDrive(context).list('-11', null)).rejects.toEqual(new DriveError('authorization'))
  })

  it('[spec: cloud-drives/providers] accepts a folder page whose count omits newly created subfolders', async () => {
    const { context } = upstream(cookie, { ...ok, fileListAO: { count: 0, folderList: [folder], fileList: [] } })
    const page = await tianyiDrive(context).list('-11', null)
    expect(page).toEqual({
      next: null,
      items: [{ id: '50', name: 'Movies', folder: true, sizeBytes: 0, revision: 'today' }],
    })
  })

  it('[spec: cloud-drives/providers] probes after a full page and terminates a partial page exactly at the total', async () => {
    const full = Array.from({ length: 60 }, (_, i) => ({ ...film, id: i + 1 }))
    const { context } = upstream(
      cookie,
      { ...ok, fileListAO: { count: 60, fileList: full } },
      { ...ok, fileListAO: { count: 61, fileList: [film] } },
      { ...ok, fileListAO: { ...fileListAO, count: 1 } },
    )
    const drive = tianyiDrive(context)
    const first = await drive.list('-11', null)
    expect(first.next).toBe('2')
    expect((await drive.list('-11', first.next)).next).toBeNull()
    await expect(drive.list('-11', null)).rejects.toEqual(new DriveError('invalid'))
  })

  it('[spec: cloud-drives/providers] restricts cookie-bearing requests to the account origin and strips sign-in for playback', async () => {
    const { context, calls } = upstream(
      cookie,
      { ...ok, fileDownloadUrl: '//cloud.189.cn/play' },
      new Response(null, { status: 302, headers: { Location: cdn.replace('https:', 'http:') } }),
      { ...ok, downloadUrl: `${cdn}&source=http://origin` },
      { ...ok, downloadUrl: `${root}/direct` },
      new Response(new Uint8Array([1]), { status: 206 }),
      { ...ok, downloadUrl: `${root}/movie` },
      new Response('x', { status: 206, headers: { 'Content-Type': 'video/mp4' } }),
    )
    const drive = tianyiDrive(context)
    const playback = { url: cdn, getOnly: true, headers: { Referer: `${root}/` } }
    expect(await drive.download(movie)).toEqual(playback)
    expect(await drive.download(movie)).toEqual({ ...playback, url: `${cdn}&source=http://origin` })
    expect((await drive.download(movie)).url).toBe(`${root}/direct`)
    expect((await drive.download(movie)).url).toBe(`${root}/movie`)
    expect(calls[0].url.pathname).toBe('/api/portal/getFileInfo.action')
    expect(calls[0].url.searchParams.get('fileId')).toBe('42')
    expect(calls[1].url.href).toBe(`${root}/play`)
    expect(calls[1].headers.get('Range')).toBe('bytes=0-0')
    expect(calls[1].headers.get('Referer')).toBe(`${root}/`)
    expect(calls[1].redirect).toBe('manual')
    expect(calls.every((c) => c.url.origin === root && c.headers.get('Cookie') === cookie)).toBe(true)
  })

  it('[spec: cloud-drives/providers] follows account subdomain redirects without cookies before playback', async () => {
    const hop = 'https://download.cloud.189.cn/file/downloadFile.action?ticket=1'
    const { context, calls } = upstream(
      cookie,
      { ...ok, fileDownloadUrl: `${root}/ticket` },
      new Response(null, { status: 302, headers: { Location: hop.replace('https:', 'http:') } }),
      new Response(null, { status: 302, headers: { Location: cdn } }),
    )
    expect(await tianyiDrive(context).download(movie)).toEqual({
      url: cdn,
      headers: { Referer: `${root}/` },
      getOnly: true,
    })
    expect(calls).toHaveLength(3)
    expect(calls[1].url.href).toBe(`${root}/ticket`)
    expect(calls[2].url.href).toBe(hop)
    expect(calls[1].headers.get('Cookie')).toBe(cookie)
    expect(calls[2].headers.has('Cookie')).toBe(false)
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
      new Response(null, { status: 401 }),
      ticket,
      new Response('challenge', { headers: { 'Content-Type': 'text/html' } }),
      ticket,
      new Error(cookie),
    )
    const drive = tianyiDrive(context)
    for (const reason of ['invalid', 'invalid', 'authorization', 'authorization', 'rejected', 'unavailable'] as const) {
      await expect(drive.download(movie)).rejects.toEqual(new DriveError(reason))
    }
    expect(calls.every((c) => c.url.origin === root)).toBe(true)
  })

  it('[spec: cloud-drives/providers] enforces the expiry boundary for both the share and its pages', async () => {
    vi.useFakeTimers().setSystemTime(1_800_000_000_000)
    const { context } = upstream(
      cookie,
      { ...share, expireTime: Date.now() },
      { ...share, expireTime: Date.now() + 1 },
      { ...ok, expireTime: Date.now(), fileListAO },
    )
    const drive = tianyiDrive(context)
    await expect(drive.openShare(link)).rejects.toEqual(new DriveError('share'))
    const opened = await drive.openShare(link)
    await expect(opened.list(opened.rootId, null)).rejects.toEqual(new DriveError('share'))
  })

  it('[spec: cloud-drives/providers] reads a share that expires in days as Tianyi counts them', async () => {
    const { context } = upstream(
      cookie,
      { ...share, expireType: 1, expireTime: 6 },
      { ...ok, expireType: 1, expireTime: 6, fileListAO },
      { ...share, expireType: 1, expireTime: 0 },
    )
    const drive = tianyiDrive(context)
    const opened = await drive.openShare(link)
    await expect(opened.list(opened.rootId, null)).resolves.toMatchObject({ items: expect.any(Array) })
    await expect(drive.openShare(link)).rejects.toEqual(new DriveError('share'))
  })

  it('[spec: cloud-drives/providers] waits for a running copy and refuses a failed status or inconsistent subtask count', async () => {
    vi.useFakeTimers()
    const started = { ...ok, taskId: 10 }
    const { context, calls } = upstream(
      cookie,
      share,
      started,
      { ...ok, taskStatus: 3 },
      { ...ok, taskStatus: 4 },
      started,
      { ...ok, taskStatus: 5 },
      started,
      { ...ok, taskStatus: 4, successedCount: 1, subTaskCount: 2 },
    )
    const opened = await tianyiDrive(context).openShare(link)
    const saving = opened.save('50', [movie], 'dst')
    await vi.runAllTimersAsync()
    await saving
    await expect(opened.save('50', [movie], 'dst')).rejects.toEqual(new DriveError('rejected'))
    await expect(opened.save('50', [movie], 'dst')).rejects.toEqual(new DriveError('rejected'))
    expect(calls).toHaveLength(8)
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

  it('[spec: cloud-drives/instant] commits a reuse hit at once, without the lazy check the drive refuses for reused data', async () => {
    vi.spyOn(crypto, 'randomUUID').mockReturnValue(uuid)
    const { context, calls } = upstream(cookie, user, rsa, hit, { ...committed, data: { fileId: id } })
    const result = await tianyiUpload(context).start(single)
    expect(result).toEqual({ state: null, instant: true, resultEtag: single.hashes.md5, fileId: id })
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
      opertype: '3',
    })
  })

  it('[spec: cloud-drives/instant] falls back to a normal upload when the drive refuses to reuse the data', async () => {
    vi.spyOn(crypto, 'randomUUID').mockReturnValue(uuid)
    const { context, calls } = upstream(
      cookie,
      user,
      rsa,
      hit,
      { code: 'IncompleteUpload' },
      { code: 'SUCCESS', data: { uploadFileId: 'plain', fileDataExists: 0 } },
    )
    const result = await tianyiUpload(context).start(single)
    expect(result.instant).toBeUndefined()
    expect(result.state).toMatchObject({ uploadFileId: 'plain' })
    expect(calls).toHaveLength(5)
    expect(new URL(calls[3].url).pathname).toContain('commitMultiUploadFile')
    expect(Object.fromEntries(new URLSearchParams(inspect(calls[4], 'initMultiUpload')))).toEqual({
      parentFolderId: '12',
      fileName: single.name,
      fileSize: '75',
      sliceSize: '10485760',
      lazyCheck: '1',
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
    for (const parentId of ['x-11', '-110', '-17']) {
      await expect(writer.start({ ...single, parentId })).rejects.toEqual(new DriveError('invalid'))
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
      { code: 'UploadFileAccessViolation' },
    )
    const writer = tianyiUpload(context)
    await expect(writer.start(single)).rejects.toEqual(new DriveError('authorization'))
    await expect(writer.start(single)).rejects.toEqual(new DriveError('rejected'))
    await expect(writer.start(single)).rejects.toMatchObject({ reason: 'invalid' })
    await expect(writer.start(single)).rejects.toMatchObject({ reason: 'rejected' })
    expect(calls).toHaveLength(8)
    const invalid = upstream(cookie, user, { ...rsa, pubKey: 'YmFk' })
    await expect(tianyiUpload(invalid.context).start(single)).rejects.toEqual(new DriveError('invalid'))
    expect(invalid.calls).toHaveLength(2)
  })

  it('[spec: cloud-drives/uploads] distinguishes missing credentials from a refused upload request', async () => {
    const missing = upstream(cookie, ok)
    await expect(tianyiUpload(missing.context).start(single)).rejects.toEqual(new DriveError('authorization'))
    expect(missing.calls).toHaveLength(1)
    const denied = upstream(cookie, user, rsa, new Response(null, { status: 400 }))
    await expect(tianyiUpload(denied.context).start(single)).rejects.toEqual(new DriveError('rejected'))
    expect(denied.calls).toHaveLength(3)
  })

  it('[spec: cloud-drives/uploads] refuses malformed session headers and upload IDs before issuing any part grants', async () => {
    for (const sessionKey of ['invalid session', 'session\nname']) {
      const { context, calls } = upstream(cookie, { sessionKey }, rsa, miss)
      await expect(tianyiUpload(context).start(single)).rejects.toEqual(new DriveError('authorization'))
      expect(calls).toHaveLength(1)
    }
    for (const uploadFileId of ['!job', 'job!']) {
      const { context, calls } = upstream(cookie, user, rsa, {
        code: 'SUCCESS',
        data: { uploadFileId, fileDataExists: '0' },
      })
      await expect(tianyiUpload(context).start(single)).rejects.toEqual(new DriveError('invalid'))
      expect(calls).toHaveLength(3)
    }
  })

  it('[spec: cloud-drives/uploads] uses composite slice MD5 on a miss and converts selected part hashes to base64 for scoped PUTs', async () => {
    vi.useFakeTimers().setSystemTime(1_800_000_000_000)
    vi.spyOn(crypto, 'randomUUID').mockReturnValue(uuid)
    const requestHeader = `${part.requestHeader}&X-Amz-Security-Token=limited%3D%3D`
    const first = { ...part, requestHeader }
    const second = { ...first, requestURL: part.requestURL.replace('part=1', 'part=2') }
    const { context, calls } = upstream(
      cookie,
      user,
      rsa,
      miss,
      {
        code: 'SUCCESS',
        uploadUrls: { partNumber_1: first, partNumber_2: second },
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
      [second, first].map((value, i) => ({
        partNumber: 2 - i,
        method: 'PUT',
        url: value.requestURL,
        expiresAt: 1_800_000_600_000,
        headers: {
          'Content-Type': 'application/octet-stream',
          'Content-MD5': 'Ab+C==',
          Authorization: 'AWS scoped:sig=',
          'X-Amz-Security-Token': 'limited==',
        },
      })),
    )
    const proof = multiple.hashes.partMd5.map((hex) => Buffer.from(hex, 'hex').toString('base64'))
    expect(inspect(calls[3], 'getMultiUploadUrls')).toBe(`partInfo=2-${proof[1]},1-${proof[0]}&uploadFileId=job`)
    expect(JSON.stringify([grants, state])).not.toContain(cookie)
    expect(JSON.stringify([grants, state])).not.toContain(user.sessionKey)
    expect(await writer.complete(state, parts)).toEqual({ resultEtag: single.hashes.md5 })
    expect(Object.fromEntries(new URLSearchParams(inspect(calls[4], 'commitMultiUploadFile')))).toEqual({
      fileMd5: multiple.hashes.md5,
      sliceMd5,
      uploadFileId: 'job',
      lazyCheck: '1',
      opertype: '1',
    })
  })

  it('[spec: cloud-drives/uploads] requests exactly twenty proofs per batch and never sends an empty trailing batch', async () => {
    vi.spyOn(crypto, 'randomUUID').mockReturnValue(uuid)
    const numbers = Array.from({ length: 40 }, (_, i) => i + 1)
    const partMd5 = numbers.map((n) => n.toString(16).padStart(32, '0'))
    const batches = [numbers.slice(0, 20), numbers.slice(20)]
    const receipts = batches.map((batch) => ({
      code: 'SUCCESS',
      uploadUrls: Object.fromEntries(
        batch.map((n) => [`partNumber_${n}`, { ...part, requestURL: `https://files.ctyunapi.cn/movie?part=${n}` }]),
      ),
    }))
    const { context, calls } = upstream(
      cookie,
      user,
      rsa,
      { ...miss, data: { ...miss.data, fileDataExists: '0' } },
      ...receipts,
    )
    const writer = tianyiUpload(context)
    const { state } = await writer.start({
      ...single,
      totalBytes: 400 * MiB,
      hashes: { ...single.hashes, partMd5 },
    })
    const grants = await writer.grants?.(state, numbers)
    expect(grants?.map(({ url }) => Number(new URL(url).searchParams.get('part')))).toEqual(numbers)
    expect(calls).toHaveLength(5)
    for (const [index, batch] of batches.entries()) {
      const proofs = batch.map((n) => `${n}-${Buffer.from(partMd5[n - 1], 'hex').toString('base64')}`)
      expect(inspect(calls[index + 3], 'getMultiUploadUrls')).toBe(`partInfo=${proofs.join(',')}&uploadFileId=job`)
    }
  })

  it('[spec: cloud-drives/uploads] rejects missing proofs, substituted hosts and sign-in or malformed headers', async () => {
    const invalid = [
      {},
      { partNumber_1: { ...part, requestURL: 'https://evil.test/put' } },
      { partNumber_1: { ...part, requestURL: `${part.requestURL}&cloudSession=account-secret` } },
      { partNumber_1: { ...part, requestHeader: 'X-Ctyun-Security-Token=otherSession%3Dprivate-ticket' } },
      { partNumber_1: { ...part, requestURL: `${part.requestURL}&key=${user.sessionKey}` } },
      { partNumber_1: { ...part, requestHeader: `X-Amz-Security-Token=${user.sessionKey}` } },
      ...[
        `Cookie=${cookie}`,
        'Authorization=Bearer%20secret',
        'Authorization=Bearer%20AWS%20scoped',
        'X-Content-Type=type',
        'Content-Type-X=type',
        'Content-Type=bad%0aheader',
        'Date=',
        '=empty',
        'Date',
        'Invalid%',
      ].map((requestHeader) => ({ partNumber_1: { ...part, requestHeader } })),
    ]
    const { context, calls } = upstream(
      `${cookie}; otherSession=private-ticket`,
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

  it('[spec: cloud-drives/uploads] accepts signed part PUT URLs on Tianyi OSS hosts', async () => {
    const requestURL = 'https://media-qhxn-fj-person.qh6oss.ctyunxs.cn/object?part=1'
    const { context } = upstream(cookie, user, rsa, miss, {
      code: 'SUCCESS',
      uploadUrls: { partNumber_1: { ...part, requestURL } },
    })
    const writer = tianyiUpload(context)
    const { state } = await writer.start(single)
    expect((await writer.grants?.(state, [1]))?.map((grant) => grant.url)).toEqual([requestURL])
  })

  it('[spec: cloud-drives/uploads] treats an embedded auth scheme as part of a cookie when checking for credential echoes', async () => {
    const credential = 'session=Bearer control-ticket'
    const requestURL = `${part.requestURL}&${new URLSearchParams({ redirect: credential })}`
    const { context } = upstream(credential, user, rsa, miss, {
      code: 'SUCCESS',
      uploadUrls: { partNumber_1: { ...part, requestURL } },
    })
    const writer = tianyiUpload(context)
    const { state } = await writer.start(single)
    await expect(writer.grants?.(state, [1])).rejects.toEqual(new DriveError('invalid'))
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

  it('[spec: cloud-drives/unanswered-save-not-repeated] treats a failed Tianyi task poll as an unconfirmed save but a failed task as a refusal', async () => {
    const pollError = upstream(cookie, share, { ...ok, taskId: 10 }, { res_code: 401 })
    const opened = await tianyiDrive(pollError.context).openShare(link)
    const failedPoll = await opened.save('50', [movie], 'dst').catch((error: unknown) => error)
    expect(failedPoll).toBeInstanceOf(SaveUnconfirmedError)
    expect(failedPoll).toMatchObject({ reason: 'authorization' })

    const taskFailed = upstream(cookie, share, { ...ok, taskId: 10 }, { ...ok, taskStatus: 5 })
    const openedFailed = await tianyiDrive(taskFailed.context).openShare(link)
    const failedTask = await openedFailed.save('50', [movie], 'dst').catch((error: unknown) => error)
    expect(failedTask).toBeInstanceOf(DriveError)
    expect(failedTask).not.toBeInstanceOf(SaveUnconfirmedError)
    expect(failedTask).toMatchObject({ reason: 'rejected' })
  })
})
