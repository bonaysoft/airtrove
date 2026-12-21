import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'
import { afterEach, expect, it, vi } from 'vitest'
import { DriveProofRequired } from '../../ports'
import { quarkFiles, quarkUpload } from './quark'
import { quarkAuth, quarkRequest } from './quark-auth'

const app = { kind: 'quark' as const, clientId: 'application', clientSecret: 'private-key' }
const device = { deviceId: 'device', userId: '42', accessToken: 'private-access' }
const credential = JSON.stringify({ ...app, ...device })
const page = { page_code: 'hidden', authorize_page_url: 'https://pan.quark.cn/authorize' }
const success = { status: 'success', agent_auth_code: 'one-use' }
const issued = {
  user_id: 42,
  device_id: 'device',
  access_token: 'private-access',
  refresh_token: 'renew',
  expires_in: 180,
}
function mock(...responses: unknown[]) {
  const calls: Request[] = []
  const request = async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input, init)
    calls.push(req)
    const value = responses.shift()
    return value instanceof Response ? value : Response.json({ status: 0, errno: 0, data: value })
  }
  vi.stubGlobal('fetch', request)
  return { calls, ctx: { credential, bucket: '', fetch: request } }
}
afterEach(() => {
  vi.unstubAllGlobals()
  vi.useRealTimers()
})
// [spec: cloud-drives/device]
it('binds the Quark approval to its original device and keeps rotation private', async () => {
  vi.useFakeTimers()
  const { calls } = mock(
    page,
    { status: 'pending' },
    success,
    issued,
    { user_id: 42 },
    {
      access_token: 'next',
      refresh_token: 'rotated',
      expires_in: 3600,
    },
    { user_id: '42' },
  )
  const { state, ...display } = await quarkAuth.start(app)
  expect(display).toMatchObject({ interval: 3, expiresIn: 300 })
  const url = new URL(display.verificationUrl!)
  expect(url.origin + url.pathname).toBe(page.authorize_page_url)
  expect(Object.fromEntries(url.searchParams)).toEqual({
    agent_id: 'airtrove',
    client_id: app.clientId,
    scope: 'clouddrive.base clouddrive.netdisk',
    redirect_uri: '',
    client_device_id: state.clientDeviceId,
    device_name: 'Airtrove',
  })
  expect(await quarkAuth.check(app, state)).toBe('waiting')
  const grant = await quarkAuth.check(app, state)
  if (typeof grant === 'string') throw new Error('missing grant')
  const start = (await calls[0].json()) as { client_device_id: string }
  expect(start).toMatchObject({
    client_id: 'application',
    agent_id: 'airtrove',
    device_name: 'Airtrove',
    is_cloud_agent: 'true',
  })
  expect(new URL(calls[3].url).searchParams.get('client_device_id')).toBe(start.client_device_id)
  expect(new URL(calls[3].url).searchParams.get('agent_auth_code')).toBe('one-use')
  expect(JSON.parse(grant.accessToken)).toMatchObject(device)
  expect(grant.accessToken).not.toContain('renew')
  const rotated = await quarkAuth.refresh(app, grant.refreshToken)
  expect(await calls[5].json()).toEqual({ device_id: 'device', refresh_token: 'renew' })
  expect(JSON.parse(rotated.refreshToken)).toMatchObject({
    refreshToken: 'rotated',
    accessToken: 'next',
    expiresAt: Date.now() + 3600000,
  })
  expect(await quarkAuth.refresh(app, rotated.refreshToken)).toEqual(rotated)
  expect(calls).toHaveLength(7)
  expect(new URL(calls[6].url).searchParams.get('access_token')).toBe('next')
  for (const req of calls) {
    const url = new URL(req.url)
    expect(url.origin).toBe('https://open-api-drive.quark.cn')
    expect(req.redirect).toBe('manual')
    expect(req.headers.get('x-pan-token')).toBe(
      createHash('sha256').update(`${req.method}&${url.pathname}&${Date.now()}&private-key`).digest('hex'),
    )
  }
})
it('refuses Quark tokens belonging to another account even when rotation omits user_id', async () => {
  const state = { deviceCode: 'code', clientDeviceId: 'local', deviceId: 'device' }
  mock(success, issued, { user_id: 'other' }, { ...issued, user_id: undefined }, { user_id: 'other' })
  await expect(quarkAuth.check(app, state)).rejects.toMatchObject({ reason: 'authorization' })
  await expect(
    quarkAuth.refresh(app, JSON.stringify({ ...device, refreshToken: 'renew', expiresAt: 1 })),
  ).rejects.toMatchObject({ reason: 'authorization' })
})
it('rejects invalid approval origins, denied or incomplete grants, and identity changes', async () => {
  const state = { deviceCode: 'code', clientDeviceId: 'local', deviceId: 'device' }
  mock(
    { ...page, authorize_page_url: 'https://pan.quark.cn.example.org/' },
    { status: 'denied' },
    { status: 'success' },
    success,
    { ...issued, expires_in: 0 },
    Response.json({ status: 1, errno: 11001 }),
    Response.json({ status: 1 }),
    { ...issued, user_id: 'other' },
  )
  await expect(quarkAuth.start(app)).rejects.toMatchObject({ reason: 'invalid' })
  for (const reason of ['authorization', 'invalid', 'authorization', 'authorization', 'rejected'])
    await expect(quarkAuth.check(app, state)).rejects.toMatchObject({ reason })
  await expect(
    quarkAuth.refresh(app, JSON.stringify({ ...device, refreshToken: 'renew', expiresAt: 1 })),
  ).rejects.toMatchObject({ reason: 'authorization' })
})
// [spec: cloud-drives/providers]
it('walks Quark cursors, creates folders and restricts credentialed downloads', async () => {
  const next = { version: 1, token: 'next' }
  const { ctx, calls } = mock(
    { file_list: [{ filename: 'test', fid: 'dir', file_type: '0' }], last_page: false, next_query_cursor: next },
    { file_list: [{ filename: 'film', fid: 'file', file_type: 1, size: 3, md5: 'a'.repeat(32) }], last_page: true },
    { fid: 'new' },
    { download_url: 'https://dl.quark.cn/path' },
    { download_url: 'https://quark.cn.bad.test/' },
  )
  const files = quarkFiles(ctx)
  const first = await files.list('0', null)
  expect(first.items[0].folder).toBe(true)
  const last = await files.list('0', first.next)
  expect(last.next).toBeNull()
  expect(await calls[1].json()).toMatchObject({ query_cursor: next })
  expect(last.items[0]).toMatchObject({
    folder: false,
    sizeBytes: 3,
    digest: { algorithm: 'md5', value: 'a'.repeat(32) },
  })
  expect(await files.createFolder('dir', 'films')).toBe('new')
  expect(await files.download(last.items[0])).toMatchObject({
    url: 'https://dl.quark.cn/path',
    headers: { Cookie: 'x_pan_client_id=application; x_pan_access_token=private-access' },
  })
  expect(new URL(calls[3].url).searchParams.has('device_id')).toBe(false)
  await expect(files.download(last.items[0])).rejects.toMatchObject({ reason: 'invalid' })
})
// [spec: cloud-drives/uploads]
it('binds both samples to the signed preflight and gives the node only part grants', async () => {
  vi.useFakeTimers()
  const headers = { 'X-Oss-Date': 'date', 'X-Oss-Content-Sha256': 'UNSIGNED-PAYLOAD' }
  const urls = (path: string) => ({
    common_headers: { ...headers, extra: 'sensitive' },
    upload_urls: [
      {
        part_number: 2,
        upload_url: `https://bucket.pds.quark.cn/${path}`,
        signature_info: { signature: 'OSS4-HMAC-SHA256 limited' },
      },
    ],
  })
  const { ctx, calls } = mock(
    { finish: true, fid: 'saved' },
    { finish: false, task_id: 'task', part_size: 10 },
    urls('part'),
    urls('private-access'),
    { finish: false },
    { finish: true, fid: 'saved' },
  )
  const upload = quarkUpload(ctx)
  const input = {
    parentId: 'dir',
    objectKey: 'dir/film',
    name: 'film',
    totalBytes: 13,
    partSizeBytes: 10,
    hashes: { md5: 'a'.repeat(32), sha1: 'b'.repeat(40) },
  }
  const challenge = await upload.start(input).catch((e: unknown) => e)
  if (!(challenge instanceof DriveProofRequired) || challenge.secondStart === undefined)
    throw new Error('missing proof')
  const code = (start: number) =>
    Buffer.from('abcdefghijklm')
      .subarray(start, start + 8)
      .toString('base64')
  const codes: [string, string] = [code(challenge.start), code(challenge.secondStart)]
  const proved = { ...input, hashes: { ...input.hashes, proof: { key: challenge.key, codes } } }
  await expect(upload.start({ ...proved, name: 'other' })).rejects.toMatchObject({ reason: 'invalid' })
  await expect(upload.start(proved)).resolves.toMatchObject({ instant: true, fileId: 'saved' })
  const md = (s: string) => createHash('md5').update(s).digest('hex')
  const seed = md(md(`42${calls[0].headers.get('x-pan-token')}`))
  expect(await calls[0].json()).toMatchObject({
    proof_seed1: seed,
    proof_seed2: md(md('13')),
    proof_code1: codes[0],
    proof_code2: codes[1],
  })
  const { state } = await upload.start(proved)
  const grants = await upload.grants!(state, [2])
  expect(grants[0].headers).toEqual({ ...headers, Authorization: 'OSS4-HMAC-SHA256 limited' })
  expect(await calls[2].json()).toEqual({ task_id: 'task', part_info_list: [{ part_number: 2, part_size: 3 }] })
  await expect(upload.grants!(state, [2])).rejects.toMatchObject({ reason: 'invalid' })
  const parts = [
    { partNumber: 2, etag: 'second' },
    { partNumber: 1, etag: 'first' },
  ]
  await expect(upload.complete(state, parts.slice(1))).rejects.toMatchObject({ reason: 'invalid' })
  await expect(upload.complete(state, parts)).rejects.toMatchObject({ reason: 'pending' })
  expect(await upload.complete(state, parts)).toEqual({ fileId: 'saved', resultEtag: input.hashes.md5 })
  vi.advanceTimersByTime(120001)
  await expect(upload.start(proved)).rejects.toMatchObject({ reason: 'invalid' })
})

// [spec: cloud-drives/device]
it('keeps OpenList credentials separate, verifies the account and renews only a rejected access token', async () => {
  vi.useFakeTimers()
  const user = { user_id: 42 }
  const { calls, ctx } = mock(
    user,
    user,
    Response.json({ status: -1, errno: 11001 }),
    Response.json({ access_token: 'second', refresh_token: 'renewed' }),
    user,
    { file_list: [], last_page: true },
  )
  const imported = await quarkAuth.importTokens!(app, 'first', 'refresh+/=')
  expect(JSON.parse(imported.accessToken)).toEqual({
    clientId: app.clientId,
    clientSecret: app.clientSecret,
    source: 'openlist',
    userId: '42',
    accessToken: 'first',
  })
  expect(await quarkAuth.refresh(app, imported.refreshToken)).toEqual(imported)
  expect(calls).toHaveLength(1)
  vi.advanceTimersByTime(600000)
  const current = await quarkAuth.refresh(app, imported.refreshToken)
  vi.advanceTimersByTime(600000)
  const renewed = await quarkAuth.refresh(app, current.refreshToken)
  expect(JSON.parse(renewed.refreshToken)).toMatchObject({
    accessToken: 'second',
    refreshToken: 'renewed',
    userId: '42',
  })
  const files = quarkFiles({ ...ctx, credential: renewed.accessToken })
  await expect(files.list('0', null)).resolves.toEqual({ items: [], next: null })
  expect(calls).toHaveLength(6)
  const relay = new URL(calls[3].url)
  expect(relay.origin + relay.pathname).toBe('https://api.oplist.org/quarkyun/renewapi')
  expect(Object.fromEntries(relay.searchParams)).toEqual({
    server_use: 'true',
    driver_txt: 'quarkyun_oa',
    refresh_ui: 'refresh+/=',
  })
  expect(calls[3].redirect).toBe('manual')
  expect(calls[3].headers.has('x-pan-token')).toBe(false)
  for (const n of [0, 1, 2, 4, 5]) {
    const url = new URL(calls[n].url)
    expect(url.origin).toBe('https://open-api-drive.quark.cn')
    expect(url.pathname).toBe(n === 5 ? '/open/v1/file/list' : '/open/v1/user/info')
    expect(url.searchParams.get('access_token')).toBe(n >= 4 ? 'second' : 'first')
    expect(url.searchParams.has('device_id')).toBe(false)
  }
})
it('refuses unrelated, redirected and incomplete OpenList refreshes', async () => {
  vi.useFakeTimers()
  const expired = () => Response.json({ status: -1, errno: 11001 })
  const { calls } = mock(
    { user_id: '42' },
    Response.json({ status: 1 }),
    { user_id: 'other' },
    expired(),
    Response.redirect('https://example.org'),
    expired(),
    Response.json({ access_token: 'no-refresh' }),
    expired(),
    Response.json({ access_token: 'next', refresh_token: 'new' }),
    { user_id: 'other' },
  )
  const imported = await quarkAuth.importTokens!(app, 'private', 'old')
  vi.advanceTimersByTime(600000)
  for (const reason of ['rejected', 'conflict', 'authorization', 'authorization', 'conflict'])
    await expect(quarkAuth.refresh(app, imported.refreshToken)).rejects.toMatchObject({ reason })
  expect(calls).toHaveLength(10)
})
it('[spec: cloud-drives/providers] keeps OpenAPI refusal details while hiding authorization failures', async () => {
  const { ctx } = mock(
    Response.json({ status: 1, errno: 32004, message: 'capacity exceeded' }),
    Response.json({ status: 1, errno: 11001 }),
  )
  const refused = await quarkRequest(ctx.fetch, app, '/open/v1/user/info').catch((error: unknown) => error)
  expect(refused).toMatchObject({ reason: 'rejected', detail: expect.stringContaining('32004') })
  expect((refused as { detail?: string }).detail).toContain('capacity exceeded')
  await expect(quarkRequest(ctx.fetch, app, '/open/v1/user/info')).rejects.toMatchObject({
    reason: 'authorization',
    detail: undefined,
  })
})

it('uses OpenList proof seeds and omits Agent device fields on rapid uploads', async () => {
  const { ctx, calls } = mock({ finish: true, fid: 'saved' })
  const upload = quarkUpload({
    ...ctx,
    credential: JSON.stringify({ ...app, source: 'openlist', accessToken: 'first', userId: '42' }),
  })
  const input = {
    parentId: '0',
    objectKey: 'x',
    name: 'x',
    totalBytes: 1,
    partSizeBytes: 1,
    hashes: { md5: 'a'.repeat(32), sha1: 'b'.repeat(40) },
  }
  const proof = await upload.start(input).catch((error: unknown) => error)
  if (!(proof instanceof DriveProofRequired)) throw new Error('missing challenge')
  expect(
    await upload.start({ ...input, hashes: { ...input.hashes, proof: { key: proof.key, codes: ['YQ==', 'YQ=='] } } }),
  ).toMatchObject({ instant: true, fileId: 'saved' })
  const body = await calls[0].json()
  const md = (value: string) => createHash('md5').update(value).digest('hex')
  expect(body).toMatchObject({
    proof_seed1: md(`42${calls[0].headers.get('x-pan-token')}`),
    proof_seed2: md('1'),
    same_path_reuse: true,
  })
  for (const key of ['device_id', 'agent_id', 'device_name', 'same_path_file_reuse'])
    expect(body).not.toHaveProperty(key)
})
