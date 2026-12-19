import { describe, expect, it, vi } from 'vitest'
import { aliyunShareDrive } from './aliyun-share'
import { type DriveContext, DriveError } from './client'

const open = 'https://openapi.alipan.com/adrive/v1.0'
const web = 'https://api.aliyundrive.com'
const profile = 'https://user.aliyundrive.com/v2/user/get'
const info = {
  user_id: 'user-1',
  resource_drive_id: '987654321098765432109876',
  backup_drive_id: 'b',
  default_drive_id: 'b',
}
const folder = { file_id: 'library', type: 'folder', name: 'Movies' }
const movie = {
  file_id: '93000000000000000000001',
  name: 'Film.mkv',
  size: 3456789123,
  type: 'file',
  content_hash: 'HASH',
}
const chosen = {
  id: movie.file_id,
  name: movie.name,
  folder: false,
  sizeBytes: movie.size,
  revision: JSON.stringify(['aliyundrive', movie.file_id, movie.content_hash]),
  digest: { algorithm: 'sha1' as const, value: movie.content_hash },
}
const signed = JSON.stringify({ access_token: 'web-access', device_id: 'web-device', signature: 'web-signature' })
const link = { share_id: 'share', share_token: 'share-session' }
const direct = { id: '0', status: 201, body: { file_id: 'new', drive_id: info.resource_drive_id } }
const job = { id: '0', status: 202, body: { async_task_id: 'job-1' } }
const finished = { id: '0', status: 200, body: { async_task_id: 'job-1', state: 'Succeed' } }
const running = { ...finished, body: { ...finished.body, state: 'Running' } }

function setup(...responses: unknown[]) {
  const calls: {
    url: string
    method?: string
    headers: Headers
    body: Record<string, unknown>
    redirect?: RequestRedirect
  }[] = []
  const session = { accessToken: vi.fn().mockResolvedValue('open-access'), invalidate: vi.fn() }
  const context: DriveContext = {
    credential: 'web-access',
    bucket: 'resource',
    session,
    async fetch(input, init) {
      calls.push({
        url: String(input),
        method: init?.method,
        headers: new Headers(init?.headers),
        body: JSON.parse(String(init?.body)),
        redirect: init?.redirect,
      })
      const result = responses.shift()
      if (result instanceof Error) throw result
      return result instanceof Response ? result : Response.json(result)
    },
  }
  return {
    calls,
    session,
    client: (overrides: Partial<DriveContext> = {}) => aliyunShareDrive({ ...context, ...overrides }),
  }
}

async function timed<T>(run: () => Promise<T>, elapsed: number) {
  vi.useFakeTimers({ now: 0 })
  try {
    const [value] = await Promise.all([run(), vi.runAllTimersAsync()])
    expect(Date.now()).toBe(elapsed)
    return value
  } finally {
    vi.useRealTimers()
  }
}

async function refused(operation: Promise<unknown>, reason: DriveError['reason']) {
  const error = await operation.catch((error: unknown) => error)
  expect(error).toBeInstanceOf(DriveError)
  expect(error).toMatchObject({ reason, message: new DriveError(reason).message })
  expect(JSON.stringify(error)).toEqual(JSON.stringify(new DriveError(reason)))
}

describe('Aliyun Drive', () => {
  it('[spec: cloud-drives/providers] lists, creates, renames and opens files with only the existing Open API grant', async () => {
    const url = 'https://cn-beijing-data.aliyundrive.net/item?Signature=temporary'
    const { client, calls } = setup(
      info,
      { items: [folder], next_marker: 'p/+' },
      { items: [{ ...movie, drive_id: info.resource_drive_id }], next_marker: '' },
      { ...folder, file_id: 'child', name: null, file_name: 'New' },
      { ...movie, name: null, file_name: 'Renamed.mkv' },
      { url },
    )
    const drive = client({ credential: '' })
    expect(drive.rootId).toBe('root')
    const first = await drive.list(drive.rootId, null)
    expect(first).toEqual({ items: [{ id: 'library', name: 'Movies', folder: true, sizeBytes: 0 }], next: 'p/+' })
    const second = await drive.list(folder.file_id, first.next)
    expect(second).toEqual({ items: [chosen], next: null })
    expect(await drive.createFolder(folder.file_id, 'New')).toBe('child')
    await drive.rename(second.items[0], 'Renamed.mkv')
    expect(await drive.download(chosen)).toEqual({ url, headers: {}, getOnly: true })
    expect(calls.map((c) => c.url)).toEqual(
      [
        'user/getDriveInfo',
        'openFile/list',
        'openFile/list',
        'openFile/create',
        'openFile/update',
        'openFile/getDownloadUrl',
      ].map((path) => `${open}/${path}`),
    )
    for (const call of calls) {
      expect(call.method).toBe('POST')
      expect(call.redirect).toBe('manual')
      expect(call.headers.get('Content-Type')).toBe('application/json')
      expect(call.headers.get('Authorization')).toBe('Bearer open-access')
      expect(call.headers.get('X-Share-Token')).toBeNull()
    }
    const drive_id = info.resource_drive_id
    expect(calls[1].body).toEqual({
      drive_id,
      parent_file_id: 'root',
      limit: 100,
      order_by: 'name',
      order_direction: 'ASC',
    })
    expect(calls[2].body).toMatchObject({ drive_id, parent_file_id: 'library', marker: 'p/+' })
    expect(calls[3].body).toEqual({
      drive_id,
      parent_file_id: 'library',
      name: 'New',
      type: 'folder',
      check_name_mode: 'refuse',
    })
    expect(calls[4].body).toEqual({ drive_id, file_id: movie.file_id, name: 'Renamed.mkv', check_name_mode: 'refuse' })
    expect(calls[5].body).toEqual({ drive_id, file_id: movie.file_id, expire_sec: 900 })
  })

  it('[spec: cloud-drives/providers] resolves backup or explicit drive IDs and invalidates a revoked grant at most once', async () => {
    const { client, calls, session } = setup(
      new Response('token leaked by upstream', { status: 401 }),
      info,
      { items: [] },
      { items: [] },
      { code: 'AccessTokenInvalid', items: [] },
      { code: 'AccessTokenInvalid', items: [] },
    )
    session.accessToken.mockResolvedValueOnce('old-session')
    expect(await client({ bucket: 'backup' }).list('root', null)).toEqual({ items: [], next: null })
    expect(calls[0].headers.get('Authorization')).toBe('Bearer old-session')
    expect(calls[1].headers.get('Authorization')).toBe('Bearer open-access')
    expect(calls[2].body.drive_id).toBe('b')
    const explicit = client({ bucket: ' direct ' })
    await explicit.list('root', null)
    expect(calls[3].body.drive_id).toBe('direct')
    await refused(explicit.list('root', null), 'authorization')
    expect(calls).toHaveLength(6)
    expect(session.invalidate).toHaveBeenCalledTimes(2)
  })

  it('[spec: cloud-drives/providers] sanitizes broken sessions and checks the exact rename acknowledgement', async () => {
    const { client, calls, session } = setup(
      { file_id: 'wrong', name: 'New.mkv' },
      { file_id: movie.file_id, name: 'wrong.mkv' },
      { code: 'AccessTokenInvalid' },
    )
    const drive = client({ bucket: 'direct' })
    session.accessToken.mockResolvedValueOnce('bad\r\nheader')
    await refused(drive.list('root', null), 'authorization')
    expect(calls).toHaveLength(0)
    await refused(drive.rename(chosen, 'New.mkv'), 'invalid')
    await refused(drive.rename(chosen, 'New.mkv'), 'invalid')
    session.invalidate.mockImplementationOnce(() => {
      throw new Error('open-access')
    })
    await refused(drive.list('root', null), 'authorization')
    expect(calls).toHaveLength(3)
  })

  it('[spec: cloud-drives/providers] only gives the share grant to the listing and binds selected copies to the same web and Open API drive', async () => {
    const caption = { ...movie, file_id: 'srt', size: 17, name: 'Film.srt' }
    const { client, calls } = setup(
      link,
      { items: [folder], next_marker: 'page' },
      { items: [{ ...movie, share_id: 'share' }, { ...movie, file_id: 'unselected' }, caption] },
      info,
      info,
      { responses: [{ ...job, id: '1' }, direct] },
      { responses: [running] },
      { responses: [finished] },
    )
    const tree = await client({ credential: ` ${signed} ` }).openShare({ code: 'share', passcode: '1234' })
    const root = await tree.list(tree.rootId, null)
    expect(root).toMatchObject({ items: [{ id: 'library', folder: true }], next: 'page' })
    const { items } = await tree.list(root.items[0].id, root.next)
    expect(items[0]).toEqual(chosen)
    const copies = await timed(async () => tree.save('library', [items[0], items[2]], 'destination'), 500)
    expect(copies?.get(items[0].id)).toBe('new')
    expect(calls.map((c) => c.url)).toEqual([
      `${web}/v2/share_link/get_share_token`,
      `${web}/adrive/v2/file/list_by_share`,
      `${web}/adrive/v2/file/list_by_share`,
      `${open}/user/getDriveInfo`,
      profile,
      ...Array(3).fill(`${web}/adrive/v4/batch`),
    ])
    expect(calls[0].body).toEqual({ share_id: 'share', share_pwd: '1234' })
    expect(calls[0].headers.has('X-Share-Token')).toBe(false)
    for (const call of calls.slice(0, 3)) {
      expect(call.headers.get('Authorization')).toBeNull()
      expect(call.headers.get('Referer')).toBe('https://www.alipan.com/')
    }
    expect(calls[1].body).toEqual({ share_id: 'share', parent_file_id: 'root', limit: 100 })
    expect(calls[2].body).toEqual({ share_id: 'share', parent_file_id: 'library', limit: 100, marker: 'page' })
    expect(calls[2].headers.get('X-Share-Token')).toBe('share-session')
    expect(calls[3].headers.get('Authorization')).toBe('Bearer open-access')
    expect(calls[3].headers.has('X-Signature')).toBe(false)
    expect(calls[4].headers.has('X-Share-Token')).toBe(false)
    for (const call of calls.slice(4)) {
      expect(call.headers.get('Authorization')).toBe('Bearer web-access')
      expect(call.headers.get('X-Device-Id')).toBe('web-device')
      expect(call.headers.get('X-Signature')).toBe('web-signature')
    }
    expect(calls[5].headers.get('X-Share-Token')).toBe('share-session')
    expect(calls[5].body).toEqual({
      resource: 'file',
      requests: [movie.file_id, caption.file_id].map((file_id, index) => ({
        id: String(index),
        url: '/file/copy',
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: {
          share_id: 'share',
          file_id,
          to_drive_id: info.resource_drive_id,
          to_parent_file_id: 'destination',
          auto_rename: false,
          overwrite: false,
        },
      })),
    })
    expect(calls[6].body.requests).toMatchObject([
      { id: '0', url: '/async_task/get', body: { async_task_id: 'job-1' } },
    ])
    expect(calls[7].body).toEqual(calls[6].body)
  })

  it('[spec: cloud-drives/providers] sends at most 100 copy requests at once and keeps each granted destination explicit', async () => {
    const selected = Array.from({ length: 101 }, (_, i) => ({ ...chosen, id: `source-${i}` }))
    const firstBatch = {
      responses: selected
        .slice(0, 100)
        .map((file, i) => ({ id: String(i), status: 201, body: { file_id: `copy-${file.id}` } })),
    }
    const { client, calls } = setup(link, info, info, firstBatch, { responses: [direct] }, info, firstBatch)
    const tree = await client({ bucket: info.resource_drive_id }).openShare({ code: 'share' })
    const copies = await tree.save('root', selected, 'dest')
    expect(copies?.get('source-99')).toBe('copy-source-99')
    expect(copies?.get('source-100')).toBe('new')
    expect(calls[0].body).toEqual({ share_id: 'share', share_pwd: '' })
    expect(calls[3].body.requests).toHaveLength(100)
    expect(calls[4].body.requests).toMatchObject([
      { id: '0', body: { file_id: 'source-100', to_drive_id: info.resource_drive_id } },
    ])
    expect(calls[4].headers.get('Authorization')).toBe('Bearer web-access')
    expect(calls[4].headers.has('X-Signature')).toBe(false)
    await tree.save('root', selected.slice(0, 100), 'other-dest')
    expect(calls).toHaveLength(7)
    expect(calls[6].body.requests).toHaveLength(100)
  })

  it('[spec: cloud-drives/providers] refuses an unrelated account or ungranted drive before writing any shared file', async () => {
    for (const [bucket, owner] of [
      ['resource', { ...info, user_id: 'user-2' }],
      ['resource', { ...info, resource_drive_id: 'other' }],
      ['other', { ...info, default_drive_id: 'other' }],
    ] as const) {
      const { client, calls } = setup(link, info, owner)
      const tree = await client({ bucket }).openShare({ code: 'share' })
      await refused(tree.save('root', [chosen], 'destination'), 'authorization')
      expect(calls.some((call) => call.url.includes('/batch'))).toBe(false)
    }
  })

  it('[spec: cloud-drives/providers] can inspect a share without a web login but cannot write without valid account credentials and a selection', async () => {
    for (const credential of ['', 'bad\r\nheader', '{', '{"access_token":"incomplete"}']) {
      const { client, calls } = setup(link, { items: [movie] })
      const tree = await client({ credential }).openShare({ code: 'share' })
      expect((await tree.list('root', null)).items[0]).toEqual(chosen)
      await refused(tree.save('root', [], 'dest'), 'invalid')
      await refused(tree.save('root', [chosen, { ...chosen, folder: true }], 'dest'), 'invalid')
      await refused(tree.save('root', [chosen], 'dest'), 'authorization')
      expect(calls).toHaveLength(2)
    }
  })

  it('[spec: cloud-drives/providers] validates every subresponse and asynchronous acknowledgement, even in successful HTTP responses', async () => {
    const { client, calls } = setup(
      link,
      info,
      info,
      { responses: [direct, { id: '1', status: 403, body: { code: 'Forbidden' } }] },
      info,
      { responses: [] },
      info,
      { responses: [{ ...direct, id: 'wrong' }] },
      info,
      { responses: [{ ...direct, body: {} }] },
      info,
      { responses: [{ ...direct, body: { file_id: 'new', drive_id: 'other' } }] },
      info,
      { responses: [job] },
      { responses: [{ ...finished, body: { state: 'Succeed', async_task_id: 'other' } }] },
      info,
      { responses: [job] },
      { responses: [{ ...finished, body: { state: 'Failed', async_task_id: 'job-1' } }] },
      info,
      { responses: [job] },
      ...Array(3).fill({ responses: [running] }),
    )
    const tree = await client().openShare({ code: 'share' })
    await refused(tree.save('root', [chosen, { ...chosen, id: 'another' }], 'dest'), 'share')
    for (const reason of ['invalid', 'invalid', 'invalid', 'invalid', 'invalid', 'rejected'] as const) {
      await refused(tree.save('root', [chosen], 'dest'), reason)
    }
    await timed(() => refused(tree.save('root', [chosen], 'dest'), 'pending'), 1500)
    expect(calls.slice(-3).map((c) => c.body.requests)).toEqual(
      Array(3).fill([expect.objectContaining({ url: '/async_task/get' })]),
    )
  })

  it('[spec: cloud-drives/copy] keeps asynchronous destination ids tied to their source across polls', async () => {
    const receipt = { ...finished, body: { ...finished.body, file_id: 'later' } }
    const initial = { ...job, body: { ...job.body, file_id: 'initial' } }
    const { client } = setup(
      link,
      info,
      info,
      { responses: [job] },
      { responses: [receipt] },
      info,
      { responses: [initial] },
      { responses: [receipt] },
      info,
      { responses: [initial] },
      { responses: [{ ...receipt, body: { ...receipt.body, file_id: 'initial' } }] },
      info,
      { responses: [initial] },
      { responses: [finished] },
    )
    const tree = await client().openShare({ code: 'share' })
    expect((await tree.save('root', [chosen], 'dest'))?.get(chosen.id)).toBe('later')
    await refused(tree.save('root', [chosen], 'dest'), 'conflict')
    for (let i = 0; i < 2; i++) expect((await tree.save('root', [chosen], 'dest'))?.get(chosen.id)).toBe('initial')
  })
  it('[spec: cloud-drives/providers] rejects ambiguous or refused batch replies even when they include a file ID', async () => {
    for (const [response, reason] of [
      [{ responses: [direct, { ...direct, id: '1' }] }, 'invalid'],
      [{ responses: [{ ...direct, status: 199 }] }, 'share'],
      [{ responses: [{ ...direct, body: { ...direct.body, code: 'Forbidden' } }] }, 'share'],
      [{ responses: [{ ...direct, body: { ...direct.body, success: false } }] }, 'share'],
      [{ responses: [direct], error: 'Forbidden' }, 'share'],
    ] as const) {
      const { client, calls } = setup(link, info, info, response)
      const tree = await client().openShare({ code: 'share' })
      await refused(tree.save('root', [chosen], 'dest'), reason)
      expect(calls).toHaveLength(4)
    }
  })

  it('[spec: cloud-drives/providers] never treats refused or malformed personal and shared pages as successful listings', async () => {
    const { client, session } = setup(
      { ...info, resource_drive_id: null },
      { code: 'AlreadyExist.File' },
      { code: 'InvalidSharePwd', message: 'share-password' },
      { ...link, share_id: 'foreign' },
      link,
      { items: [], code: 'ShareLinkTokenInvalid' },
      { items: [{ ...movie, share_id: 'other' }] },
    )
    await refused(client({ session: undefined }).list('root', null), 'authorization')
    await refused(client({ bucket: '' }).list('root', null), 'authorization')
    await refused(client().list('root', null), 'authorization')
    const drive = client({ bucket: 'direct' })
    session.accessToken.mockRejectedValueOnce(new Error('open-access'))
    await refused(drive.list('root', null), 'authorization')
    for (const [answer, reason] of [
      [new Error('web-access'), 'unavailable'],
      [{ items: [], code: 'PermissionDenied' }, 'rejected'],
      [{ items: [], success: false }, 'rejected'],
      [{ items: [], error: 'PermissionDenied' }, 'rejected'],
      [{ items: [], code: 'UnexpectedSignature' }, 'rejected'],
      [new Response('open-access', { status: 500 }), 'unavailable'],
      [Response.redirect('https://attacker.test/'), 'rejected'],
      [Response.json({ items: [] }, { status: 300 }), 'rejected'],
      [Response.json({ items: [] }, { status: 409 }), 'conflict'],
      [Response.json({ items: [] }, { status: 206 }), 'invalid'],
      [Response.json({ items: [] }, { headers: { 'Content-Range': 'bytes 0-8/12' } }), 'invalid'],
      [new Response('not-json'), 'invalid'],
      [{ items: [{ ...movie, size: undefined }] }, 'invalid'],
      [{ items: [{ ...movie, drive_id: 'other' }] }, 'invalid'],
      [{ items: [], next_marker: 'loop' }, 'invalid'],
    ] as const) {
      await refused(setup(answer).client({ bucket: 'direct' }).list('root', 'loop'), reason)
    }
    await refused(drive.createFolder('root', 'Movies'), 'conflict')
    await refused(drive.openShare({ code: 'share', passcode: 'password' }), 'share')
    await refused(drive.openShare({ code: 'share' }), 'invalid')
    const tree = await drive.openShare({ code: 'share' })
    await refused(tree.list('root', null), 'share')
    await refused(tree.list('root', null), 'invalid')
  })

  it('[spec: cloud-drives/providers] checks the signed playback URL before returning it', async () => {
    const bad = [
      'not-a-url',
      'http://dl.aliyundrive.net/file',
      'https://dl.aliyundrive.net.attacker.test/',
      'https://unrelatedaliyundrive.net/',
      'https://dl.oss-.aliyuncs.com/file',
      'https://user:pass@dl.alipan.com/',
      'https://dl.alipan.com:8443/',
    ]
    const url = 'https://media.oss-cn-shanghai.aliyuncs.com/video?Signature=limited'
    const { client } = setup(...bad.map((url) => ({ url })), { url })
    const drive = client({ bucket: 'direct' })
    for (const _ of bad) await refused(drive.download(chosen), 'invalid')
    expect(await drive.download(chosen)).toEqual({ url, headers: {}, getOnly: true })
  })

  it('[spec: requests/share-downloads] downloads a shared file through the share token on a validated host', async () => {
    const shared = { ...movie, share_id: 'share', drive_id: info.resource_drive_id }
    const url = 'https://media.oss-cn-shanghai.aliyuncs.com/share?Signature=shared'
    const { client, calls } = setup(link, { items: [shared], next_marker: '' }, { download_url: url })
    const tree = await client({ credential: '' }).openShare({ code: 'share' })
    const [item] = (await tree.list('root', null)).items
    expect(item.extra).toEqual({ drive_id: info.resource_drive_id })
    expect(await tree.download!(item)).toEqual({ url, headers: {}, getOnly: true })
    expect(calls.map((c) => c.url)).toEqual([
      `${web}/v2/share_link/get_share_token`,
      `${web}/adrive/v2/file/list_by_share`,
      `${web}/v2/file/get_share_link_download_url`,
    ])
    expect(calls[2].body).toEqual({
      drive_id: info.resource_drive_id,
      file_id: movie.file_id,
      share_id: 'share',
      expire_sec: 600,
    })
    expect(calls[2].headers.get('X-Share-Token')).toBe('share-session')
    expect(calls[2].headers.get('Referer')).toBe('https://www.alipan.com/')
    expect(calls[2].headers.get('Authorization')).toBeNull()
  })

  it('[spec: requests/share-downloads] refuses a shared download on an unrelated or unsigned host and a file without a drive', async () => {
    const shared = { ...movie, share_id: 'share', drive_id: info.resource_drive_id }
    const { client } = setup(link, { items: [shared], next_marker: '' }, { download_url: 'https://attacker.test/file' })
    const tree = await client({ credential: '' }).openShare({ code: 'share' })
    const [item] = (await tree.list('root', null)).items
    await refused(tree.download!(item), 'invalid')
    const { client: client2 } = setup(
      link,
      { items: [{ ...movie, share_id: 'share' }], next_marker: '' },
      {
        download_url: 'https://dl.alipan.com/file',
      },
    )
    const tree2 = await client2({ credential: '' }).openShare({ code: 'share' })
    const [bare] = (await tree2.list('root', null)).items
    await refused(tree2.download!(bare), 'invalid')
  })
})
