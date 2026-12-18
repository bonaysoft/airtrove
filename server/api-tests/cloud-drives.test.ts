import { env } from 'cloudflare:test'
import { createHash } from 'node:crypto'
import type { DownloadUploadSession } from '@shared/types/acquisition'
import { DRIVE_ORIGINS, SESSION_DRIVE_KINDS } from '@shared/types/storage'
import { afterEach, expect, it, vi } from 'vitest'
import { connectNode } from './node-session'
import { seedProLicense } from './pro-license'
import { apiFetch, createAuthedUser, nextWsMessage, torrentRef } from './storage-node'

const secret = 'private-access-token'
const bytes = 'hello world!'
const digest = (value: string) => createHash('md5').update(value).digest('hex')
const sha1 = (value: string) => createHash('sha1').update(value).digest('hex')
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

async function assigned(kind: 'baidu' | '115' | 'quark' | '123pan') {
  const { cookie, userId } = await createAuthedUser('node-drive', 'admin')
  const source = await post(cookie, 'media-sources', {
    description: 'TMDB',
    kind: 'tmdb',
    connection: 'direct',
    credentials: { apiKey: 'tmdb-token' },
    options: { language: 'en-US' },
    enabled: true,
  })
  expect(source.status, await source.clone().text()).toBe(201)
  const created = await post(cookie, 'storages', {
    kind,
    name: 'Media drive',
    prefix: 'Media',
    credentials: { driveSession: kind === 'quark' ? `sid=${secret}` : secret },
  })
  expect(created.status, await created.clone().text()).toBe(201)
  const storage = await created.json<{ id: string }>()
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
  return { cookie, root, auth, id, storageId: storage.id, challenge: challenge.challenge, manifest }
}

async function readSession(request: Response) {
  const text = await request.text()
  expect(request.status, text).toBe(200)
  expect(text).not.toContain(secret)
  expect(text).not.toContain('providerUploadId')
  return (JSON.parse(text) as { files: { upload: DownloadUploadSession }[] }).files[0].upload
}

it('[spec: cloud-drives/accounts, storages/credentials-never-shown] stores every new kind in D1 and keeps credentials out of all storage responses', async () => {
  await seedProLicense()
  const { cookie } = await createAuthedUser('owner', 'admin')
  const member = await createAuthedUser('member', 'user')
  for (const kind of SESSION_DRIVE_KINDS) {
    const create = await post(cookie, 'storages', {
      name: `Drive ${kind}`,
      kind,
      endpoint: 'https://other.test',
      credentials: { driveSession: secret },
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
      body: JSON.stringify({ credentials: { driveSession: 'other' } }),
    })
    expect(patch.status).toBe(403)
  }
  for (const who of [cookie, member.cookie]) {
    const list = await apiFetch('/api/storages', { cookie: who })
    expect(list.status).toBe(200)
    expect(await list.text()).not.toContain(secret)
  }
  for (const route of ['drive-authorizations', 'drive-authorization-checks', 'folder-listings', 'test']) {
    expect((await post(member.cookie, `storages/${route}`, {})).status).toBe(403)
  }
})

it('[spec: cloud-drives/accounts] probes the draft, lists folders and renews an expired Quark session', async () => {
  const { cookie } = await createAuthedUser('account', 'admin')
  const credentials = { driveSession: `sid=${secret}` }
  let accepted = credentials.driveSession
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init)
    expect(new URL(request.url).hostname).toBe('drive-pc.quark.cn')
    if (request.headers.get('cookie') !== accepted) return new Response(secret, { status: 401 })
    return Response.json({
      status: 200,
      code: 0,
      data: { list: [{ fid: 'media', file_name: 'Media', dir: true }] },
      metadata: { _total: 1 },
    })
  })
  const draft = { kind: 'quark', credentials }
  const test = await post(cookie, 'storages/test', draft)
  expect(test.status, await test.clone().text()).toBe(200)
  const listing = await post(cookie, 'storages/folder-listings', draft)
  expect(await listing.json()).toMatchObject({ items: [{ name: 'Media', locator: 'Media' }] })
  const created = await post(cookie, 'storages', { ...draft, name: 'Drive', prefix: 'Media' })
  const path = `/api/storages/${(await created.json<{ id: string }>()).id}`
  accepted = 'sid=renewed'
  const expired = await apiFetch(`${path}/health`, { cookie })
  const health = await expired.text()
  expect(health).not.toContain(secret)
  expect(JSON.parse(health)).toMatchObject({ status: 'offline' })
  const updated = await apiFetch(path, {
    cookie,
    method: 'PATCH',
    headers: { 'If-Match': created.headers.get('etag')!, 'Content-Type': 'application/merge-patch+json' },
    body: JSON.stringify({ credentials: { driveSession: accepted } }),
  })
  expect(updated.status, await updated.clone().text()).toBe(200)
  expect(await updated.text()).not.toContain(accepted)
  expect(await (await apiFetch(`${path}/health`, { cookie })).json()).toMatchObject({ status: 'online' })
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
async function expectFiled(cookie: string, storageId: string) {
  const index = await apiFetch('/api/media-files?tmdbId=550&mediaType=movie', { cookie })
  expect(index.status).toBe(200)
  expect(await index.json()).toMatchObject({
    items: [{ storageId, objectKey: destination, sizeBytes: bytes.length, imdbId: 'tt0137523' }],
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
    expect(url.searchParams.get('access_token')).toBe(secret)
    expect(request.redirect).toBe('manual')
    if (url.hostname === 'd.pcs.baidu.com' && request.method === 'HEAD')
      return new Response(null, { status: 302, headers: { Location: 'https://media.baidupcs.com/file' } })
    if (method === 'upload') {
      expect(url.origin + url.pathname).toBe('https://d.pcs.baidu.com/rest/2.0/pcs/superfile2')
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

it('[spec: cloud-drives/node] sends the node a single Quark OSS part, keeping the web session and signing context in the instance', async () => {
  const { challenge, manifest, auth, root } = await assigned('quark')
  const { folders, name } = tree()
  expect(challenge.algorithms).toEqual(['md5', 'sha1'])
  let finalized = false
  const uploads: string[] = []
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init)
    const url = new URL(request.url)
    if (url.hostname === 'api.themoviedb.org') return metadata(url)
    if (url.hostname === 'upload.pds.quark.cn') {
      expect(request.headers.get('cookie')).toBeNull()
      expect(request.headers.get('authorization')).toBe('OSS key:signed')
      if (request.method === 'PUT') {
        uploads.push(new TextDecoder().decode(await request.arrayBuffer()))
        return new Response(null, { headers: { ETag: `"${md5}"` } })
      }
      expect(request.method).toBe('POST')
      expect(new TextDecoder().decode(await request.arrayBuffer())).toContain(md5)
      return new Response('<CompleteMultipartUploadResult/>')
    }
    expect(url.hostname).toBe('drive-pc.quark.cn')
    expect(request.headers.get('cookie')).toBe(`sid=${secret}`)
    const reply = (data: object, metadata: object = {}) => Response.json({ status: 200, code: 0, data, metadata })
    const op = url.pathname.slice('/1/clouddrive/'.length)
    if (op === 'file/sort') {
      const i = Number(url.searchParams.get('pdir_fid'))
      const list =
        i < folders.length
          ? [{ fid: String(i + 1), file_name: folders[i], dir: true }]
          : finalized
            ? [{ fid: 'file', file: true, file_name: name, size: bytes.length }]
            : []
      return reply({ list }, { _total: list.length })
    }
    if (op === 'file/upload/pre')
      return reply(
        {
          task_id: 'private-task',
          auth_info: 'private-signing-context',
          upload_id: 's',
          obj_key: 'up/mkv',
          bucket: 'upload',
          upload_url: 'https://pds.quark.cn',
          callback: { callbackUrl: 'https://drive-pc.quark.cn/callback', callbackBody: 'task=1' },
        },
        { part_size: blockSize },
      )
    if (op === 'file/update/hash') {
      expect(await request.json()).toMatchObject({ md5, sha1: sha1(bytes) })
      return reply({ finish: false })
    }
    if (op === 'file/upload/auth') return reply({ auth_key: 'OSS key:signed' })
    expect(op).toBe('file/upload/finish')
    finalized = true
    return reply({ finish: true })
  })
  const session = await readSession(await manifest({ md5, sha1: sha1(bytes) }))
  expect(JSON.stringify(session)).not.toContain('private-')
  expect(session.parts).toHaveLength(1)
  const part = session.parts![0]
  expect(part.url).toBe('https://upload.pds.quark.cn/up/mkv?partNumber=1&uploadId=s')
  const response = await fetch(part.url, { method: part.method, headers: part.headers, body: bytes })
  expect(uploads).toEqual([bytes])
  const complete = await apiFetch(`${root}/uploads/${session.id}/completion`, {
    method: 'PUT',
    headers: auth,
    body: JSON.stringify({ parts: [{ partNumber: 1, etag: response.headers.get('etag') }] }),
  })
  expect(complete.status, await complete.clone().text()).toBe(201)
  expect(await complete.json()).toMatchObject({ status: 'completed', objectKey: destination, resultEtag: md5 })
})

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
  const begin = await post(cookie, 'storages/drive-authorizations', {
    kind: 'baidu',
    clientId: 'abc',
    clientSecret: secret,
  })
  expect(begin.status, await begin.clone().text()).toBe(201)
  const device = await begin.json<{ scan: string; userCode: string }>()
  expect(device.userCode).toBe('user')
  expect(JSON.stringify(device)).not.toContain('private-')
  const result = await post(cookie, 'storages/drive-authorization-checks', { scan: device.scan })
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
    if (url.pathname.endsWith('/file/upload_request')) {
      created = true
      return Response.json({ code: 0, data: { Reuse: true, FileId: 42 } })
    }
    expect(url.pathname).toContain('/file/list/new')
    const parent = Number(url.searchParams.get('parentFileId'))
    const InfoList =
      parent < folders.length
        ? [{ Type: 1, FileName: folders[parent], FileId: parent + 1 }]
        : created
          ? [{ Type: 0, FileName: name, Size: bytes.length, FileId: fileId, Etag: etag }]
          : []
    return Response.json({ code: 0, data: { InfoList, Next: -1 } })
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
