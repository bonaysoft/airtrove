import { Buffer } from 'node:buffer'
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto'
import { input, MiB, movie, parts, upstream } from '@server/test-support/guangya-mobile-pan123-tianyi-fixtures'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DriveError, SaveUnconfirmedError } from './client'
import { mobileWebDrive as mobileDrive, mobileWebUpload as mobileUpload } from './mobile-web'

const token = Buffer.from('pc:test-account:auth-ticket').toString('base64')
const personal = 'https://personal-kd-njs.yun.139.com/hcy/file/'
const share = 'https://share-kd-njs.yun.139.com/yun-share/richlifeApp/devapp/'
const ok = (data: unknown) => ({ success: true, code: '0000', data })
const account = { account: 'test-account', accountType: 1 }
const file = { fileId: '42', name: movie.name, size: movie.sizeBytes, type: 'file', updatedAt: 'v1' }
const url = 'https://files.yun.139.com/download?sig=limited'
const cdn = 'https://eos-wuxi-1.cmecloud.cn/film'
const mobileShare = { code: 'protected', passcode: '1234' }
const readable = { illegalResult: 1, illegalType: 1 }
const movieItem = { ...readable, path: '/Movies/42', coID: '42', coSize: 75, coName: movie.name }
const folderItem = { ...readable, path: '/Movies', caID: '12', caName: 'Movies' }
const key = Buffer.from('PVGDwmcvfs1uV3d1')
const large = { ...input, totalBytes: 100 * MiB + 101 }
const upload = { fileId: '42', fileName: movie.name, uploadId: 'upload', exist: false, rapidUpload: false }
const created = ok(upload)
const first = { partNumber: 1, uploadUrl: `${cdn}?part=1` }
const second = { partNumber: 2, uploadUrl: `${cdn}?part=2` }

function encrypt(data: unknown, code = '0') {
  const iv = randomBytes(16)
  const cipher = createCipheriv('aes-128-cbc', key, iv)
  const value = JSON.stringify({ success: code === '0', code, resultCode: code, data })
  return Buffer.concat([iv, cipher.update(value), cipher.final()]).toString('base64')
}

function message(body: string) {
  const bytes = Buffer.from(JSON.parse(body), 'base64')
  const decipher = createDecipheriv('aes-128-cbc', key, bytes.subarray(0, 16))
  return JSON.parse(decipher.update(bytes.subarray(16), undefined, 'utf8') + decipher.final('utf8'))
}

afterEach(() => vi.useRealTimers())

describe('China Mobile', () => {
  it('[spec: cloud-drives/providers] reads quota in MiB and the account nickname from the mobile user services', async () => {
    const { context, calls } = upstream(
      token,
      ok({ diskSize: 46080, freeDiskSize: 45000 }),
      ok({ qryUserExternInfoRsp: { nickName: '138****1234' } }),
      ok({ diskSize: 0, freeDiskSize: 0 }),
    )
    const drive = mobileDrive(context)
    expect(await drive.quota?.()).toEqual({
      totalBytes: 46080 * MiB,
      usedBytes: 1080 * MiB,
      account: { name: '138****1234' },
    })
    expect(await drive.quota?.()).toBeNull()
    expect(calls[0].url.href).toBe('https://user-njs.yun.139.com/user/disk/quota/detail')
    expect(calls[1].url.href).toBe('https://yun.139.com/orchestration/personalCloud/user/v1.0/qryUserExternInfo')
    expect(JSON.parse(calls[1].body)).toEqual({ qryUserExternInfoReq: { commonAccountInfo: account } })
  })

  it('[spec: cloud-drives/providers] signs personal operations and lists folders and files with opaque cursors', async () => {
    vi.useFakeTimers().setSystemTime(new Date('2026-03-01T16:05:06.789Z'))
    const { context, calls } = upstream(
      `  bAsIc   ${token}  `,
      ok({ items: [{ catalogId: '12', name: 'Movies', type: 'folder' }, file], nextPageCursor: 'page' }),
      ok({ items: [], nextPageCursor: '' }),
      ok({ fileId: 'new', fileName: '电影' }),
      ok({}),
      ok({ url, cdnSwitch: true, cdnUrl: cdn }),
      ok({ url }),
    )
    const drive = mobileDrive(context)
    expect(drive.rootId).toBe('/')
    const top = await drive.list(drive.rootId, null)
    expect(top).toEqual({
      items: [
        { id: '12', name: 'Movies', folder: true, sizeBytes: 0 },
        { id: '42', name: movie.name, folder: false, sizeBytes: 75, revision: 'v1' },
      ],
      next: 'page',
    })
    expect(await drive.list('/', top.next)).toEqual({ items: [], next: null })
    expect(await drive.createFolder('12', '电影')).toBe('new')
    await drive.rename(top.items[1], 'Film (2020).mkv')
    expect(await drive.download(movie)).toEqual({
      url: cdn,
      getOnly: true,
      headers: {
        Origin: 'https://yun.139.com',
        Referer: 'https://yun.139.com/',
      },
    })
    expect((await drive.download(movie)).url).toBe(url)
    expect(calls.map((c) => c.url.href)).toEqual(
      ['list', 'list', 'create', 'update', 'getDownloadUrl', 'getDownloadUrl'].map((path) => personal + path),
    )
    const md5 = (raw: string) => createHash('md5').update(raw).digest('hex')
    const device = '||9|7.14.0|chrome|120.0.0.0|||windows 10||zh-CN|||'
    expect(Object.fromEntries(calls[0].headers)).toMatchObject({
      'content-type': 'application/json',
      'mcloud-channel': '1000101',
      'mcloud-client': '10701',
      'mcloud-route': '001',
      'mcloud-version': '7.14.0',
      'x-deviceinfo': device,
      'cms-device': 'default',
      caller: 'web',
      'x-huawei-channelsrc': '10000034',
      'x-inner-ntwk': '2',
      'x-m4c-caller': 'PC',
      'x-m4c-src': '10002',
      'x-svctype': '1',
      'x-yun-api-version': 'v1',
      'x-yun-app-channel': '10000034',
      'x-yun-channel-source': '10000034',
      'x-yun-client-info': `${device}dW5kZWZpbmVk||`,
      'x-yun-module-type': '100',
    })
    for (const call of calls) {
      expect(call.redirect).toBe('manual')
      expect(call.method).toBe('POST')
      expect(call.headers.get('Authorization')).toBe(`Basic ${token}`)
      expect(call.headers.get('X-Yun-Svc-Type')).toBe('1')
      const [date, nonce, sign] = (call.headers.get('Mcloud-Sign') ?? '').split(',')
      expect(date).toMatch(/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/u)
      expect(date).toBe('2026-03-02 00:05:06')
      expect(nonce).toHaveLength(16)
      const sorted = encodeURIComponent(call.body).split('').sort().join('')
      expect(sign).toBe(md5(md5(btoa(sorted)) + md5(`${date}:${nonce}`)).toUpperCase())
    }
    expect(JSON.parse(calls[0].body)).toEqual({
      parentFileId: '/',
      pageInfo: { pageCursor: '', pageSize: 100 },
      orderBy: 'updated_at',
      orderDirection: 'DESC',
      imageThumbnailStyleList: ['Small', 'Large'],
    })
    expect(JSON.parse(calls[1].body).pageInfo.pageCursor).toBe('page')
    expect(JSON.parse(calls[2].body)).toEqual({
      parentFileId: '12',
      name: '电影',
      type: 'folder',
      description: '',
      fileRenameMode: 'force_rename',
    })
    expect(JSON.parse(calls[3].body)).toEqual({ fileId: '42', name: 'Film (2020).mkv', description: '' })
    expect(JSON.parse(calls[4].body)).toEqual({ fileId: '42' })
  })

  it('[spec: cloud-drives/providers] encrypts share pages and submits only selected paths to the signed-in drive', async () => {
    vi.useFakeTimers()
    const { context, calls } = upstream(
      token,
      `\r\n${encrypt({ expireTime: '20990101000000', nodNum: 2, caLst: [folderItem] })}\n`,
      encrypt({ expireTime: '', nodNum: 2, coLst: [movieItem] }),
      encrypt({ expireTime: '', nodNum: 2, coLst: [movieItem, { ...movieItem, path: '/Movies/43', coID: '43' }] }),
      encrypt({ createBatchOprTaskRes: { taskID: 'copy' } }),
      encrypt({ batchOprTask: { taskStatus: 1 } }),
      encrypt({ queryBatchOprTaskDetailRes: { batchOprTask: { taskStatus: 2, taskResultCode: 1 } } }),
    )
    const opened = await mobileDrive(context).openShare(mobileShare)
    const root = await opened.list(opened.rootId, null)
    expect(root).toEqual({ items: [{ id: '/Movies', name: 'Movies', folder: true, sizeBytes: 0 }], next: '2' })
    expect((await opened.list('root', root.next)).next).toBeNull()
    const nested = await opened.list(root.items[0].id, null)
    expect(nested.items[0]).toEqual({ id: '/Movies/42', name: movie.name, folder: false, sizeBytes: 75 })
    const saving = opened.save('/Movies', [nested.items[0]], 'dst')
    await vi.runAllTimersAsync()
    await saving
    expect(calls.map((c) => c.url.href)).toEqual(
      [
        ...Array(3).fill('IOutLink/getOutLinkInfoV6'),
        'IBatchOprTask/createOuterLinkBatchOprTask',
        'IBatchOprTask/queryBatchOprTaskDetail',
        'IBatchOprTask/queryBatchOprTaskDetail',
      ].map((p) => share + p),
    )
    expect(
      calls.every(
        (c) =>
          c.headers.get('hcy-cool-flag') === '1' &&
          c.headers.get('Authorization') === `Basic ${token}` &&
          !c.body.includes('test-account') &&
          c.redirect === 'manual',
      ),
    ).toBe(true)
    const device = calls[0].headers.get('X-DeviceInfo')
    expect(device).toMatch(/^\|\|3\|12\.27\.0\|\|\|[a-f0-9]{32}\|{6}$/u)
    expect(calls.every((c) => c.headers.get('X-DeviceInfo') === device)).toBe(true)
    expect(message(calls[0].body)).toMatchObject({
      getOutLinkInfoReq: {
        account: 'test-account',
        linkID: 'protected',
        passwd: '1234',
        pCaID: 'root',
        bNum: 1,
        eNum: 100,
      },
      commonAccountInfo: account,
    })
    expect(message(calls[1].body).getOutLinkInfoReq).toMatchObject({ bNum: 2, eNum: 101 })
    expect(message(calls[2].body).getOutLinkInfoReq.pCaID).toBe('/Movies')
    expect(message(calls[3].body)).toEqual({
      createOuterLinkBatchOprTaskReq: {
        msisdn: account.account,
        ownerAccount: '',
        taskType: 1,
        linkID: 'protected',
        needPassword: true,
        taskInfo: {
          linkID: 'protected',
          needPassword: true,
          contentInfoList: ['/Movies/42'],
          catalogInfoList: [],
          newCatalogID: 'dst',
          newCatalogName: '全部',
        },
      },
      commonAccountInfo: account,
    })
    expect(message(calls[4].body)).toEqual({
      queryBatchOprTaskDetailReq: {
        taskID: 'copy',
        msisdn: account.account,
        commonAccountInfo: account,
      },
    })
  })

  it.each([
    `YXBwBasic ${token}`,
    Buffer.from(' bad:account:auth').toString('base64'),
    Buffer.from('pc:account:auth\ntrailer').toString('base64'),
  ])('[spec: cloud-drives/providers] refuses a malformed Basic session before contacting the drive (%#)', (credential) => {
    expect(() => mobileDrive(upstream(credential).context)).toThrow(new DriveError('authorization'))
  })

  it.each([
    ['200001001', 'authorization'],
    ['200001004', 'rejected'],
    ['4010', 'rejected'],
    ['0401', 'rejected'],
  ] as const)('[spec: cloud-drives/providers] classifies the entire secondary error code %s on a successful envelope', async (resultCode, reason) => {
    const { context } = upstream(token, { ...ok({ items: [] }), resultCode })
    await expect(mobileDrive(context).list('/', null)).rejects.toEqual(new DriveError(reason))
  })

  it('[spec: cloud-drives/providers] enforces the exact expiry in China time and requires an intact encrypted page', async () => {
    vi.useFakeTimers().setSystemTime(new Date('2026-03-01T16:05:06Z'))
    const { context, calls } = upstream(
      token,
      'YQ==',
      ...['20260302000506', 'x20260302000507', '20260302000507x', '20260302000507'].map((expireTime) =>
        encrypt({ expireTime, nodNum: 0 }),
      ),
    )
    const opened = await mobileDrive(context).openShare({ code: 'public' })
    await expect(opened.list('root', null)).rejects.toEqual(new DriveError('invalid'))
    for (let i = 0; i < 3; i++) await expect(opened.list('root', null)).rejects.toEqual(new DriveError('share'))
    expect(await opened.list('root', null)).toEqual({ items: [], next: null })
    expect(message(calls[0].body).getOutLinkInfoReq.passwd).toBe('')
  })

  it('[spec: cloud-drives/providers] fails closed on bad accounts, rejected requests, invalid pages and untrusted downloads', async () => {
    expect(() => mobileDrive(upstream('not a session').context)).toThrow(new DriveError('authorization'))
    const { context } = upstream(
      token,
      { success: false, code: 200000401, message: token },
      { success: true, code: '123', data: { items: [] } },
      ok({ items: [{ type: 'folder', name: 'bad' }] }),
      ok({ items: [file], nextPageCursor: 'same' }),
      ok({ fileId: '45', fileName: 'different' }),
      ok({ url: 'https://yun.139.com.evil.test/' }),
    )
    const drive = mobileDrive(context)
    await expect(drive.list('/', null)).rejects.toEqual(new DriveError('authorization'))
    await expect(drive.list('/', null)).rejects.toMatchObject({ reason: 'rejected' })
    await expect(drive.list('/', null)).rejects.toMatchObject({ reason: 'invalid' })
    await expect(drive.list('/', 'same')).rejects.toMatchObject({ reason: 'invalid' })
    await expect(drive.createFolder('/', 'name')).rejects.toMatchObject({ reason: 'conflict' })
    await expect(drive.download(movie)).rejects.toMatchObject({ reason: 'invalid' })
  })

  it('[spec: cloud-drives/providers] rejects malformed ciphertext, denied and expired shares, blocked files and partial saves', async () => {
    const { context, calls } = upstream(
      token,
      'html-challenge',
      encrypt({}, 'failed'),
      encrypt({ expireTime: 'yesterday' }),
      encrypt({ expireTime: '20000101000000', nodNum: 0 }),
      encrypt({ expireTime: '', nodNum: 1, coLst: [{ ...movieItem, illegalResult: 2 }] }),
      encrypt({ expireTime: '', nodNum: 1 }),
      encrypt({ taskId: 'copy' }),
      encrypt({ batchOprTask: { taskStatus: 2, taskResultCode: 2 } }),
    )
    const opened = await mobileDrive(context).openShare({ code: 'public' })
    await expect(opened.list('root', null)).rejects.toMatchObject({ reason: 'invalid' })
    for (let i = 0; i < 5; i++) await expect(opened.list('root', null)).rejects.toMatchObject({ reason: 'share' })
    await expect(opened.save('root', [movie], 'dst')).rejects.toMatchObject({ reason: 'rejected' })
    expect(message(calls[6].body).createOuterLinkBatchOprTaskReq.needPassword).toBe(false)
    expect(message(calls[7].body).queryBatchOprTaskDetailReq.taskID).toBe('copy')
  })

  it('[spec: cloud-drives/providers] requires the completed task status even when the result code is successful', async () => {
    const { context } = upstream(
      token,
      encrypt({ taskID: 'copy' }),
      encrypt({ batchOprTask: { taskStatus: 3, taskResultCode: 1 } }),
    )
    const opened = await mobileDrive(context).openShare(mobileShare)
    await expect(opened.save('root', [movie], 'dst')).rejects.toEqual(new DriveError('rejected'))
  })

  it.each([
    'exist',
    'rapidUpload',
  ])('[spec: cloud-drives/instant] confirms SHA-256 reuse via %s before uploading any part', async (flag) => {
    const { context, calls } = upstream(token, ok({ fileId: '42', [flag]: true, fileName: input.name }))
    const start = await mobileUpload(context).start(input)
    expect(start).toEqual({ state: null, instant: true, resultEtag: input.hashes.sha256, fileId: '42' })
    expect(calls).toHaveLength(1)
    expect(calls[0].url.href).toBe(`${personal}create`)
    expect(JSON.parse(calls[0].body)).toMatchObject({
      name: input.name,
      parentFileId: '12',
      contentHash: input.hashes.sha256,
      contentHashAlgorithm: 'SHA256',
      fileRenameMode: 'auto_rename',
      parallelUpload: false,
      type: 'file',
    })
  })

  it('[spec: cloud-drives/instant] refuses missing hashes, rejected checks, ambiguous matches or renamed results', async () => {
    const { context, calls } = upstream(
      token,
      { success: false, code: '1001', data: { exist: true } },
      ok({ fileId: '42' }),
      ok({ fileId: '42', rapidUpload: true, fileName: 'Film(1).mkv' }),
    )
    const writer = mobileUpload(context)
    await expect(writer.start({ ...input, hashes: {} })).rejects.toMatchObject({ reason: 'invalid' })
    for (const sha256 of [`x${input.hashes.sha256}`, `${input.hashes.sha256}x`, 'g'.repeat(64)]) {
      await expect(writer.start({ ...input, hashes: { sha256 } })).rejects.toEqual(new DriveError('invalid'))
    }
    await expect(writer.start(input)).rejects.toMatchObject({ reason: 'rejected' })
    await expect(writer.start(input)).rejects.toMatchObject({ reason: 'invalid' })
    await expect(writer.start(input)).rejects.toMatchObject({ reason: 'conflict' })
    expect(calls).toHaveLength(3)
  })

  it('[spec: cloud-drives/uploads] uses refreshed scoped PUTs with exact offsets and completes a miss with the same hash', async () => {
    vi.useFakeTimers().setSystemTime(1_800_000_000_000)
    const { context, calls } = upstream(token, created, ok({ ...upload, partInfos: [second, first] }), ok({}))
    const writer = mobileUpload(context)
    const start = await writer.start(large)
    expect(start.instant).toBeUndefined()
    expect(start.partSizeBytes).toBe(100 * MiB)
    const descriptors = [
      { partNumber: 1, partSize: 100 * MiB, parallelHashCtx: { partOffset: 0 } },
      { partNumber: 2, partSize: 101, parallelHashCtx: { partOffset: 100 * MiB } },
    ]
    expect(JSON.parse(calls[0].body)).toMatchObject({ size: large.totalBytes, partInfos: descriptors })
    await expect(writer.grants?.(start.state, [2, 2])).rejects.toMatchObject({ reason: 'invalid' })
    await expect(writer.grants?.(start.state, [2, 3])).rejects.toMatchObject({ reason: 'invalid' })
    await expect(writer.complete(start.state, parts.slice(1))).rejects.toMatchObject({ reason: 'pending' })
    const grants = await writer.grants?.(start.state, [1, 2])
    expect(grants).toEqual(
      [first, second].map(({ partNumber, uploadUrl }) => ({
        partNumber,
        url: uploadUrl,
        method: 'PUT',
        expiresAt: 1_800_000_600_000,
        headers: {
          Origin: 'https://yun.139.com',
          Referer: 'https://yun.139.com/',
          'Content-Type': 'application/octet-stream',
        },
      })),
    )
    expect(JSON.stringify(grants)).not.toContain(token)
    expect(calls[1].url.href).toBe(`${personal}getUploadUrl`)
    expect(JSON.parse(calls[1].body)).toEqual({
      fileId: '42',
      uploadId: 'upload',
      commonAccountInfo: account,
      partInfos: descriptors,
    })
    expect(await writer.complete(start.state, parts)).toEqual({ resultEtag: input.hashes.sha256, fileId: '42' })
    expect(calls[2].url.href).toBe(`${personal}complete`)
    expect(JSON.parse(calls[2].body)).toEqual({
      fileId: '42',
      uploadId: 'upload',
      contentHash: input.hashes.sha256,
      contentHashAlgorithm: 'SHA256',
    })
  })

  it('[spec: cloud-drives/uploads] divides requests into batches of 100 and increases the part size above 30 GiB', async () => {
    const numbers = Array.from({ length: 101 }, (_, i) => i + 1)
    const infos = numbers.map((partNumber) => ({ partNumber, uploadUrl: cdn + partNumber }))
    const { context, calls } = upstream(
      token,
      created,
      ok({ partInfos: infos.slice(0, 100) }),
      ok({ partInfos: infos.slice(100) }),
      ok({ partInfos: infos.slice(0, 100) }),
      created,
    )
    const writer = mobileUpload(context)
    const { state } = await writer.start({ ...input, totalBytes: 30 * 1024 * MiB })
    expect(JSON.parse(calls[0].body).partInfos).toHaveLength(100)
    expect(await writer.grants?.(state, numbers)).toHaveLength(101)
    expect(JSON.parse(calls[1].body).partInfos).toHaveLength(100)
    expect(JSON.parse(calls[2].body).partInfos).toEqual([
      { partSize: 100 * MiB, partNumber: 101, parallelHashCtx: { partOffset: 10_000 * MiB } },
    ])
    expect(await writer.grants?.(state, numbers.slice(0, 100))).toHaveLength(100)
    expect(calls).toHaveLength(4)
    expect((await writer.start({ ...input, totalBytes: 30 * 1024 * MiB + 1 })).partSizeBytes).toBe(512 * MiB)
  })

  it('[spec: cloud-drives/uploads] refuses wrong file and upload IDs, missing parts, unsafe URLs and denied completion', async () => {
    const { context } = upstream(
      token,
      created,
      ok({ fileId: 'another', partInfos: [first] }),
      ok({ uploadId: 'another', partInfos: [first] }),
      ok({ partInfos: [second] }),
      ok({ partInfos: [{ partNumber: 1, uploadUrl: 'https://evil.test/' }] }),
      ok({ partInfos: [{ partNumber: 1, uploadUrl: `${cdn}/${encodeURIComponent(token)}` }] }),
      { success: false, code: '911' },
    )
    const writer = mobileUpload(context)
    const { state } = await writer.start(input)
    for (let i = 0; i < 5; i++) await expect(writer.grants?.(state, [1])).rejects.toMatchObject({ reason: 'invalid' })
    await expect(writer.complete(state, [parts[0]])).rejects.toMatchObject({ reason: 'rejected' })
  })

  it('[spec: cloud-drives/uploads] withholds encoded and unescaped account credentials in part paths', async () => {
    const padded = Buffer.from('pc:test-account:auth-ticket1').toString('base64')
    const { context } = upstream(
      `  Basic   ${padded}  `,
      created,
      ...[padded, encodeURIComponent(padded)].map((path) =>
        ok({ partInfos: [{ ...first, uploadUrl: `${cdn}/${path}` }] }),
      ),
    )
    const writer = mobileUpload(context)
    const { state } = await writer.start(input)
    await expect(writer.grants?.(state, [1])).rejects.toEqual(new DriveError('invalid'))
    await expect(writer.grants?.(state, [1])).rejects.toEqual(new DriveError('invalid'))
  })

  it('[spec: cloud-drives/providers] recognizes catalog IDs, decimal byte strings and provider-issued share references', async () => {
    const alternate = 'https://cdn.mcloud.139.com/film'
    const { context } = upstream(
      token,
      ok({ items: [{ catalogID: 'video', type: 'file', name: movie.name, size: '75' }] }),
      ok({ cdnUrl: alternate }),
      encrypt({
        expireTime: '',
        nodNum: 3,
        caLst: [{ ...folderItem, path: undefined }],
        coLst: [
          { ...movieItem, path: undefined, coPath: 'chosen' },
          { ...movieItem, path: undefined, coID: 'source' },
        ],
      }),
    )
    const drive = mobileDrive(context)
    const page = await drive.list('/', null)
    expect(page.items[0]).toMatchObject({ id: 'video', sizeBytes: 75 })
    expect((await drive.download(page.items[0])).url).toBe(alternate)
    const opened = await drive.openShare(mobileShare)
    expect((await opened.list('root', null)).items.map((item) => item.id)).toEqual(['12', 'chosen', 'source'])
  })

  it.each(['+75', '75.0'])('[spec: cloud-drives/providers] refuses nondecimal file sizes (%s)', async (size) => {
    const { context } = upstream(token, ok({ items: [{ ...file, size }] }))
    await expect(mobileDrive(context).list('/', null)).rejects.toEqual(new DriveError('invalid'))
  })

  it('[spec: cloud-drives/unanswered-save-not-repeated] treats a failed China Mobile task poll as an unconfirmed save but a failed task as a refusal', async () => {
    const pollError = upstream(token, encrypt({ taskId: 'copy' }), encrypt({}, '401'))
    const opened = await mobileDrive(pollError.context).openShare({ code: 'public' })
    const failedPoll = await opened.save('root', [movie], 'dst').catch((error: unknown) => error)
    expect(failedPoll).toBeInstanceOf(SaveUnconfirmedError)
    expect(failedPoll).toMatchObject({ reason: 'authorization' })

    const taskFailed = upstream(
      token,
      encrypt({ taskId: 'copy' }),
      encrypt({ batchOprTask: { taskStatus: 2, taskResultCode: 2 } }),
    )
    const openedFailed = await mobileDrive(taskFailed.context).openShare({ code: 'public' })
    const failedTask = await openedFailed.save('root', [movie], 'dst').catch((error: unknown) => error)
    expect(failedTask).toBeInstanceOf(DriveError)
    expect(failedTask).not.toBeInstanceOf(SaveUnconfirmedError)
    expect(failedTask).toMatchObject({ reason: 'rejected' })
  })
})
