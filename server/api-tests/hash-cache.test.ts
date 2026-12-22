import { env } from 'cloudflare:test'
import { createHash } from 'node:crypto'
import { app } from '@server/app'
import { issueTorrentResourceRef } from '@server/modules/acquisition/usecases/download-resource-ref'
import type { HashCacheSettings } from '@shared/types/platform'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createFakeCloud } from '../../scripts/fake-cloud/cloud'
import { sha256Base64url } from '../../scripts/fake-cloud/hash-cache'
import { connectNode, nodeKey, nodeProof } from './node-session'
import { sessionCookie, sessionInsert } from './sessions'

const CLOUD = (env as { CLOUD_ORIGIN?: string }).CLOUD_ORIGIN as string
const ACCOUNT = { id: 'acc_hashes', name: 'Hash household' }
const REPORTS_URL = `${CLOUD}/v1/hash-cache/reports`
const SETTINGS = '/api/hash-cache-settings'

afterEach(() => vi.unstubAllGlobals())

function apiFetch(path: string, init?: RequestInit & { cookie?: string }) {
  const headers = new Headers(init?.headers)
  if (typeof init?.body === 'string' && !headers.has('content-type')) headers.set('content-type', 'application/json')
  if (init?.cookie) headers.set('cookie', init.cookie)
  return app.fetch(new Request(`https://app.test${path}`, { ...init, headers }), env, {
    waitUntil: () => undefined,
    passThroughOnException: () => undefined,
    props: {},
  } as unknown as ExecutionContext)
}

async function signIn(role: 'admin' | 'user' = 'admin') {
  const userId = crypto.randomUUID()
  const token = crypto.randomUUID()
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO users (id, name, email, role, disabled, created_at, updated_at)
       VALUES (?, 'Hashes', ?, ?, 0, ?, ?)`,
    ).bind(userId, `${userId}@app.test`, role, Date.now(), Date.now()),
    sessionInsert(env.DB, userId, token),
  ])
  return { userId, cookie: await sessionCookie(token) }
}

async function created(response: Response | Promise<Response>) {
  const answer = await response
  expect(answer.status).toBe(201)
  return (await answer.json()) as { id: string }
}

function createStorage(cookie: string, storage: Record<string, unknown>) {
  return created(
    apiFetch('/api/storages', { method: 'POST', cookie, body: JSON.stringify({ ...storage, isDefault: true }) }),
  )
}

const BUCKET = {
  name: 'Media S3',
  kind: 's3',
  endpoint: 'https://s3.hashes.test',
  bucket: 'media',
  credentials: { accessKeyId: 'AKIA_HASHES', secretAccessKey: 'SECRET_HASHES' },
}
const PAN123 = { name: '123 Pan', kind: '123pan', credentials: { clientId: 'app', clientSecret: 'app-secret' } }

function fakePan123(held: Uint8Array) {
  const cdn = 'https://cdn.123pan.cn/film'
  const entries: { fileId: number; parent: string; filename: string; type: 0 | 1; size?: number; etag?: string }[] = []
  const answer = (data: unknown) => Response.json({ code: 0, data })
  const upstream: Upstream = async (request) => {
    const url = new URL(request.url)
    if (request.url === cdn) {
      const [, from, to] = /^bytes=(\d+)-(\d+)$/u.exec(request.headers.get('range') ?? '') ?? []
      return new Response(held.slice(Number(from), Number(to) + 1), {
        status: 206,
        headers: { 'Content-Range': `bytes ${from}-${to}/${held.length}` },
      })
    }
    if (url.origin !== 'https://open-api.123pan.com') return new Response(null, { status: 404 })
    const body = request.method === 'POST' ? ((await request.json()) as Record<string, unknown>) : {}
    const add = (parent: unknown, filename: unknown, file: object) => {
      const fileId = entries.length + 1
      entries.push({ fileId, parent: String(parent), filename: String(filename), type: 1, ...file })
      return fileId
    }
    if (url.pathname === '/api/v1/access_token')
      return answer({ accessToken: 'token', expiredAt: new Date(Date.now() + 3_600_000).toISOString() })
    if (url.pathname === '/api/v2/file/list') {
      const parent = url.searchParams.get('parentFileId')
      const fileList = entries.filter((entry) => entry.parent === parent).map((entry) => ({ ...entry, trashed: 0 }))
      return answer({ lastFileId: -1, fileList })
    }
    if (url.pathname === '/upload/v1/file/mkdir') return answer({ dirID: add(body.parentID, body.name, {}) })
    if (url.pathname === '/upload/v1/file/create') {
      if (body.etag !== createHash('md5').update(held).digest('hex') || body.size !== held.length)
        return answer({ reuse: false, preuploadID: 'p1', sliceSize: 16 * 1024 * 1024 })
      const file = { type: 0, size: body.size, etag: body.etag }
      return answer({ reuse: true, fileID: add(body.parentFileID, body.filename, file) })
    }
    if (url.pathname === '/api/v1/user/info') return answer({ spacePermanent: 1e12, spaceUsed: 0 })
    if (url.pathname === '/api/v1/file/download_info') return answer({ downloadUrl: cdn })
    return new Response(null, { status: 404 })
  }
  return { upstream, saved: () => entries.filter(({ type }) => type === 0) }
}

type Upstream = (request: Request) => Promise<Response>

async function startInstance({ account, drive }: { account: typeof ACCOUNT | null; drive?: Upstream }) {
  const cloud = createFakeCloud({ origin: CLOUD, hasHashCache: true })
  const originalFetch = globalThis.fetch
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init)
    if (new URL(request.url).origin === CLOUD) return cloud.handle(request)
    return drive ? drive(request) : originalFetch(input, init)
  })
  const admin = await signIn()
  const sync = async () => {
    const response = await apiFetch('/api/license/syncs', { method: 'POST', cookie: admin.cookie })
    expect(response.status).toBe(201)
    return ((await response.json()) as { license: { instanceId: string } }).license.instanceId
  }
  const instanceId = await sync()
  if (account) {
    cloud.connect(instanceId, account)
    await sync()
  }
  const storage = await createStorage(admin.cookie, drive ? PAN123 : BUCKET)
  const downloader = await created(
    apiFetch('/api/downloaders', {
      method: 'POST',
      cookie: admin.cookie,
      body: JSON.stringify({ description: 'NAS', kind: 'agent', credentials: {}, options: {}, enabled: true }),
    }),
  )
  const key = await nodeKey()
  const session = await connectNode(apiFetch, admin.cookie, downloader.id, 'https://app.test', key)
  const ws = session.webSocket as WebSocket
  ws.accept()
  const assignments: NodeAssignment[] = []
  const permits: PermitAnswer[] = []
  ws.addEventListener('message', (event) => {
    const message = JSON.parse(String(event.data))
    if (message.type === 'task.assign') assignments.push(message)
    if (message.type === 'permit.result') permits.push(message)
  })
  ws.send(JSON.stringify({ type: 'worker.hello', agentVersion: '2.0.0' }))
  const canceled: string[] = []
  ws.addEventListener('message', (event) => {
    const message = JSON.parse(String(event.data))
    if (message.type === 'task.cancel') canceled.push(message.downloadId)
  })
  const askPermit = async () => {
    const answered = permits.length
    ws.send(JSON.stringify({ type: 'permit.request' }))
    await expect.poll(() => permits.length).toBe(answered + 1)
    return permits[answered]
  }
  return { cloud, admin, instanceId, storage, downloader, assignments, key, askPermit, ws, canceled }
}

interface PermitAnswer {
  permit?: string
  expiresIn?: number
  refusal?: string
}

interface NodeAssignment {
  downloadId: string
  uploadToken: string
  hashReportsUrl?: string
}

type Instance = Awaited<ReturnType<typeof startInstance>>

async function assignDownload(instance: Instance): Promise<NodeAssignment> {
  const infoHash = crypto.randomUUID().replaceAll('-', '').padEnd(40, '0')
  const { resourceRef } = await issueTorrentResourceRef(
    env.downloadResourceRefSecret,
    instance.admin.userId,
    'tmdb:movie:550',
    {
      id: `item-${infoHash}`,
      downloadTarget: null,
      title: 'Release',
      fileName: 'release.mkv',
      indexer: 'mock',
      size: 16,
      seeders: 10,
      leechers: 1,
      files: 1,
      protocol: 'torrent',
      publishDate: '2026-12-01T00:00:00.000Z',
      downloadUrl: null,
      magnetUrl: `magnet:?xt=urn:btih:${infoHash}`,
      infoUrl: null,
      infoHash,
      categories: ['Movies/HD'],
      categoryIds: [2040],
      indexerFlags: [],
      imdbId: null,
      tmdbId: 550,
      tvdbId: null,
    },
  )
  const { id } = await created(
    apiFetch('/api/downloads', {
      method: 'POST',
      cookie: instance.admin.cookie,
      headers: { 'Idempotency-Key': `dl-${crypto.randomUUID()}` },
      body: JSON.stringify({ resourceRef, downloaderId: instance.downloader.id, storageId: instance.storage.id }),
    }),
  )
  await expect.poll(() => instance.assignments.some(({ downloadId }) => downloadId === id)).toBe(true)
  return instance.assignments.find(({ downloadId }) => downloadId === id) as NodeAssignment
}

function reportOf(content: string) {
  const digest = (algorithm: string) => createHash(algorithm).update(content).digest('hex')
  return {
    size: content.length,
    hashes: [
      { type: 'md5', value: digest('md5') },
      { type: 'sha1', value: digest('sha1') },
      { type: 'sha256', value: digest('sha256') },
      { type: 'gcid', value: digest('sha1') },
      { type: 'prefixMd5', value: digest('md5') },
      { type: 'prefixSha1', value: digest('sha1') },
      { type: 'part4mMd5', value: [digest('md5')] },
      { type: 'part10mMd5', value: [digest('md5')] },
    ],
    torrentFile: { infoHash: 'a'.repeat(40), path: 'Release/release.mkv' },
  }
}

async function report(instance: Instance, permit: string, body: unknown, key = instance.key) {
  const url = `${REPORTS_URL}/${crypto.randomUUID()}`
  const ath = await sha256Base64url(permit)
  return fetch(url, {
    method: 'PUT',
    headers: {
      Authorization: `DPoP ${permit}`,
      DPoP: await nodeProof(key, 'PUT', url, undefined, { ath }),
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
  })
}

function setReporting(instance: Instance, isReporting: boolean) {
  return apiFetch(SETTINGS, {
    method: 'PATCH',
    cookie: instance.admin.cookie,
    headers: { 'Content-Type': 'application/merge-patch+json' },
    body: JSON.stringify({ isReporting }),
  })
}

describe('hash cache', () => {
  it('has its own node report to the cloud under the account of the instance [spec: downloads/hash-cache/reporting/reported]', async () => {
    const instance = await startInstance({ account: ACCOUNT })
    expect((await assignDownload(instance)).hashReportsUrl).toBe(REPORTS_URL)

    const { permit, expiresIn } = await instance.askPermit()
    expect(expiresIn).toBe(3600)
    const body = reportOf('a whole film')
    expect((await report(instance, permit as string, body)).status).toBe(201)
    expect([...instance.cloud.hashCache.reports.values()]).toEqual([
      { reportId: expect.any(String), accountId: ACCOUNT.id, nodeThumbprint: instance.key.thumbprint, ...body },
    ])
  })

  it('permits only the node that asked [spec: downloads/hash-cache/reporting/permit-names-node]', async () => {
    const instance = await startInstance({ account: ACCOUNT })
    const { permit } = await instance.askPermit()
    const stolen = await report(instance, permit as string, reportOf('a whole film'), await nodeKey())
    expect(stolen.status).toBe(401)
    expect(await stolen.json()).toMatchObject({ type: expect.stringMatching(/\/problems\/invalid-permit$/u) })
    expect(instance.cloud.hashCache.reports.size).toBe(0)
  })

  it('asks nodes for nothing and permits nothing without a cloud account [spec: downloads/hash-cache/reporting/needs-account]', async () => {
    const instance = await startInstance({ account: null })
    expect((await assignDownload(instance)).hashReportsUrl).toBeUndefined()
    expect(await instance.askPermit()).toEqual({ type: 'permit.result', refusal: 'account-required' })

    const settings = await apiFetch(SETTINGS, { cookie: instance.admin.cookie })
    expect(settings.status).toBe(409)
    expect(await settings.json()).toMatchObject({ type: expect.stringMatching(/\/problems\/account-required$/u) })
    expect((await setReporting(instance, false)).status).toBe(409)
  })

  it('stops asking for hashes while an administrator has reporting off [spec: downloads/hash-cache/reporting/turned-off]', async () => {
    const instance = await startInstance({ account: ACCOUNT })
    const before = await apiFetch(SETTINGS, { cookie: instance.admin.cookie })
    expect(before.status).toBe(200)
    expect((await before.json()) as HashCacheSettings).toEqual({ isReporting: true, hitsLeft: 20 })

    const off = await setReporting(instance, false)
    expect(off.status).toBe(200)
    expect(await off.json()).toEqual({ isReporting: false, hitsLeft: 20 })
    expect(instance.cloud.hashCache.isReporting(instance.instanceId)).toBe(false)
    expect((await assignDownload(instance)).hashReportsUrl).toBeUndefined()
    expect(await instance.askPermit()).toEqual({ type: 'permit.result', refusal: 'reporting-off' })

    expect((await setReporting(instance, true)).status).toBe(200)
    expect((await assignDownload(instance)).hashReportsUrl).toBe(REPORTS_URL)
    expect(await instance.askPermit()).toMatchObject({ permit: expect.any(String) })
  })

  it('files a torrent’s film from the copy the drive has, and stops the node [spec: downloads/hash-cache/torrents/torrent-saved-by-drive]', async () => {
    const PIECE = 16 * 1024
    const film = Uint8Array.from({ length: 5 * PIECE }, (_, at) => (at * 31) % 251)
    const path = 'Film.2026.1080p/Film.2026.1080p.mkv'
    const drive = fakePan123(film)
    const instance = await startInstance({ account: ACCOUNT, drive: drive.upstream })
    const { downloadId } = await assignDownload(instance)
    const infoHash = 'c'.repeat(40)
    const known = { ...reportOf('unused'), size: film.length, torrentFile: { infoHash, path } }
    known.hashes[0] = { type: 'md5', value: createHash('md5').update(film).digest('hex') }
    instance.cloud.hashCache.reports.set('r1', {
      reportId: 'r1',
      accountId: 'acc_other',
      nodeThumbprint: 'node',
      ...known,
    })

    const { ws } = instance
    ws.addEventListener('message', (event) => {
      const { id, method, params } = JSON.parse(String(event.data))
      if (method !== 'system.multicall') return
      const [{ methodName, params: asked }] = params[0]
      expect(methodName).toBe('airtrove.getPieceHashes')
      const hashes = (asked[1] as number[]).map((index) =>
        createHash('sha1')
          .update(film.subarray(index * PIECE, (index + 1) * PIECE))
          .digest('hex'),
      )
      ws.send(JSON.stringify({ jsonrpc: '2.0', id, result: [[hashes]] }))
    })
    ws.send(JSON.stringify({ type: 'worker.hello', agentVersion: '2.0.0', protocolVersion: 2 }))
    ws.send(
      JSON.stringify({
        type: 'task.metadata',
        downloadId,
        infoHash,
        totalBytes: film.length,
        name: 'Film.2026.1080p',
        pieceLength: PIECE,
        pieceCount: 5,
        files: [{ index: 0, path, offset: 0, length: film.length }],
      }),
    )

    await expect.poll(() => instance.canceled, { timeout: 10_000 }).toEqual([downloadId])
    const download = await apiFetch(`/api/downloads/${downloadId}`, { cookie: instance.admin.cookie })
    expect(await download.json()).toMatchObject({ status: 'completed' })
    expect(drive.saved()).toHaveLength(1)
    const [lookUp] = instance.cloud.hashCache.lookUps.values()
    expect([...lookUp.outcomes]).toEqual([['123pan', { result: 'landing-passed', hashes: [known.hashes[0]] }]])
  })

  it('leaves the setting alone when the cloud cannot take it, and lets only administrators near it', async () => {
    const instance = await startInstance({ account: ACCOUNT })
    instance.cloud.hashCache.setUnavailable(true)
    expect((await apiFetch(SETTINGS, { cookie: instance.admin.cookie })).status).toBe(502)
    const refused = await setReporting(instance, false)
    expect(refused.status).toBe(502)
    expect(await refused.json()).toMatchObject({ type: expect.stringMatching(/\/problems\/hash-cache-unavailable$/u) })
    expect((await assignDownload(instance)).hashReportsUrl).toBeDefined()

    const member = await signIn('user')
    expect((await apiFetch(SETTINGS, { cookie: member.cookie })).status).toBe(403)
    const plainJson = await apiFetch(SETTINGS, {
      method: 'PATCH',
      cookie: instance.admin.cookie,
      body: JSON.stringify({ isReporting: false }),
    })
    expect(plainJson.status).toBe(415)
  })
})
