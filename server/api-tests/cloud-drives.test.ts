import { env } from 'cloudflare:test'
import { Buffer } from 'node:buffer'
import { createCipheriv, createHash } from 'node:crypto'
import { encryptConnectorPayload } from '@server/modules/platform'
import type { DownloadUploadSession } from '@shared/types/acquisition'
import { DRIVE_ORIGINS, SESSION_DRIVE_KINDS } from '@shared/types/storage'
import { afterEach, expect, it, vi } from 'vitest'
import { fileVideo } from './library-fixtures'
import { connectNode } from './node-session'
import { seedProLicense } from './pro-license'
import { apiFetch, createAuthedUser, nextWsMessage, torrentRef } from './storage-node'

const secret = 'private-access-token'
const bytes = 'hello world!'
const digest = (value: string) => createHash('md5').update(value).digest('hex')
const sha1 = (value: string) => createHash('sha1').update(value).digest('hex')
const sha256 = (value: string) => createHash('sha256').update(value).digest('hex')
const md5 = digest(bytes)
const blockSize = 4194304
const destination = 'Media/Movies/Fight Club (1999) [tmdbid-550]/Fight Club (1999).mkv'
const modes = ['sequential', 'resume_parts']
const post = (cookie: string, path: string, body: unknown) =>
  apiFetch(`/api/${path}`, { cookie, method: 'POST', body: JSON.stringify(body) })
const sockets: WebSocket[] = []
afterEach(() => {
  for (const socket of sockets.splice(0)) socket.close(1000, 'done')
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

const quotaAnswers: Record<'baidu' | '115' | 'guangya' | 'mobile', Partial<Record<string, () => Response>>> = {
  baidu: {
    'GET https://pan.baidu.com/api/quota': () => Response.json({ errno: 0, total: 1e12, used: 0 }),
    'GET https://pan.baidu.com/rest/2.0/xpan/nas': () => Response.json({ errno: 0 }),
  },
  '115': {
    'GET https://proapi.115.com/open/user/info': () =>
      Response.json({ state: true, data: { rt_space_info: { all_total: { size: 1e12 }, all_use: { size: 0 } } } }),
  },
  guangya: {
    'POST https://api.guangyapan.com/nd.bizassets.s/v1/get_assets': () =>
      Response.json({ code: 0, msg: 'success', data: { totalSpaceSize: 1e12, usedSpaceSize: 0 } }),
  },
  mobile: {},
}

async function assigned(kind: 'baidu' | '115' | 'quark' | '123pan' | 'mobile' | 'guangya', openList = false) {
  const { cookie, userId } = await createAuthedUser('node-drive', 'admin')
  const quotaRequests: string[] = []
  const source = await post(cookie, 'media-sources', {
    description: 'TMDB',
    kind: 'tmdb',
    connection: 'direct',
    credentials: { apiKey: 'tmdb-token' },
    options: { language: 'en-US' },
    enabled: true,
  })
  expect(source.status, await source.clone().text()).toBe(201)
  const storage: { id: string } = { id: crypto.randomUUID() }
  if (kind === 'quark') {
    const reply = (data: object) => Response.json({ status: 0, errno: 0, data })
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init),
        url = new URL(request.url)
      expect(url.hostname).toBe('open-api-drive.quark.cn')
      if (url.pathname.endsWith('/get_authorize_page_url'))
        return reply({
          authorize_page_url: 'https://pan.quark.cn/authorize',
          page_code: 'private-code',
          device_id: 'device',
        })
      if (url.pathname.endsWith('/get_aac_by_pagecode'))
        return reply({ status: 'success', agent_auth_code: 'private-grant' })
      if (url.pathname === '/open/v1/user/info') {
        expect(url.searchParams.get('access_token')).toBe(secret)
        expect(url.searchParams.get('device_id')).toBe(openList ? null : 'device')
        return reply({ user_id: 42 })
      }
      expect(url.pathname).toBe('/agent/v1/oauth/agent_auth_code')
      return reply({
        status: 'confirmed',
        user_id: '42',
        access_token: secret,
        refresh_token: 'private-refresh',
        access_token_expires_at: Date.now() + 3600000,
      })
    })
    const check = await (async () => {
      if (openList)
        return post(cookie, 'drive-authorization-checks', {
          kind,
          source: 'openlist',
          clientId: 'app',
          clientSecret: 'private-sign-key',
          accessToken: secret,
          refreshToken: 'private-refresh',
        })
      const begin = await post(cookie, 'drive-authorizations', {
        kind,
        clientId: 'app',
        clientSecret: 'private-sign-key',
      })
      expect(begin.status, await begin.clone().text()).toBe(201)
      const device = await begin.json<{ scan: string }>()
      expect(JSON.stringify(device)).not.toContain('private-')
      return post(cookie, 'drive-authorization-checks', { scan: device.scan })
    })()
    expect(await check.clone().text()).not.toContain('private-')
    expect(check.status, await check.clone().text()).toBe(200)
    const approval = await check.json<{ authorization: string }>()
    expect(JSON.stringify(approval)).not.toContain('private-')
    const created = await post(cookie, 'storages', {
      kind,
      name: 'Quark',
      prefix: 'Media',
      credentials: { authorization: approval.authorization },
    })
    expect(created.status, await created.clone().text()).toBe(201)
    storage.id = (await created.json<{ id: string }>()).id
  } else if (kind === '123pan') {
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init)
      expect(request.url).toBe('https://open-api.123pan.com/api/v1/access_token')
      expect(await request.json()).toEqual({ clientID: 'app', clientSecret: 'private' })
      return Response.json({ code: 0, data: { accessToken: secret, expiredAt: '2099-03-23T15:48:37+08:00' } })
    })
    const created = await post(cookie, 'storages', {
      kind,
      name: 'Media drive',
      prefix: 'Media',
      credentials: { clientId: 'app', clientSecret: 'private' },
    })
    expect(created.status, await created.clone().text()).toBe(201)
    storage.id = (await created.json<{ id: string }>()).id
  } else {
    const answers = quotaAnswers[kind]
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init)
      const url = new URL(request.url)
      const line = `${request.method} ${url.origin}${url.pathname}`
      quotaRequests.push(line)
      const answer = answers[line]
      if (!answer) throw new Error(`Unexpected request: ${line}`)
      return answer()
    })
    const credentials =
      kind === 'mobile'
        ? {
            clientId: 'partner',
            clientSecret: 'private-secret',
            refreshToken: JSON.stringify({
              deviceId: 'private-device',
              token: secret,
              expiresAt: Date.now() + 864000000,
            }),
          }
        : { driveSession: secret }
    const sealed = await encryptConnectorPayload(env.connectorCredentialsSecret, credentials)
    await env.DB.prepare(
      "INSERT INTO storages (id,name,kind,endpoint,bucket,prefix,credentials_encrypted,created_at,updated_at) VALUES (?,'Media drive',?,?,'','Media',?,1,1)",
    )
      .bind(storage.id, kind, DRIVE_ORIGINS[kind], sealed)
      .run()
  }
  const downloader = await (
    await post(cookie, 'downloaders', {
      description: 'Node',
      kind: 'agent',
      credentials: {},
      options: {},
      enabled: true,
    })
  ).json<{ id: string }>()
  const ws = (await connectNode(apiFetch, cookie, downloader.id)).webSocket!
  sockets.push(ws)
  ws.accept()
  const welcome = nextWsMessage(ws)
  ws.send(JSON.stringify({ type: 'worker.hello', agentVersion: '2.0.0', platform: 'linux/amd64' }))
  await welcome
  const { resourceRef } = await torrentRef(userId)
  const assignment = nextWsMessage(ws)
  const start = await apiFetch('/api/downloads', {
    cookie,
    method: 'POST',
    headers: { 'Idempotency-Key': 'drive-upload' },
    body: JSON.stringify({ resourceRef, downloaderId: downloader.id, storageId: storage.id }),
  })
  expect(start.status, await start.clone().text()).toBe(201)
  const { id } = await start.json<{ id: string }>()
  const msg = await assignment
  expect(msg).not.toContain(secret)
  const { uploadToken, uploadChallengeUrl } = JSON.parse(msg) as { uploadToken: string; uploadChallengeUrl: string }
  const root = `/api/downloads/${id}`
  const auth = { Authorization: `Bearer ${uploadToken}` }
  const path = new URL(uploadChallengeUrl).pathname
  expect(path).toBe(`${root}/upload-challenges`)
  const outdated = await apiFetch(path, { method: 'POST', headers: auth })
  expect(outdated.status).toBe(409)
  const request = await apiFetch(path, { method: 'POST', headers: { ...auth, 'X-Airtrove-Upload-Digests': '1' } })
  expect(request.status, await request.clone().text()).toBe(201)
  const challenge = await request.json<{ challenge: { algorithms: string[]; partSizeBytes?: number } }>()
  const manifest = (digests: unknown, sizeBytes = bytes.length) =>
    apiFetch(`${root}/manifest`, {
      method: 'PUT',
      headers: auth,
      body: JSON.stringify({ files: [{ path: 'fight-club.mkv', fileIdx: 0, sizeBytes, digests }], uploadModes: modes }),
    })
  if (kind !== 'quark' && kind !== '123pan') expect(quotaRequests).toEqual(Object.keys(quotaAnswers[kind]))
  return { cookie, root, auth, id, storageId: storage.id, challenge: challenge.challenge, manifest }
}

async function readSession(request: Response) {
  const text = await request.text()
  expect(request.status, text).toBe(200)
  expect(text).not.toContain(secret)
  expect(text).not.toContain('providerUploadId')
  return (JSON.parse(text) as { files: { upload: DownloadUploadSession }[] }).files[0].upload
}

it('[spec: cloud-drives/accounts, storages/credentials-never-shown] rejects raw sessions and keeps credentials out of all storage responses', async () => {
  await seedProLicense()
  const { cookie } = await createAuthedUser('owner', 'admin')
  const member = await createAuthedUser('member', 'user')
  for (const kind of SESSION_DRIVE_KINDS) {
    for (const credentials of [
      { driveSession: secret },
      ...(kind === 'pikpak' ? [] : [{ personalAccessToken: secret }]),
    ]) {
      const denied = await post(cookie, 'storages', { kind, name: 'Refused', credentials })
      expect([400, 422]).toContain(denied.status)
      expect(await denied.text()).not.toContain(secret)
    }
    if (kind !== 'pikpak') continue
    const create = await post(cookie, 'storages', {
      name: `Drive ${kind}`,
      kind,
      endpoint: 'https://other.test',
      credentials: { personalAccessToken: secret },
    })
    const text = await create.text()
    expect(create.status, text).toBe(201)
    expect(text).not.toContain(secret)
    const storage = JSON.parse(text)
    expect(storage).toMatchObject({ kind, endpoint: DRIVE_ORIGINS[kind], credentialsConfigured: true })
    const row = await env.DB.prepare('SELECT credentials_encrypted FROM storages WHERE id = ?')
      .bind(storage.id)
      .first<{ credentials_encrypted: string }>()
    expect(row?.credentials_encrypted).toMatch(/^v1\./u)
    expect(row?.credentials_encrypted).not.toContain(secret)
    const path = `/api/storages/${storage.id}`
    const visible = await apiFetch(path, { cookie: member.cookie })
    expect(visible.status).toBe(200)
    expect(await visible.json()).not.toHaveProperty('endpoint')
    const patch = await apiFetch(path, {
      cookie: member.cookie,
      method: 'PATCH',
      headers: { 'If-Match': '*', 'Content-Type': 'application/merge-patch+json' },
      body: JSON.stringify({ credentials: { personalAccessToken: 'other' } }),
    })
    expect(patch.status).toBe(403)
  }
  for (const who of [cookie, member.cookie]) {
    const list = await apiFetch('/api/storages', { cookie: who })
    expect(list.status).toBe(200)
    expect(await list.text()).not.toContain(secret)
  }
  for (const route of [
    'drive-authorizations',
    'drive-authorization-checks',
    'storage-folder-listings',
    'storage-tests',
  ]) {
    expect((await post(member.cookie, route, {})).status).toBe(403)
  }
})

it('[spec: cloud-drives/accounts] approves Guangya once for testing, folder selection and renewal', async () => {
  const { cookie } = await createAuthedUser('account', 'admin')
  const kind = 'guangya'
  const grants: string[] = []
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init)
    const url = new URL(request.url)
    if (url.pathname === '/v1/auth/device/code')
      return Response.json({
        device_code: 'hidden',
        verification_uri_complete: 'https://account.guangyapan.com/verify?code=123',
        expires_in: 180,
        interval: 3,
      })
    if (url.pathname === '/v1/auth/token') {
      const form = await request.json<{ grant_type: string }>()
      grants.push(form.grant_type)
      return Response.json({ access_token: secret, refresh_token: 'renew', expires_in: 3600 })
    }
    expect(url.hostname).toBe('api.guangyapan.com')
    expect(request.headers.get('Authorization')).toBe(`Bearer ${secret}`)
    return Response.json({ code: 0, data: { list: [{ fileId: 'media', fileName: 'Media', resType: 2 }], total: 1 } })
  })
  const start = await post(cookie, 'drive-authorizations', { kind, clientId: 'own-app' })
  expect(await start.clone().text()).not.toContain('hidden')
  const { scan } = await start.json<{ scan: string }>()
  const check = await post(cookie, 'drive-authorization-checks', { scan })
  expect(await check.clone().text()).not.toContain(secret)
  const { authorization } = await check.json<{ authorization: string }>()
  const draft = { kind, credentials: { authorization } }
  const test = await post(cookie, 'storage-tests', draft)
  expect(test.status, await test.clone().text()).toBe(200)
  expect(await (await post(cookie, 'storage-folder-listings', draft)).json()).toMatchObject({
    items: [{ name: 'Media', locator: 'Media' }],
  })
  const created = await post(cookie, 'storages', { ...draft, name: 'Drive' })
  const { id } = await created.json<{ id: string }>()
  expect(await (await apiFetch(`/api/storages/${id}/health`, { cookie })).json()).toMatchObject({ status: 'online' })
  expect(grants).toEqual(['urn:ietf:params:oauth:grant-type:device_code', 'refresh_token'])
})

function metadata(url: URL) {
  if (url.pathname.includes('/genre/')) return Response.json({ genres: [] })
  if (url.pathname === '/3/movie/550')
    return Response.json({
      id: 550,
      title: 'Fight Club',
      release_date: '1999-10-15',
      external_ids: { imdb_id: 'tt0137523' },
    })
  return new Response(null, { status: 404 })
}
async function expectFiled(cookie: string, storageId: string, sizeBytes = bytes.length) {
  const index = await apiFetch('/api/media-files?tmdbId=550&mediaType=movie', { cookie })
  expect(index.status).toBe(200)
  expect(await index.json()).toMatchObject({
    items: [{ storageId, objectKey: destination, sizeBytes, imdbId: 'tt0137523' }],
  })
}

function baidu(instant = false, substitute = false) {
  const entries = new Map<
    string,
    { path: string; fs_id: number; server_filename: string; size: number; isdir: number }
  >()
  const received: string[] = []
  let precreates = 0
  let redirects = false
  const client = async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init)
    const url = new URL(request.url)
    if (url.hostname === 'api.themoviedb.org') return metadata(url)
    const method = url.searchParams.get('method')
    if (url.hostname === 'media.baidupcs.com') {
      expect(request.headers.get('range')).toBe('bytes=0-4')
      expect(url.searchParams.has('access_token')).toBe(false)
      return new Response(bytes.slice(0, 5), {
        status: 206,
        headers: { 'Content-Range': 'bytes 0-4/12', 'Set-Cookie': secret },
      })
    }
    if (method === 'locateupload') {
      expect(url.hostname).toBe('d.pcs.baidu.com')
      expect(url.pathname).toBe('/rest/2.0/pcs/file')
      expect(request.method).toBe('GET')
      expect(url.searchParams.has('access_token')).toBe(false)
      expect(request.redirect).toBe('manual')
      return Response.json({ error_code: 0, servers: [{ server: 'https://upload.pcs.baidu.com' }] })
    }
    expect(url.searchParams.get('access_token')).toBe(secret)
    expect(request.redirect).toBe('manual')
    if (url.hostname === 'd.pcs.baidu.com' && request.method === 'HEAD')
      return new Response(null, { status: 302, headers: { Location: 'https://media.baidupcs.com/file' } })
    if (method === 'upload') {
      expect(url.origin + url.pathname).toBe('https://upload.pcs.baidu.com/rest/2.0/pcs/superfile2')
      expect(url.searchParams.get('uploadid')).toBe('session')
      const file = (await request.formData()).get('file') as File
      const content = await file.text()
      if (redirects)
        return new Response(secret, { status: 307, headers: { Location: `https://foreign.test/?${secret}` } })
      received.push(content)
      return Response.json({ md5: digest(content) })
    }
    expect(url.hostname).toBe('pan.baidu.com')
    const reply = (data: object) => Response.json({ errno: 0, ...data })
    if (method === 'list') {
      const parent = url.searchParams.get('dir')
      return reply({
        list: [...entries.values()]
          .filter((i) => (i.path.slice(0, i.path.lastIndexOf('/')) || '/') === parent)
          .map((i) => (substitute && !i.isdir ? { ...i, fs_id: 99 } : i)),
      })
    }
    if (method === 'filemetas')
      return reply({
        list: [{ fs_id: entries.get(`/${destination}`)!.fs_id, dlink: 'https://d.pcs.baidu.com/download' }],
      })
    const form = new URLSearchParams(new TextDecoder().decode(await request.arrayBuffer()))
    const path = form.get('path')!
    const size = Number(form.get('size'))
    const entry = {
      path,
      server_filename: path.split('/').at(-1)!,
      fs_id: entries.size + 100,
      isdir: Number(form.get('isdir')),
      size,
    }
    if (method === 'precreate') {
      precreates++
      expect(path).toBe(`/${destination}`)
      expect(form.get('slice-md5')).toBe(md5)
      if (instant) {
        entries.set(path, entry)
        return reply({ return_type: 2, info: entry })
      }
      return reply({ return_type: 1, uploadid: 'session', block_list: [size > blockSize ? 1 : 0] })
    }
    expect(method).toBe('create')
    if (!entry.isdir) expect(form.get('uploadid')).toBe('session')
    entries.set(path, entry)
    return reply(entry)
  }
  vi.stubGlobal('fetch', client)
  return {
    entries,
    received,
    precreates: () => precreates,
    redirect: (v: boolean) => {
      redirects = v
    },
  }
}

const proof = { md5, prefixMd5: md5, partMd5: [md5], partSizeBytes: blockSize }
it('[spec: cloud-drives/node, cloud-drives/relay, storages/credentials-never-shown] a normal node uploads a film, retrying a rejected part without leaking the account, then plays an archived range', async () => {
  const { root, auth, id, cookie, storageId, challenge, manifest } = await assigned('baidu')
  const logs = (['log', 'info', 'warn', 'error', 'debug'] as const).map((method) =>
    vi.spyOn(console, method).mockImplementation(() => {}),
  )
  const drive = baidu()
  expect(challenge).toEqual({ algorithms: ['md5', 'prefixMd5', 'partMd5'], partSizeBytes: blockSize })
  const session = await readSession(await manifest(proof))
  expect(session).toMatchObject({
    status: 'open',
    uploadMode: 'sequential',
    partCount: 1,
    uploadedParts: [],
    objectKey: destination,
  })
  const part = session.parts![0]
  const path = new URL(part.url).pathname
  expect(path).toBe(`${root}/uploads/${session.id}/parts/1`)
  expect(part.headers?.Authorization).toMatch(/^Bearer part_/u)
  const put = (url = path, body = bytes, headers = part.headers) =>
    apiFetch(url, {
      method: 'PUT',
      headers: { ...headers, 'Content-Type': 'application/octet-stream', 'Content-Length': String(body.length) },
      body,
    })
  for (const other of [
    path.replace(id, crypto.randomUUID()),
    path.replace(session.id, crypto.randomUUID()),
    `${path.slice(0, -1)}2`,
  ])
    expect((await put(other)).status).toBe(403)
  expect((await put(path, 'short')).status).toBe(403)
  expect((await put(path, bytes, auth)).status).toBe(401)
  expect((await put(`${path}?host=other`)).status).toBe(422)
  const complete = (etag: string) =>
    apiFetch(`${root}/uploads/${session.id}/completion`, {
      method: 'PUT',
      headers: auth,
      body: JSON.stringify({ parts: [{ partNumber: 1, etag }] }),
    })
  expect((await complete(md5)).status).toBe(409)
  drive.redirect(true)
  const refused = await put()
  expect(refused.status).toBe(502)
  const failure = await refused.text()
  expect(failure).not.toContain(secret)
  expect(failure).not.toContain('access_token')
  expect(refused.headers.has('location')).toBe(false)
  drive.redirect(false)
  const accepted = await put()
  expect(accepted.status, await accepted.clone().text()).toBe(204)
  expect(accepted.headers.get('etag')).toBe(`"${md5}"`)
  expect((await put()).status).toBe(409)
  expect(drive.received).toEqual([bytes])
  const resumed = await readSession(await manifest(proof))
  expect(resumed).toMatchObject({
    id: session.id,
    parts: [],
    uploadedParts: [{ partNumber: 1, etag: `"${md5}"` }],
  })
  expect((await complete('wrong')).status).toBe(409)
  const done = await complete(accepted.headers.get('etag')!)
  expect(done.status, await done.clone().text()).toBe(201)
  expect(await done.json()).toMatchObject({ status: 'completed', resultEtag: md5 })
  expect((await put()).status).toBe(409)
  expect(drive.precreates()).toBe(1)
  expect(await (await apiFetch(root, { cookie })).json()).toMatchObject({
    status: 'completed',
    result: { objectId: destination },
  })
  await expectFiled(cookie, storageId)
  const play = await apiFetch(`${root}/files/0/stream`, { cookie, headers: { Range: 'bytes=0-4' } })
  expect(play.status, await play.clone().text()).toBe(206)
  expect(await play.text()).toBe('hello')
  expect(play.headers.has('Set-Cookie')).toBe(false)
  const output = JSON.stringify(
    logs.flatMap((log) => log.mock.calls),
    (_, value) => (value instanceof Error ? value.stack : value),
  )
  expect(output).not.toContain(secret)
  expect(output).not.toContain('access_token')
})

it('[spec: cloud-drives/node] archives a rapid-upload hit without a grant or file bytes', async () => {
  const { manifest, root, cookie, storageId } = await assigned('baidu')
  const drive = baidu(true)
  const session = await readSession(await manifest(proof))
  expect(session).toMatchObject({ status: 'completed', parts: [], resultEtag: md5 })
  expect(drive.received).toEqual([])
  await expectFiled(cookie, storageId)
  expect(await (await apiFetch(root, { cookie })).json()).toMatchObject({ status: 'completed' })
})

it('[spec: cloud-drives/relay] issues grants only for missing pieces of a partially held file', async () => {
  const { manifest } = await assigned('baidu')
  const drive = baidu()
  const first = '0'.repeat(32)
  const session = await readSession(await manifest({ ...proof, partMd5: [first, md5] }, blockSize + bytes.length))
  expect(session.uploadedParts).toEqual([{ partNumber: 1, etag: `"${first}"` }])
  expect(session.parts?.map((part) => part.partNumber)).toEqual([2])
  expect(drive.received).toEqual([])
})

function tree() {
  const nodes = destination.split('/')
  const folders = nodes.slice(0, -1)
  const name = nodes.at(-1)!
  return { folders, name }
}

it('[spec: cloud-drives/node] relays only a bounded 115 range challenge and accepts the proof as a rapid hit', async () => {
  const { challenge, manifest } = await assigned('115')
  expect(challenge.algorithms).toEqual(['sha1', 'prefixSha1'])
  const { folders, name } = tree()
  let visible = false
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init)
    const url = new URL(request.url)
    if (url.hostname === 'api.themoviedb.org') return metadata(url)
    expect(request.headers.get('authorization')).toBe(`Bearer ${secret}`)
    if (url.pathname === '/open/ufile/files') {
      const i = Number(url.searchParams.get('cid'))
      const data =
        i < folders.length
          ? [{ fid: String(i + 1), fn: folders[i], fc: 0 }]
          : visible
            ? [{ fid: '44', fn: name, fc: 1, fs: bytes.length, pc: 'pc' }]
            : []
      return Response.json({ state: true, count: data.length, data })
    }
    expect(url.pathname).toBe('/open/upload/init')
    const form = await request.formData()
    if (!form.has('sign_val'))
      return Response.json({ state: true, data: { status: 7, sign_check: '1-4', sign_key: 'key' } })
    expect(form.get('sign_key')).toBe('key')
    expect(form.get('sign_val')).toBe(sha1('ello').toUpperCase())
    visible = true
    return Response.json({ state: true, data: { status: 2 } })
  })
  const hashes = { sha1: sha1(bytes), prefixSha1: sha1(bytes) }
  const verify = await manifest(hashes)
  expect(verify.status, await verify.clone().text()).toBe(409)
  expect(await verify.json()).toMatchObject({
    type: 'https://app.test/problems/upload-proof-required',
    proof: { path: 'fight-club.mkv', key: 'key', start: 1, end: 4 },
  })
  const upload = await readSession(await manifest({ ...hashes, proof: { key: 'key', sha1: sha1('ello') } }))
  expect(upload).toMatchObject({ status: 'completed', parts: [], resultEtag: hashes.sha1 })
})

it.each([
  'held',
  'new',
])('[spec: cloud-drives/node] archives a large %s file to Guangya from an older node that still sends a cid', async (content) => {
  const { challenge, manifest, auth, root, cookie, storageId } = await assigned('guangya')
  expect(challenge).toEqual({ algorithms: ['md5', 'gcid'] })
  const { folders, name } = tree()
  const sizeBytes = 2 * 1024 * 1024
  const gcid = 'b'.repeat(40)
  let visible = false
  const asked: unknown[] = []
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init)
    const url = new URL(request.url)
    if (url.hostname === 'api.themoviedb.org') return metadata(url)
    if (url.hostname === 'vip-lixian-04.guangyapan.com') {
      if (url.searchParams.has('uploads'))
        return new Response('<InitiateMultipartUploadResult><UploadId>up</UploadId></InitiateMultipartUploadResult>')
      visible = true
      return new Response('<CompleteMultipartUploadResult><ETag>"done"</ETag></CompleteMultipartUploadResult>')
    }
    expect(url.hostname).toBe('api.guangyapan.com')
    expect(request.headers.get('authorization')).toBe(`Bearer ${secret}`)
    const body = await request.json<{ parentId: string; res: unknown }>()
    if (url.pathname.endsWith('/get_file_list')) {
      const i = Number(body.parentId)
      const list =
        i < folders.length
          ? [{ resType: 2, fileId: String(i + 1), fileName: folders[i] }]
          : visible
            ? [{ resType: 1, fileId: '42', fileName: name, fileSize: sizeBytes, gcid: gcid.toUpperCase() }]
            : []
      return Response.json({ code: 0, msg: 'success', data: { list, total: list.length } })
    }
    if (url.pathname.endsWith('/get_info_by_task_id')) return Response.json({ code: 0, data: { fileId: '42' } })
    expect(url.pathname).toBe('/userres/v2/get_res_center_token')
    asked.push(body.res)
    if (content === 'held') {
      visible = true
      return Response.json({ code: 156, data: { taskId: 'task' } })
    }
    return Response.json({
      code: 0,
      data: {
        taskId: 'task',
        provider: 1,
        endPoint: 'guangyapan.com',
        bucketName: 'vip-lixian-04',
        objectPath: 'v/film',
        creds: { accessKeyID: 'key', secretAccessKey: 'private-key', sessionToken: 'ticket' },
      },
    })
  })
  const session = await readSession(await manifest({ md5, gcid, cid: 'c'.repeat(40) }, sizeBytes))
  expect(asked).toEqual([{ fileSize: sizeBytes, md5 }])
  if (content === 'held') expect(session).toMatchObject({ status: 'completed', parts: [], resultEtag: md5 })
  else {
    expect(session.parts?.map((part) => new URL(part.url).hostname)).toEqual(['vip-lixian-04.guangyapan.com'])
    const complete = await apiFetch(`${root}/uploads/${session.id}/completion`, {
      method: 'PUT',
      headers: auth,
      body: JSON.stringify({ parts: [{ partNumber: 1, etag: 'part' }] }),
    })
    expect(complete.status, await complete.clone().text()).toBe(201)
  }
  await expectFiled(cookie, storageId, sizeBytes)
})

it('[spec: cloud-drives/accounts] approves and refreshes a Baidu device without exposing either grant', async () => {
  const { cookie } = await createAuthedUser('device', 'admin')
  const seen: string[] = []
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init)
    const url = new URL(request.url)
    if (url.hostname === 'api.themoviedb.org') return metadata(url)
    if (url.hostname === 'pan.baidu.com') {
      expect(url.searchParams.get('access_token')).toBe('access-renewed')
      return Response.json({ errno: 0, list: [] })
    }
    expect(url.hostname).toBe('openapi.baidu.com')
    const body = await request.formData()
    if (url.pathname.endsWith('/device/code'))
      return Response.json({
        user_code: 'user',
        device_code: 'private-code',
        verification_url: 'https://openapi.baidu.com/device',
        expires_in: 600,
      })
    const grant = String(body.get('grant_type'))
    seen.push(grant)
    expect(body.get('client_secret')).toBe(secret)
    if (grant === 'refresh_token') expect(body.get('refresh_token')).toBe('private-refresh')
    return Response.json({
      access_token: grant === 'device_token' ? 'private-access' : 'access-renewed',
      refresh_token: 'private-refresh',
      expires_in: 7200,
    })
  })
  const begin = await post(cookie, 'drive-authorizations', {
    kind: 'baidu',
    clientId: 'abc',
    clientSecret: secret,
  })
  expect(begin.status, await begin.clone().text()).toBe(201)
  const device = await begin.json<{ scan: string; userCode: string }>()
  expect(device.userCode).toBe('user')
  expect(JSON.stringify(device)).not.toContain('private-')
  const result = await post(cookie, 'drive-authorization-checks', { scan: device.scan })
  const approval = await result.json<{ status: string; authorization: string }>()
  expect(approval.status).toBe('authorized')
  expect(JSON.stringify(approval)).not.toContain('private-')
  const credentials = { authorization: approval.authorization }
  const wrong = await post(cookie, 'storages', { kind: '115', name: 'Wrong', credentials })
  expect(wrong.status).toBe(409)
  const created = await post(cookie, 'storages', { kind: 'baidu', name: 'Baidu', credentials })
  expect(created.status, await created.clone().text()).toBe(201)
  const { id } = await created.json<{ id: string }>()
  const health = await apiFetch(`/api/storages/${id}/health`, { cookie })
  expect(await health.json()).toMatchObject({ status: 'online' })
  expect(seen).toEqual(['device_token', 'refresh_token'])
})

async function expectUnfiled(cookie: string, root: string) {
  const index = await apiFetch('/api/media-files?tmdbId=550&mediaType=movie', { cookie })
  expect(await index.json()).toMatchObject({ items: [] })
  expect(await (await apiFetch(root, { cookie })).json()).not.toMatchObject({ status: 'completed' })
}

it.each([
  true,
  false,
])('[spec: cloud-drives/node] refuses a same-sized replacement after Baidu confirms a different file (instant %s)', async (instant) => {
  const { manifest, cookie, root, auth } = await assigned('baidu')
  baidu(instant, true)
  let response = await manifest(proof)
  if (!instant) {
    const session = await readSession(response)
    const grant = session.parts![0]
    const part = await apiFetch(new URL(grant.url).pathname, {
      method: 'PUT',
      headers: { ...grant.headers, 'Content-Length': String(bytes.length) },
      body: bytes,
    })
    expect(part.status).toBe(204)
    response = await apiFetch(`${root}/uploads/${session.id}/completion`, {
      method: 'PUT',
      headers: auth,
      body: JSON.stringify({ parts: [{ partNumber: 1, etag: part.headers.get('etag') }] }),
    })
  }
  expect(response.status, await response.clone().text()).toBe(502)
  await expectUnfiled(cookie, root)
})

it.each([
  [99, md5],
  [42, digest('wrong bytes!')],
  [42, md5],
] as const)('[spec: cloud-drives/node] reconciles the 123 Pan reuse receipt and MD5 against the listed file (%s, %s)', async (fileId, etag) => {
  const { manifest, cookie, root } = await assigned('123pan')
  const { folders, name } = tree()
  let created = false
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(new Request(input, init).url)
    if (url.hostname === 'api.themoviedb.org') return metadata(url)
    if (url.pathname.endsWith('/upload/v1/file/create')) {
      created = true
      return Response.json({ code: 0, data: { reuse: true, fileID: 42 } })
    }
    expect(url.pathname).toContain('/api/v2/file/list')
    const parent = Number(url.searchParams.get('parentFileId'))
    const fileList =
      parent < folders.length
        ? [{ type: 1, trashed: 0, filename: folders[parent], fileId: parent + 1 }]
        : created
          ? [{ type: 0, trashed: 0, filename: name, size: bytes.length, fileId, etag }]
          : []
    return Response.json({ code: 0, data: { fileList, lastFileId: -1 } })
  })
  const response = await manifest({ md5 })
  expect(created).toBe(true)
  if (fileId === 42 && etag === md5) {
    expect(await readSession(response)).toMatchObject({ status: 'completed', resultEtag: md5, parts: [] })
  } else {
    expect(response.status, await response.clone().text()).toBe(502)
    await expectUnfiled(cookie, root)
  }
})

it('[spec: cloud-drives/accounts] exchanges a Mobile application grant without disclosing the app secret or login token', async () => {
  const { cookie } = await createAuthedUser('mobile', 'admin')
  const app = { kind: 'mobile', clientId: 'partner', appKey: 'public-key', clientSecret: 'private-secret' }
  const start = await post(cookie, 'drive-authorizations', app)
  expect(start.status, await start.clone().text()).toBe(201)
  const { scan, verificationUrl } = await start.json<{ scan: string; verificationUrl: string }>()
  const params = new URLSearchParams(new URL(verificationUrl).hash.split('?')[1])
  expect(verificationUrl).not.toContain(app.clientSecret)
  expect(params.get('redirectUrl')).toMatch(/\/admin\/storages$/u)
  const calls: string[] = []
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input, init)
    const url = new URL(req.url)
    expect(url.hostname).toBe('miniapp.yun.139.com')
    calls.push(url.pathname)
    if (url.pathname.endsWith('/accessToken1')) {
      expect(await req.json()).toEqual({ uuid: params.get('uuid') })
      return Response.json({ code: 0, data: { accesstoken: secret, expiresIn: 720 } })
    }
    expect(req.headers.get('deviceid')).toBe(params.get('deviceId'))
    expect(req.headers.get('secretkey')).toBe(app.clientSecret)
    expect(req.headers.get('accesstoken')).toBe(secret)
    if (url.pathname.endsWith('/getAppFileId'))
      return Response.json({ code: 0, data: { exist: true, appFileId: 'app-root' } })
    expect(await req.text()).toContain('<catalogID>app-root</catalogID>')
    return new Response('<result resultCode="0"><getDiskResult><nodeCount>0</nodeCount></getDiskResult></result>')
  })
  const approved = await post(cookie, 'drive-authorization-checks', { scan })
  expect(await approved.clone().text()).not.toContain(secret)
  const { authorization } = await approved.json<{ authorization: string }>()
  const saved = await post(cookie, 'storages', { kind: app.kind, name: 'Mobile', credentials: { authorization } })
  expect(saved.status, await saved.clone().text()).toBe(201)
  const { id } = await saved.json<{ id: string }>()
  expect(await (await apiFetch(`/api/storages/${id}/health`, { cookie })).json()).toMatchObject({ status: 'online' })
  expect(calls).toEqual([
    '/open-mpplatform/oauth2/accessToken1',
    '/richlifeApp/devapp/getAppFileId',
    '/richlifeApp/devapp/getdisk',
  ])
})

it('[spec: cloud-drives/node] archives a Mobile file using a task-bound POST with no account headers', async () => {
  const { challenge, manifest, auth, root, cookie, storageId } = await assigned('mobile')
  expect(challenge.algorithms).toEqual(['md5', 'sha256'])
  const { folders, name } = tree()
  let visible = false
  const target = 'https://upload.yun.139.com/storageWeb/servlet/pcUploadFile?code=task'
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init)
    const url = new URL(request.url)
    if (url.hostname === 'api.themoviedb.org') return metadata(url)
    const body = new TextDecoder().decode(await request.arrayBuffer())
    if (url.href === target) {
      expect(request.method).toBe('POST')
      expect(request.headers.get('Range')).toBe('bytes=0-11')
      expect(request.headers.get('rangeType')).toBe('2')
      expect(request.headers.get('uploadtaskID')).toBe('task')
      expect(body).toBe(bytes)
      visible = true
      return new Response('<result><resultCode>0</resultCode></result>')
    }
    expect(url.hostname).toBe('miniapp.yun.139.com')
    expect(request.headers.get('accesstoken')).toBe(secret)
    const reply = (text: string) => new Response(`<result resultCode="0">${text}</result>`)
    if (url.pathname.endsWith('/getAppFileId')) return Response.json({ code: 0, data: { exist: true, appFileId: '0' } })
    if (url.pathname.endsWith('/pcUploadFileRequest')) {
      expect(body).toContain(`<digest>${md5.toUpperCase()}</digest>`)
      return reply(
        `<uploadResult><uploadTaskID>task</uploadTaskID><redirectionUrl>${target}</redirectionUrl><newContentIDList><newContent><contentID>42</contentID><contentName>${name}</contentName><isNeedUpload>1</isNeedUpload></newContent></newContentIDList></uploadResult>`,
      )
    }
    expect(url.pathname).toContain('/getdisk')
    const i = Number(body.match(/<catalogID>(\d+)</u)?.[1])
    const list =
      i < folders.length
        ? `<catalogList><catalogInfo><catalogID>${i + 1}</catalogID><catalogName>${folders[i]}</catalogName></catalogInfo></catalogList>`
        : visible
          ? `<contentList><contentInfo><contentID>42</contentID><contentName>${name}</contentName><contentSize>${bytes.length}</contentSize><digest>${md5}</digest></contentInfo></contentList>`
          : ''
    return reply(`<getDiskResult><nodeCount>${list ? 1 : 0}</nodeCount>${list}</getDiskResult>`)
  })
  const session = await readSession(await manifest({ md5, sha256: sha256(bytes) }))
  expect(JSON.stringify(session)).not.toContain('private-')
  const part = session.parts![0]
  expect(part).toMatchObject({ method: 'POST', url: target, responseCheck: 'xml-result-code' })
  await fetch(part.url, { method: part.method, headers: part.headers, body: bytes })
  const complete = await apiFetch(`${root}/uploads/${session.id}/completion`, {
    method: 'PUT',
    headers: auth,
    body: JSON.stringify({ parts: [{ partNumber: 1, etag: 'part-1-12' }] }),
  })
  expect(complete.status, await complete.clone().text()).toBe(201)
  await expectFiled(cookie, storageId)
})

it.each([
  [true, false],
  [false, false],
  [true, true],
  [false, true],
])('[spec: cloud-drives/node] uses one Quark grant from approval through upload (instant=%s, OpenList=%s)', async (instant, openList) => {
  const { manifest, auth, root } = await assigned('quark', openList)
  const { folders, name } = tree()
  let saved = false
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init),
      url = new URL(request.url)
    if (url.hostname === 'api.themoviedb.org') return metadata(url)
    expect(url.hostname).toBe('open-api-drive.quark.cn')
    expect(url.searchParams.get('access_token')).toBe(secret)
    const data = await request.json<{ parent_fid: string; proof_code1: string; proof_code2: string }>()
    const reply = (data: object) => Response.json({ status: 0, errno: 0, data })
    if (url.pathname.endsWith('/list')) {
      const i = Number(data.parent_fid)
      return reply({
        last_page: true,
        file_list:
          i < folders.length
            ? [{ fid: String(i + 1), filename: folders[i], file_type: '0' }]
            : saved
              ? [{ fid: 'film', filename: name, size: bytes.length, file_type: '1', md5 }]
              : [],
      })
    }
    if (url.pathname.endsWith('/upload_pre')) {
      expect(data).toMatchObject({ md5, sha1: sha1(bytes), proof_version: 'v1' })
      expect(data).toMatchObject(openList ? { same_path_reuse: true } : { agent_id: 'airtrove' })
      saved = instant
      return reply(
        instant ? { finish: true, fid: 'film' } : { finish: false, task_id: 'private-task', part_size: blockSize },
      )
    }
    if (url.pathname.endsWith('/get_upload_urls'))
      return reply({
        common_headers: { 'X-Oss-Date': 'date', 'X-Oss-Content-Sha256': 'UNSIGNED-PAYLOAD' },
        upload_urls: [
          {
            part_number: 1,
            upload_url: 'https://upload.pds.quark.cn/part',
            signature_info: { signature: 'OSS4-HMAC-SHA256 signed' },
          },
        ],
      })
    expect(url.pathname).toBe('/open/v1/file/upload_finish')
    saved = true
    return reply({ finish: true, fid: 'film' })
  })
  const hashes = { md5, sha1: sha1(bytes) }
  const verify = await manifest(hashes)
  expect(verify.status, await verify.clone().text()).toBe(409)
  const { proof } = await verify.json<{ proof: { start: number; secondStart: number; key: string } }>()
  const codes = [proof.start, proof.secondStart].map((start) => btoa(bytes.slice(start, start + 8)))
  const upload = await readSession(await manifest({ ...hashes, proof: { key: proof.key, codes } }))
  expect(JSON.stringify(upload)).not.toContain('private-')
  if (instant) {
    expect(upload.status).toBe('completed')
    return
  }
  expect(upload.parts?.[0]).toMatchObject({
    url: 'https://upload.pds.quark.cn/part',
    method: 'PUT',
    headers: { Authorization: 'OSS4-HMAC-SHA256 signed' },
  })
  const complete = await apiFetch(`${root}/uploads/${upload.id}/completion`, {
    method: 'PUT',
    headers: auth,
    body: JSON.stringify({ parts: [{ partNumber: 1, etag: md5 }] }),
  })
  expect(complete.status, await complete.clone().text()).toBe(201)
  expect(await complete.json()).toMatchObject({ status: 'completed', objectKey: destination, resultEtag: md5 })
})

it('[spec: cloud-drives/accounts] syncs whitelisted CookieCloud sessions encrypted and connects Quark, UC and Tianyi without raw cookies', async () => {
  const { cookie } = await createAuthedUser('cookie-cloud-admin', 'admin')
  await seedProLicense()
  const uuid = 'cc-test-uuid'
  const password = 'cc-secret-password'
  const baseKey = Buffer.from(
    createHash('md5').update(`${uuid}-${password}`, 'utf8').digest('hex').slice(0, 16),
    'utf8',
  )
  const cipher = createCipheriv('aes-128-cbc', baseKey, Buffer.alloc(16, 0))
  const payload = {
    cookie_data: {
      'github.com': [{ name: 'user_session', value: 'unrelated-github-secret', domain: '.github.com' }],
      'pan.quark.cn': [{ name: '__pus', value: 'quark-secret', domain: '.quark.cn' }],
      'drive.uc.cn': [{ name: '__pus', value: 'uc-secret', domain: '.uc.cn' }],
      'cloud.189.cn': [{ name: 'COOKIE_LOGIN_USER', value: 'tianyi-secret', domain: '.cloud.189.cn' }],
    },
  }
  const encrypted = Buffer.concat([
    cipher.update(Buffer.from(JSON.stringify(payload), 'utf8')),
    cipher.final(),
  ]).toString('base64')
  vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
    const url = new URL(input instanceof Request ? input.url : String(input))
    if (url.hostname === 'cc.example.test') {
      expect(url.pathname).toBe(`/get/${uuid}`)
      expect(url.href).not.toContain(password)
      return Response.json({ encrypted, crypto_type: 'aes-128-cbc-fixed' })
    }
    if (url.hostname === 'drive-pc.quark.cn' || url.hostname === 'pc-api.uc.cn') {
      return Response.json({ status: 200, code: 0, data: { list: [] }, metadata: { _total: 0 } })
    }
    if (url.hostname === 'cloud.189.cn') {
      return Response.json({ res_code: 0, fileListAO: { count: 0, fileList: [], folderList: [] } })
    }
    throw new Error(`Unexpected upstream call: ${url.href}`)
  })

  const synced = await apiFetch('/api/cookie-cloud', {
    cookie,
    method: 'PUT',
    body: JSON.stringify({ endpoint: 'https://cc.example.test', uuid, password }),
  })
  expect(synced.status, await synced.clone().text()).toBe(200)
  const summary = await synced.json<{ configured: boolean; drives: string[] }>()
  expect(summary.configured).toBe(true)
  expect(summary.drives).toEqual(['quark', 'uc', 'tianyi'])
  expect(JSON.stringify(summary)).not.toContain(password)
  expect(JSON.stringify(summary)).not.toContain('quark-secret')

  const settingsRows = (await env.DB.prepare('SELECT key, value, value_encrypted FROM site_settings').all()).results
  expect(JSON.stringify(settingsRows)).not.toContain('unrelated-github-secret')
  expect(JSON.stringify(settingsRows)).not.toContain('quark-secret')

  for (const kind of ['quark', 'uc', 'tianyi'] as const) {
    const tested = await post(cookie, 'storage-tests', { kind, credentials: { cookieCloud: true } })
    expect(tested.status, `${kind}: ${await tested.clone().text()}`).toBe(200)
    const created = await post(cookie, 'storages', {
      name: `Drive ${kind}`,
      kind,
      credentials: { cookieCloud: true },
    })
    expect(created.status, `${kind}: ${await created.clone().text()}`).toBe(201)
  }

  const removed = await apiFetch('/api/cookie-cloud', { cookie, method: 'DELETE' })
  expect(removed.status).toBe(204)
  const after = await apiFetch('/api/cookie-cloud', { cookie })
  expect(await after.json()).toEqual({ configured: false, endpoint: null, uuid: null, syncedAt: null, drives: [] })
})

it('[spec: cloud-drives/hls-parts-need-access] streams a film Quark offers only as HLS through Airtrove, to those who may play it', async () => {
  const storageId = crypto.randomUUID()
  const sealed = await encryptConnectorPayload(env.connectorCredentialsSecret, { driveSession: '__pus=quark-secret' })
  await env.DB.prepare(
    `INSERT INTO storages
       (id, name, kind, endpoint, bucket, region, prefix, capacity_bytes, credentials_encrypted, options_json,
        is_default, is_enabled, health_status, health_message, health_checked_at, failed_check_count,
        is_failure_alerted, created_at, updated_at, deleted_at)
     VALUES (?, 'Quark', 'quark', 'https://pan.quark.cn', '', 'auto', NULL, NULL, ?, '{}', 0, 1, 'online',
             NULL, NULL, 0, 0, ?, ?, NULL)`,
  )
    .bind(storageId, sealed, Date.now(), Date.now())
    .run()
  const film = await fileVideo({
    storageId,
    tmdbId: 872585,
    mediaType: 'movie',
    fileName: 'Oppenheimer (2023).mp4',
    objectKey: 'Oppenheimer (2023).mp4',
  })
  const { cookie } = await createAuthedUser('hls-member', 'user')
  const upstream: Request[] = []
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init)
    upstream.push(request)
    const url = new URL(request.url)
    if (url.pathname === '/1/clouddrive/file/sort') {
      const list = [{ fid: 'film', file_name: 'Oppenheimer (2023).mp4', file: true, size: 4_700_000_000 }]
      return Response.json({ status: 200, code: 0, data: { list }, metadata: { _total: 1, _page: 1, _size: 100 } })
    }
    if (url.pathname === '/1/clouddrive/file/v2/play') {
      const url = 'https://video-play-p-zb.pds.quark.cn/film/media.m3u8?auth_key=one'
      return Response.json({ status: 200, code: 0, data: { video_list: [{ resolution: 'low', video_info: { url } }] } })
    }
    if (url.pathname === '/film/media.m3u8')
      return new Response('#EXTM3U\n#EXTINF:6.0,\nseg-0.ts?auth_key=one\n#EXT-X-ENDLIST')
    if (url.pathname === '/film/seg-0.ts') return new Response('segment', { headers: { 'Content-Type': 'video/mp2t' } })
    throw new Error(`Unexpected upstream call: ${url.href}`)
  })

  expect((await apiFetch(`/api/media-files/${film.id}/stream`)).status).toBe(401)
  expect((await apiFetch(`/api/media-files/${film.id}/stream/hls/0`)).status).toBe(401)
  expect((await apiFetch('/api/play-addresses/not-a-ticket/hls/0')).status).toBe(404)
  expect(upstream).toEqual([])

  const playlist = await apiFetch(`/api/media-files/${film.id}/stream`, { cookie })
  expect(playlist.status).toBe(200)
  expect(playlist.headers.get('Content-Type')).toBe('application/vnd.apple.mpegurl')
  expect(await playlist.text()).toBe(`#EXTM3U\n#EXTINF:6.0,\n/api/media-files/${film.id}/stream/hls/0\n#EXT-X-ENDLIST`)
  const segment = await apiFetch(`/api/media-files/${film.id}/stream/hls/0`, { cookie })
  expect(segment.status).toBe(200)
  expect(segment.headers.get('Content-Type')).toBe('video/mp2t')
  expect(await segment.text()).toBe('segment')
  expect(upstream.at(-1)?.url).toBe('https://video-play-p-zb.pds.quark.cn/film/seg-0.ts?auth_key=one')
  expect(upstream.at(-1)?.headers.get('Cookie')).toContain('__pus=quark-secret')

  const created = await apiFetch(`/api/media-files/${film.id}/play-addresses`, { cookie, method: 'POST' })
  const ticket = new URL(((await created.json()) as { url: string }).url).pathname.split('/')[3]
  const external = await apiFetch(`/api/play-addresses/${ticket}/Oppenheimer%20(2023).mp4`)
  expect(await external.text()).toContain(`/api/play-addresses/${ticket}/hls/0`)
  expect(await (await apiFetch(`/api/play-addresses/${ticket}/hls/0`)).text()).toBe('segment')
})

it('[spec: cloud-drives/playback-line-sample] times a line with the largest film and leaves the line of the drive alone', async () => {
  const { cookie } = await createAuthedUser('line-admin', 'admin')
  const created = await post(cookie, 'storages', {
    kind: 'pikpak',
    name: 'PikPak',
    credentials: { personalAccessToken: secret },
  })
  const storage = (await created.json()) as { id: string }
  const sample = (route: string, as = cookie) =>
    apiFetch(`/api/storages/${storage.id}/playback-sample?route=${route}`, { cookie: as, redirect: 'manual' })
  expect((await sample('airtrove')).status).toBe(404)
  for (const [tmdbId, name, sizeBytes] of [
    [550, 'Small.mkv', 10],
    [872585, 'Large.mkv', 4_700_000_000],
  ] as const)
    await fileVideo({ storageId: storage.id, tmdbId, mediaType: 'movie', fileName: name, objectKey: name, sizeBytes })
  const link = 'https://dl.mypikpak.com/large?sign=one'
  const reads: Request[] = []
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init)
    const url = new URL(request.url)
    if (url.pathname === '/drive/v1/files')
      return Response.json({ files: [{ id: 'large', name: 'Large.mkv', kind: 'drive#file', size: '4700000000' }] })
    if (url.pathname === '/drive/v1/files/large') return Response.json({ id: 'large', web_content_link: link })
    reads.push(request)
    return new Response('film', { status: 206, headers: { 'Content-Range': 'bytes 0-3/4700000000' } })
  })

  const through = await sample('airtrove')
  expect(through.status, await through.clone().text()).toBe(206)
  expect(await through.text()).toBe('film')
  expect(reads.map((read) => [read.url, read.headers.get('Range')])).toEqual([[link, 'bytes=0-33554431']])
  const direct = await sample('direct')
  expect(direct.status).toBe(302)
  expect(direct.headers.get('Location')).toBe(link)
  const kept = (await (await apiFetch(`/api/storages/${storage.id}`, { cookie })).json()) as { playbackRoute: string }
  expect(kept.playbackRoute).toBe('airtrove')
  const member = await createAuthedUser('line-member', 'user')
  expect((await sample('airtrove', member.cookie)).status).toBe(403)
})

it('[spec: cloud-drives/uc-playback-refused] refuses to stream what a free UC account hands out in place of the film', async () => {
  const storageId = crypto.randomUUID()
  const sealed = await encryptConnectorPayload(env.connectorCredentialsSecret, {
    driveSession: '__uid=private; __puus=old',
  })
  await env.DB.prepare(
    `INSERT INTO storages
       (id, name, kind, endpoint, bucket, region, prefix, capacity_bytes, credentials_encrypted, options_json,
        is_default, is_enabled, health_status, health_message, health_checked_at, failed_check_count,
        is_failure_alerted, created_at, updated_at, deleted_at)
     VALUES (?, 'UC', 'uc', 'https://drive.uc.cn', '', 'auto', NULL, NULL, ?, '{}', 0, 1, 'online',
             NULL, NULL, 0, 0, ?, ?, NULL)`,
  )
    .bind(storageId, sealed, Date.now(), Date.now())
    .run()
  const film = await fileVideo({
    storageId,
    tmdbId: 872585,
    mediaType: 'movie',
    fileName: 'Oppenheimer (2023).mp4',
    objectKey: 'Oppenheimer (2023).mp4',
    sizeBytes: 100,
  })
  const { cookie } = await createAuthedUser('uc-refused', 'user')
  let offersTranscode = false
  const upstream: Request[] = []
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init)
    upstream.push(request)
    const url = new URL(request.url)
    if (url.pathname === '/1/clouddrive/file/sort') {
      const list = [{ fid: 'film', file_name: 'Oppenheimer (2023).mp4', file: true, size: 100 }]
      return Response.json({ status: 200, code: 0, data: { list }, metadata: { _total: 1, _page: 1, _size: 100 } })
    }
    if (url.pathname === '/1/clouddrive/file/download') {
      return Response.json({
        status: 200,
        code: 0,
        data: [{ fid: 'film', download_url: 'https://dl.uc.cn/film.mp4?ticket=one' }],
      })
    }
    if (url.pathname === '/film.mp4') {
      return new Response('UC advert clip', {
        status: 206,
        headers: { 'Content-Range': 'bytes 0-999/15340287', 'Content-Type': 'video/mp4' },
      })
    }
    if (url.pathname === '/1/clouddrive/file/v2/play') {
      if (!offersTranscode) {
        return new Response(JSON.stringify({ status: 400, code: 21002, message: 'video is transcoding [转码中]' }), {
          status: 400,
        })
      }
      return Response.json({
        status: 200,
        code: 0,
        data: {
          video_list: [
            {
              resolution: 'low',
              video_info: { url: 'https://video-play-c-zb.pds.uc.cn/film/media.m3u8?auth_key=one' },
            },
          ],
        },
      })
    }
    if (url.pathname === '/film/media.m3u8') {
      return new Response('#EXTM3U\n#EXTINF:6.0,\nseg-0.ts?auth_key=one\n#EXT-X-ENDLIST')
    }
    if (url.pathname === '/film/seg-0.ts') {
      return new Response('segment', { headers: { 'Content-Type': 'video/mp2t' } })
    }
    throw new Error(`Unexpected upstream call: ${url.href}`)
  })
  const refusedMessage =
    "This UC account can't play this file outside UC. UC may still be preparing a version that can: try again in a few minutes."

  const refused = await apiFetch(`/api/media-files/${film.id}/stream`, { cookie })
  expect(refused.status).toBe(409)
  expect(refused.headers.get('Content-Type')).toBe('application/problem+json')
  const refusedText = await refused.text()
  expect(refusedText).not.toContain('UC advert clip')
  expect(JSON.parse(refusedText)).toMatchObject({
    type: expect.stringMatching(/\/problems\/uc-playback-refused$/u),
    detail: refusedMessage,
  })

  const head = await apiFetch(`/api/media-files/${film.id}/stream`, { cookie, method: 'HEAD' })
  expect(head.status).toBe(409)

  const created = await apiFetch(`/api/media-files/${film.id}/play-addresses`, { cookie, method: 'POST' })
  expect(created.status).toBe(201)
  const address = (await created.json()) as { url: string }
  const playAddress = await apiFetch(new URL(address.url).pathname)
  expect(playAddress.status).toBe(409)
  expect(await playAddress.json()).toMatchObject({
    type: expect.stringMatching(/\/problems\/uc-playback-refused$/u),
  })

  offersTranscode = true
  const playlist = await apiFetch(`/api/media-files/${film.id}/stream`, { cookie })
  expect(playlist.status).toBe(200)
  expect(playlist.headers.get('Content-Type')).toBe('application/vnd.apple.mpegurl')
  const playlistText = await playlist.text()
  expect(playlistText).toBe(`#EXTM3U\n#EXTINF:6.0,\n/api/media-files/${film.id}/stream/hls/0\n#EXT-X-ENDLIST`)
  expect(playlistText).not.toContain('uc.cn')

  const segment = await apiFetch(`/api/media-files/${film.id}/stream/hls/0`, { cookie })
  expect(segment.status).toBe(200)
  expect(segment.headers.get('Content-Type')).toBe('video/mp2t')
  const segmentText = await segment.text()
  expect(segmentText).toBe('segment')
  expect(segmentText).not.toContain('uc.cn')
  expect(upstream.at(-1)?.url).toBe('https://video-play-c-zb.pds.uc.cn/film/seg-0.ts?auth_key=one')
  expect(upstream.at(-1)?.headers.get('Cookie')).toContain('__uid=private')
})
