import { env } from 'cloudflare:test'
import { app } from '@server/app'
import { createDeps } from '@server/composition'
import { createDownload, downloadCompleted, downloadFailed } from '@server/modules/acquisition'
import { issueTorrentResourceRef } from '@server/modules/acquisition/usecases/download-resource-ref'
import { fileFiled } from '@server/modules/library'
import { encryptConnectorPayload } from '@server/modules/platform'
import { fulfilDueRequests } from '@server/modules/requests'
import { bookWork } from '@server/test-support/composed-books'
import worker from '@server/worker'
import type { IndexerSearchItem } from '@shared/types/acquisition'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { queuedBackgroundMessages } from './background-work'
import { markTitle, testLibrary } from './library-fixtures'
import { connectNode } from './node-session'
import { describeRequests, insertRequest, requestedItemId } from './request-rows'
import { sessionCookie, sessionInsert } from './sessions'
import { addTmdbSource } from './tmdb-source'
import { authorizeZpanStorage, createMockZpanOAuth } from './zpan-oauth'

const RESOURCE_REF_SECRET = env.downloadResourceRefSecret
const testEnv = {
  ...env,
  downloadResourceRefSecret: RESOURCE_REF_SECRET,
}

type Session = { userId: string; cookie: string }

const zpan = createMockZpanOAuth('https://zpan.test')
type RequestBody = {
  id: string
  status: string
  kind: string
  title: string
  rejectionReason: string | null
  requester: { id: string; name: string }
  download?: {
    id: string
    status: string
    stage: string | null
    downloadedBytes: number
    storageUploadedBytes: number
    totalBytes: number | null
    downloadBps: number
    storageUploadBps: number
  } | null
}

function api(path: string, session: Session, init: RequestInit = {}, runEnv: typeof testEnv = testEnv) {
  const headers = new Headers(init.headers)
  headers.set('cookie', session.cookie)
  if (init.body) headers.set('content-type', 'application/json')
  return app.fetch(new Request(`https://app.test${path}`, { ...init, headers }), runEnv)
}

async function signIn(name: string, role: 'user' | 'admin'): Promise<Session> {
  const userId = crypto.randomUUID()
  const token = crypto.randomUUID()
  const _now = new Date().toISOString()
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO users (id, name, role, disabled, created_at, updated_at)
       VALUES (?, ?, ?, 0, ?, ?)`,
    ).bind(userId, name, role, Date.now(), Date.now()),
    sessionInsert(env.DB, userId, token),
  ])
  return { userId, cookie: await sessionCookie(token) }
}

async function configureDownloads(admin: Session) {
  const storage = await api('/api/storages', admin, {
    method: 'POST',
    body: JSON.stringify({
      name: 'ZPan',
      kind: 'zpan',
      endpoint: 'https://zpan.test',
      isDefault: true,
      credentials: {
        authorization: await authorizeZpanStorage(
          (path, init) => api(path, { ...admin, cookie: init?.cookie ?? admin.cookie }, init),
          zpan,
          admin.cookie,
          'https://zpan.test',
        ),
      },
    }),
  })
  expect(storage.status).toBe(201)
  const downloader = await api('/api/downloaders', admin, {
    method: 'POST',
    body: JSON.stringify({ description: 'Agent', kind: 'agent', credentials: {}, options: {}, enabled: true }),
  })
  expect(downloader.status).toBe(201)
  return {
    downloaderId: ((await downloader.json()) as { id: string }).id,
    storageId: ((await storage.json()) as { id: string }).id,
  }
}

async function connectAgent(admin: Session, downloaderId: string) {
  const session = await connectNode((path, init) => api(path, admin, init), admin.cookie, downloaderId)
  expect(session.status).toBe(101)
  const ws = session.webSocket as WebSocket
  ws.accept()
  const welcome = nextWsMessage(ws)
  ws.send(JSON.stringify({ type: 'worker.hello', agentVersion: '1.0.0' }))
  await welcome
  return ws
}

function nextWsMessage(ws: WebSocket): Promise<string> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Timed out waiting for WebSocket message')), 5_000)
    ws.addEventListener(
      'message',
      (event) => {
        clearTimeout(timer)
        resolve(typeof event.data === 'string' ? event.data : new TextDecoder().decode(event.data as ArrayBuffer))
      },
      { once: true },
    )
  })
}

function json(body: unknown) {
  return new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } })
}

const isRequestFulfilment = (message: unknown): message is { type: string; requestId: string } =>
  typeof message === 'object' && message !== null && (message as { type?: string }).type === 'request_fulfilment'

let unfoundFiles = 0

function upstream() {
  const stored = new Set<string>()
  return async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(input, init)
    const url = new URL(request.url)
    const oauth = await zpan.handle(request)
    if (oauth) return oauth
    if (url.origin === 'https://zpan.test' && !zpan.authorized(request)) return new Response(null, { status: 401 })
    if (url.hostname === 'api.themoviedb.org' && url.pathname.includes('/genre/')) return json({ genres: [] })
    const movie = url.hostname === 'api.themoviedb.org' && url.pathname.match(/^\/3\/movie\/(\d+)$/)
    if (movie) {
      return json({ id: Number(movie[1]), title: `Film ${movie[1]}`, release_date: '2026-03-01', poster_path: null })
    }
    const season = url.hostname === 'api.themoviedb.org' && url.pathname.match(/^\/3\/tv\/(\d+)\/season\/(\d+)$/)
    if (season) {
      return json({ id: 1, season_number: Number(season[2]), name: `Season ${season[2]}`, episodes: [] })
    }
    const series = url.hostname === 'api.themoviedb.org' && url.pathname.match(/^\/3\/tv\/(\d+)$/)
    if (series) {
      return json({
        id: Number(series[1]),
        name: `Series ${series[1]}`,
        first_air_date: '2026-03-01',
        poster_path: null,
      })
    }
    if (url.origin === 'https://zpan.test' && url.pathname === '/api/objects' && request.method === 'GET') {
      const name = url.searchParams.get('name')
      if (name && stored.has(name) && unfoundFiles > 0) {
        unfoundFiles -= 1
        return new Response('unavailable', { status: 503 })
      }
      const items = name && stored.has(name) ? [{ id: 'object-1', name, size: 1_000, dirtype: 0 }] : []
      return json({ items, nextPageToken: null })
    }
    if (url.origin === 'https://zpan.test' && url.pathname === '/api/objects' && request.method === 'POST') {
      const body = (await request.json()) as { name: string; dirtype?: number }
      if (body.dirtype === 1) return json({ id: `folder-${body.name}`, name: body.name })
      stored.add(body.name)
      return json({ id: 'object-1', name: body.name, etag: 'etag-1' })
    }
    return new Response(null, { status: 404 })
  }
}

describe('requests API', () => {
  let alice: Session
  let bob: Session
  let admin: Session

  beforeEach(async () => {
    vi.stubGlobal('fetch', upstream())
    await addTmdbSource()
    alice = await signIn('Alice', 'user')
    bob = await signIn('Bob', 'user')
    admin = await signIn('Admin', 'admin')
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  async function request(session: Session, body: unknown) {
    return api('/api/requests', session, { method: 'POST', body: JSON.stringify(body) })
  }

  async function pendingCount(session: Session) {
    const response = await api('/api/requests?status=pending&pageSize=1', session)
    return ((await response.json()) as { pagination: { totalItems: number } }).pagination.totalItems
  }

  it('a user requests an item and a duplicate open request is refused', async () => {
    const created = await request(alice, { mediaKey: 'tmdb:movie:9001' })
    expect(created.status).toBe(201)
    expect(created.headers.get('Location')).toMatch(/\/api\/requests\/[0-9a-f-]{36}$/)
    const body = (await created.json()) as RequestBody
    expect(body).toMatchObject({
      status: 'pending',
      kind: 'movie',
      requester: { id: alice.userId, name: 'Alice' },
    })
    await describeRequests(testEnv)

    const mine = await api('/api/requests', alice)
    expect(((await mine.json()) as { items: RequestBody[] }).items.map((item) => [item.title, item.status])).toEqual([
      ['Film 9001', 'pending'],
    ])

    const duplicate = await request(alice, { mediaKey: 'tmdb:movie:9001' })
    expect(duplicate.status).toBe(409)
    expect(await duplicate.json()).toMatchObject({ type: expect.stringContaining('/problems/request-already-open') })

    const seasonless = await request(alice, { mediaKey: 'tmdb:tv:9001' })
    expect(seasonless.status).toBe(422)

    expect((await api(`/api/requests/${body.id}`, bob, { method: 'DELETE' })).status).toBe(404)
    expect((await api(`/api/requests/${body.id}`, alice, { method: 'DELETE' })).status).toBe(204)
    expect((await request(alice, { mediaKey: 'tmdb:movie:9001' })).status).toBe(201)
  })

  it('a member removes a fulfilled request, leaving the library item and its download [spec: requests/remove-fulfilled]', async () => {
    const { downloaderId } = await configureDownloads(admin)
    const itemId = await requestedItemId('tmdb:movie:9050', 'Film 9050')
    const fulfilled = crypto.randomUUID()
    const downloadId = crypto.randomUUID()
    const at = Date.now()
    await insertRequest({ id: fulfilled, userId: alice.userId, itemId, status: 'completed', at }).run()
    await env.DB.prepare(
      `INSERT INTO downloads (id, user_id, idempotency_key, request_hash, resource_ref, resource_key,
         downloader_id, spec_json, status, request_id, for_user_id, completed_at, created_at, updated_at)
       VALUES (?, ?, ?, 'hash', 'ref', 'tmdb:movie:9050', ?, ?, 'completed', ?, ?, ?, ?, ?)`,
    )
      .bind(
        downloadId,
        admin.userId,
        `key-${fulfilled}`,
        downloaderId,
        JSON.stringify({ sourceType: 'magnet', uri: `magnet:?xt=urn:btih:${'d'.repeat(40)}`, title: 'Film 9050' }),
        fulfilled,
        alice.userId,
        at,
        at,
        at,
      )
      .run()

    expect((await api(`/api/requests/${fulfilled}`, bob, { method: 'DELETE' })).status).toBe(404)
    expect((await api(`/api/requests/${fulfilled}`, admin, { method: 'DELETE' })).status).toBe(403)
    expect((await api(`/api/requests/${fulfilled}`, alice, { method: 'DELETE' })).status).toBe(204)

    expect(
      (
        await env.DB.prepare('SELECT deleted_at FROM requests WHERE id = ?')
          .bind(fulfilled)
          .first<{ deleted_at: number | null }>()
      )?.deleted_at,
    ).not.toBeNull()
    expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM jf_media_items WHERE id = ?').bind(itemId).first('n')).toBe(
      1,
    )
    const download = await env.DB.prepare('SELECT deleted_at AS d, for_user_id AS f FROM downloads WHERE id = ?')
      .bind(downloadId)
      .first<{ d: number | null; f: string | null }>()
    expect(download?.d).toBeNull()
    expect(download?.f).toBe(alice.userId)
  })

  it('records a request at once and describes its work afterwards [spec: requests/reads-work-once]', async () => {
    const answer = upstream()
    const filmReads: string[] = []
    let busy = true
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input))
      if (url.hostname === 'api.themoviedb.org' && /^\/3\/movie\/\d+$/.test(url.pathname)) {
        filmReads.push(url.pathname)
        if (busy) return new Response(null, { status: 429, headers: { 'Retry-After': '120' } })
      }
      return answer(input, init)
    })

    const created = await request(alice, { mediaKey: 'tmdb:movie:9030' })
    expect(created.status).toBe(201)
    const { id } = (await created.json()) as RequestBody
    expect(filmReads).toEqual([])

    const again = await request(bob, { mediaKey: 'tmdb:movie:9030' })
    expect(again.status).toBe(409)
    expect(await again.json()).toMatchObject({ openRequestId: id })
    const shown = (await (await api('/api/availability?mediaKeys=tmdb:movie:9030', bob)).json()) as {
      items: Array<{ state: string }>
    }
    expect(shown.items[0]).toMatchObject({ state: 'requested' })

    const before = Date.now()
    await describeRequests(testEnv)
    expect(filmReads).toEqual(['/3/movie/9030'])
    const waiting = (await (await api(`/api/requests/${id}`, alice)).json()) as { nextSearchAt: string | null }
    expect(Date.parse(waiting.nextSearchAt ?? '')).toBeGreaterThanOrEqual(before + 120_000)

    busy = false
    await describeRequests(testEnv)
    expect(await (await api(`/api/requests/${id}`, alice)).json()).toMatchObject({
      title: 'Film 9030',
      status: 'pending',
    })
  })

  it('refuses a request whose work turns out to hold another open request once described [spec: requests/reads-work-once]', async () => {
    const created = await request(alice, { mediaKey: 'tmdb:movie:9031' })
    expect(created.status).toBe(201)
    const { id } = (await created.json()) as RequestBody
    const itemId = await requestedItemId('tmdb:movie:9031', 'Film 9031')
    await insertRequest({ id: crypto.randomUUID(), userId: bob.userId, itemId, status: 'pending' }).run()

    await describeRequests(testEnv)

    expect(await (await api(`/api/requests/${id}`, alice)).json()).toMatchObject({
      status: 'rejected',
      rejectionReason: 'This item has already been requested.',
    })
    const row = await env.DB.prepare('SELECT item_id, deleted_at FROM requests WHERE id = ?').bind(id).first()
    expect(row).toEqual({ item_id: itemId, deleted_at: null })
  })

  it('a work has one open request, which every member sees where it stands', async () => {
    const first = await request(alice, { mediaKey: 'tmdb:movie:9010' })
    expect(first.status).toBe(201)
    const { id } = (await first.json()) as RequestBody

    const second = await request(bob, { mediaKey: 'tmdb:movie:9010' })
    expect(second.status).toBe(409)
    expect(await second.json()).toMatchObject({
      type: expect.stringContaining('/problems/request-already-open'),
      openRequestId: id,
    })

    for (const session of [alice, bob]) {
      const response = await api('/api/availability?mediaKeys=tmdb:movie:9010', session)
      const { items } = (await response.json()) as { items: Array<{ state: string; requests: Array<{ id: string }> }> }
      expect(items[0]).toMatchObject({ state: 'requested', requests: [{ id, status: 'pending' }] })
    }
    expect(((await (await api('/api/requests', bob)).json()) as { items: RequestBody[] }).items).toEqual([])
    expect((await api(`/api/requests/${id}`, bob, { method: 'DELETE' })).status).toBe(404)
  })

  it("requesting marks the work wanted on the requester's own list, leaving an existing mark alone", async () => {
    const watchedAt = '2025-01-02T00:00:00.000Z'
    await markTitle({
      userId: alice.userId,
      mediaType: 'movie',
      tmdbId: 9012,
      savedAt: Date.parse(watchedAt),
      watched: true,
    })
    expect((await request(alice, { mediaKey: 'tmdb:movie:9011' })).status).toBe(201)
    expect((await request(alice, { mediaKey: 'tmdb:tv:9011', seasonNumber: 1 })).status).toBe(201)
    expect((await request(alice, { mediaKey: 'tmdb:movie:9012' })).status).toBe(201)
    await describeRequests(testEnv)

    const states = (await (await api('/api/library-states', alice)).json()) as {
      items: Array<{ mediaKey: string; savedAt: string | null; watchedAt: string | null }>
    }
    const byKey = new Map(states.items.map((item) => [item.mediaKey, item]))
    expect(byKey.get('tmdb:movie:9011')?.savedAt).toEqual(expect.any(String))
    expect(byKey.get('tmdb:movie:9011')?.watchedAt).toBeNull()
    expect(byKey.get('tmdb:tv:9011')?.savedAt).toEqual(expect.any(String))
    expect(byKey.get('tmdb:movie:9012')).toMatchObject({ savedAt: watchedAt, watchedAt })
    expect(((await (await api('/api/library-states', bob)).json()) as { items: unknown[] }).items).toEqual([])
  })

  it("lists a member's author follows, with what each gets, until unfollowed", async () => {
    const follow = (userId: string, subjectKey: string, extra: { scope: string; formats: string }) =>
      env.DB.prepare(
        `INSERT INTO subscriptions (id, user_id, source, source_key, action, scope, book_formats, created_at, updated_at)
         VALUES (?, ?, 'author', ?, 'request', ?, ?, ?, ?)`,
      ).bind(crypto.randomUUID(), userId, subjectKey, extra.scope, extra.formats, Date.now(), Date.now())
    await env.DB.batch([
      follow(alice.userId, 'airmeta:author:ol-OL31353A', { scope: 'new', formats: 'both' }),
      follow(alice.userId, 'airmeta:author:am-4561353', { scope: 'all', formats: 'ebook' }),
      follow(bob.userId, 'airmeta:author:ol-OL31353A', { scope: 'new', formats: 'ebook' }),
    ])
    const authors = async () =>
      (
        (await (await api('/api/subscriptions?subject=author', alice)).json()) as {
          items: Array<{ subject: string; subjectKey: string; mode: string; scope: string; bookFormats: string }>
        }
      ).items
    const listed = await authors()
    expect(
      listed.map((item) => [item.subjectKey, item.subject, item.mode, item.scope, item.bookFormats]).sort(),
    ).toEqual([
      ['airmeta:author:am-4561353', 'author', 'auto', 'all', 'ebook'],
      ['airmeta:author:ol-OL31353A', 'author', 'auto', 'new', 'both'],
    ])
    const second = await api('/api/subscriptions?subject=author&page=2&pageSize=1', alice)
    expect(second.headers.get('Link')).toContain('page=1&pageSize=1>; rel="prev"')
    expect(second.headers.get('Link')).not.toContain('rel="next"')
    expect(await second.json()).toMatchObject({
      items: [expect.objectContaining({ subject: 'author' })],
      pagination: { page: 2, pageSize: 1, totalItems: 2, totalPages: 2 },
    })
    expect(await (await api('/api/subscriptions/airmeta:author:am-4561353', alice)).json()).toMatchObject({
      subjectKey: 'airmeta:author:am-4561353',
      scope: 'all',
    })
    expect((await api('/api/subscriptions/airmeta:author:am-4561353', bob)).status).toBe(404)
    expect((await api('/api/subscriptions/airmeta:author:ol-OL31353A', alice, { method: 'DELETE' })).status).toBe(204)
    expect((await authors()).map((item) => item.subjectKey)).toEqual(['airmeta:author:am-4561353'])
    const bobs = (await (await api('/api/subscriptions?subject=author', bob)).json()) as { items: unknown[] }
    expect(bobs.items).toHaveLength(1)
  })

  it('unfollowing withdraws the requests the follow made that have not started downloading', async () => {
    const artist = 'airmeta:artist:mb-a74b1b7f-71a5-4011-9441-d0b5e4122711'
    const subscriptionId = crypto.randomUUID()
    const now = Date.now()
    const album = (n: number) => `airmeta:album:mb-a74b1b7f-71a5-4011-9441-d0b5e41227${10 + n}`
    const items = await Promise.all([1, 2, 3, 4, 5, 6].map((n) => requestedItemId(album(n), `Album ${n}`)))
    const insert = (
      id: string,
      n: number,
      status: 'pending' | 'approved' | 'completed',
      owner: string | null = subscriptionId,
    ) =>
      insertRequest({
        id,
        userId: alice.userId,
        itemId: items[n - 1] as string,
        status,
        subscriptionId: owner,
        at: now,
      })
    const download = (id: string, status: string, requestId: string) =>
      env.DB.prepare(
        `INSERT INTO downloads (id, user_id, idempotency_key, request_hash, resource_ref, resource_key, downloader_id, spec_json, status, request_id, created_at, updated_at)
         VALUES (?, ?, ?, 'hash', 'ref', ?, 'unfollow-node', '{}', ?, ?, ?, ?)`,
      ).bind(id, alice.userId, id, id, status, requestId, now, now)
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO subscriptions (id, user_id, source, source_key, action, scope, title, created_at, updated_at)
         VALUES (?, ?, 'artist', ?, 'request', 'new', 'Radiohead', ?, ?)`,
      ).bind(subscriptionId, alice.userId, artist, now, now),
      env.DB.prepare(
        `INSERT INTO downloaders (id, kind, endpoint, credentials_encrypted, created_at, updated_at) VALUES ('unfollow-node', 'agent', 'https://node.test', ?, ?, ?)`,
      ).bind(await encryptConnectorPayload(env.connectorCredentialsSecret, {}), now, now),
      insert('pending', 1, 'pending'),
      insert('searching', 2, 'approved'),
      insert('failed', 3, 'approved'),
      insert('downloading', 4, 'approved'),
      insert('done', 5, 'completed'),
      insert('own', 6, 'pending', null),
      download('dl-running', 'running', 'downloading'),
      download('dl-failed', 'failed', 'failed'),
    ])
    const page = (await (await api(`/api/music-page-states/${artist}`, alice)).json()) as {
      follow: { subjectKey: string; mode: string } | null
    }
    expect(page.follow).toMatchObject({ subjectKey: artist, mode: 'auto' })

    expect((await api(`/api/subscriptions/${artist}`, alice, { method: 'DELETE' })).status).toBe(204)
    const { results } = await env.DB.prepare(
      'SELECT id, status, deleted_at FROM requests WHERE requested_by_user_id = ? ORDER BY id',
    )
      .bind(alice.userId)
      .all<{ id: string; status: string; deleted_at: number | null }>()
    expect(
      Object.fromEntries(results.map((row) => [row.id, row.deleted_at === null ? row.status : 'withdrawn'])),
    ).toEqual({
      done: 'completed',
      downloading: 'approved',
      failed: 'withdrawn',
      own: 'pending',
      pending: 'withdrawn',
      searching: 'withdrawn',
    })
    expect((await api(`/api/subscriptions/${artist}`, alice, { method: 'DELETE' })).status).toBe(404)
  })

  it('an artist or an author is followed, not requested', async () => {
    for (const mediaKey of ['airmeta:artist:mb-a74b1b7f-71a5-4011-9441-d0b5e4122711', 'airmeta:author:ol-OL31353A']) {
      const response = await request(alice, { mediaKey })
      expect(response.status).toBe(422)
    }
    expect((await request(alice, { mediaKey: 'tmdb:tv:9002', seasonNumber: 1, follow: true })).status).toBe(422)
  })

  it('each user reads whether their own requests are approved automatically [spec: requests/own-policy]', async () => {
    const policy = async (session: Session) => {
      const response = await api('/api/request-policy', session)
      expect(response.status).toBe(200)
      expect(response.headers.get('Cache-Control')).toBe('private, no-store, no-transform')
      return response.json()
    }
    expect(await policy(alice)).toEqual({ autoApprove: false, weeklyQuotas: {} })
    expect(await policy(admin)).toEqual({ autoApprove: true, weeklyQuotas: {} })

    const set = await api(`/api/request-policies/${alice.userId}`, admin, {
      method: 'PUT',
      body: JSON.stringify({ autoApprove: true }),
    })
    expect(set.status).toBe(200)
    expect(await policy(alice)).toEqual({ autoApprove: true, weeklyQuotas: {} })
    expect(await policy(bob)).toEqual({ autoApprove: false, weeklyQuotas: {} })
  })

  it('users see only their own requests and administrators see all', async () => {
    await request(alice, { mediaKey: 'tmdb:movie:9002' })
    await request(bob, { mediaKey: 'tmdb:movie:9003' })
    await describeRequests(testEnv)

    const forAlice = (await (await api('/api/requests', alice)).json()) as { items: RequestBody[] }
    expect(forAlice.items.map((item) => item.requester.name)).toEqual(['Alice'])
    expect((await api(`/api/requests?requestedByUserId=${bob.userId}`, alice)).status).toBe(403)

    const forAdmin = (await (await api('/api/requests', admin)).json()) as { items: RequestBody[] }
    expect(forAdmin.items.map((item) => item.requester.name)).toEqual(expect.arrayContaining(['Alice', 'Bob']))
    const onlyBob = (await (await api(`/api/requests?requestedByUserId=${bob.userId}`, admin)).json()) as {
      items: RequestBody[]
    }
    expect(onlyBob.items.map((item) => item.requester.name)).toEqual(['Bob'])
  })

  it('counts every tab in the list answer, a member seeing only their own', async () => {
    await request(alice, { mediaKey: 'tmdb:movie:9014' })
    await request(alice, { mediaKey: 'tmdb:movie:9015' })
    await request(bob, { mediaKey: 'tmdb:movie:9016' })
    await describeRequests(testEnv)
    const movieId = await requestedItemId('tmdb:movie:9017', 'Film 9017')
    await insertRequest({
      id: crypto.randomUUID(),
      userId: alice.userId,
      itemId: movieId,
      status: 'completed',
    }).run()
    await insertRequest({
      id: crypto.randomUUID(),
      userId: alice.userId,
      itemId: await requestedItemId('tmdb:movie:9018', 'Film 9018'),
      status: 'rejected',
    }).run()

    const counts = async (session: Session) =>
      (await api('/api/requests', session)).json() as Promise<{
        counts: { active: number; completed: number; rejected: number; pending: number; attention: number }
      }>

    expect((await counts(alice)).counts).toEqual({
      active: 2,
      completed: 1,
      rejected: 1,
      pending: 2,
      attention: 0,
    })
    expect((await counts(bob)).counts).toEqual({ active: 1, completed: 0, rejected: 0, pending: 1, attention: 0 })
    expect((await counts(admin)).counts).toEqual({ active: 3, completed: 1, rejected: 1, pending: 3, attention: 0 })

    expect((await api(`/api/requests?requestedByUserId=${bob.userId}`, alice)).status).toBe(403)
  })

  it('lists requests when one names an item the catalog cannot name yet, leaving it out', async () => {
    const valid = (await (await request(alice, { mediaKey: 'tmdb:movie:9006' })).json()) as RequestBody
    await describeRequests(testEnv)
    const [legacyItemId] = await testLibrary().libraryCatalog.describe({
      collection: 'books',
      items: [{ key: { type: 'Book', provider: 'elsewhere', externalId: '35947257' }, card: { title: '乡村教师' } }],
    })
    const legacyId = crypto.randomUUID()
    await insertRequest({
      id: legacyId,
      userId: alice.userId,
      itemId: legacyItemId as string,
      status: 'approved',
    }).run()

    const response = await api('/api/requests', alice)
    expect(response.status).toBe(200)
    const body = (await response.json()) as {
      items: RequestBody[]
      pagination: { totalItems: number }
    }
    expect(body.items.map((item) => item.id)).toEqual([valid.id])
    expect(body.pagination.totalItems).toBe(1)
    expect((await api(`/api/requests/${legacyId}`, alice)).status).toBe(404)
  })

  it('lists and fulfils an approved request for a book catalogued only under a legacy external id without waiting for refresh [spec: books/requests/legacy-request]', async () => {
    const airmeta = 'https://airmeta-legacy.app.test'
    const airmetaEnv = { ...testEnv, AIRMETA_ORIGIN: airmeta, AIRMETA_LISTING_CACHE: 'off' }
    const canonicalId = '01a27b62-2861-7b2e-8a1a-56b8e800b5bc'
    const canonicalKey = `airmeta:book:${canonicalId}`
    const answer = upstream()
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = input instanceof Request ? input : new Request(input, init)
      const url = new URL(req.url)
      if (
        url.origin === airmeta &&
        (url.pathname === '/api/book/works/douban%3A35947257' || url.pathname === `/api/book/works/${canonicalId}`)
      ) {
        return json(
          bookWork({
            requestedId: 'douban:35947257',
            airmetaId: canonicalId,
            work: null,
            title: '乡村教师',
            authors: [{ airmetaId: '01a27b62-0000-7000-8000-000000000001', id: 'douban-1', name: '刘慈欣' }],
            firstPublishYear: 2012,
          }),
        )
      }
      if (url.origin === 'https://knaben.test') {
        return json({
          hits: [
            {
              title: '乡村教师 - 刘慈欣 (2012).epub',
              hash: 'a'.repeat(40),
              magnetUrl: `magnet:?xt=urn:btih:${'a'.repeat(40)}`,
              bytes: 512_000,
              seeders: 12,
              peers: 15,
              categoryId: [7020],
              category: 'Books',
              date: '2026-12-01T00:00:00Z',
              tracker: 'knaben',
            },
          ],
        })
      }
      return answer(input, init)
    })

    const [legacyItemId] = await testLibrary().libraryCatalog.describe({
      collection: 'books',
      items: [{ key: { type: 'Book', provider: 'douban-book', externalId: '35947257' }, card: { title: '乡村教师' } }],
    })
    const legacyId = crypto.randomUUID()
    const now = Date.now()
    await insertRequest({
      id: legacyId,
      userId: alice.userId,
      itemId: legacyItemId as string,
      status: 'approved',
      nextSearchAt: now - 1_000,
      at: now - 1_000,
    }).run()

    const listed = await api('/api/requests', alice, {}, airmetaEnv)
    expect(listed.status).toBe(200)
    const body = (await listed.json()) as {
      items: Array<RequestBody & { mediaKey: string }>
      pagination: { totalItems: number }
    }
    expect(body.items).toMatchObject([{ id: legacyId, title: '乡村教师', kind: 'book', status: 'approved' }])
    expect(body.pagination.totalItems).toBe(1)
    expect((await api(`/api/requests/${legacyId}`, alice, {}, airmetaEnv)).status).toBe(200)

    const addedIndexer = await api(
      '/api/indexers',
      admin,
      {
        method: 'POST',
        body: JSON.stringify({
          description: 'Knaben',
          kind: 'knaben',
          endpoint: 'https://knaben.test/v1',
          enabled: true,
          credentials: {},
          options: {},
        }),
      },
      airmetaEnv,
    )
    expect(addedIndexer.status).toBe(201)
    const { downloaderId } = await configureDownloads(admin)
    const agent = await connectAgent(admin, downloaderId)
    const assigned = nextWsMessage(agent)

    await fulfilDueRequests(createDeps(airmetaEnv), airmetaEnv, now)
    await assigned

    const after = (await (
      await api(`/api/requests/${legacyId}?include=download`, alice, {}, airmetaEnv)
    ).json()) as RequestBody & { mediaKey: string; stage: string }
    expect(after).toMatchObject({
      id: legacyId,
      mediaKey: canonicalKey,
      stage: 'downloading',
      download: { status: 'submitted' },
    })
    const downloadId = after.download?.id as string
    const download = (await (await api(`/api/downloads/${downloadId}`, alice, {}, airmetaEnv)).json()) as {
      resourceKey: string
    }
    expect(download.resourceKey).toBe(canonicalKey)
    agent.close(1000, 'done')
  })

  it('administrators approve and reject; the requester sees the reason', async () => {
    const toApprove = (await (await request(alice, { mediaKey: 'tmdb:movie:9004' })).json()) as RequestBody
    const toReject = (await (await request(alice, { mediaKey: 'tmdb:movie:9005' })).json()) as RequestBody
    await describeRequests(testEnv)
    const before = await pendingCount(admin)

    expect((await api(`/api/requests/${toApprove.id}/approval`, alice, { method: 'PUT' })).status).toBe(403)
    const approved = await api(`/api/requests/${toApprove.id}/approval`, admin, { method: 'PUT' })
    expect(approved.status).toBe(200)
    expect(await approved.json()).toMatchObject({ status: 'approved' })
    expect(await pendingCount(admin)).toBe(before - 1)

    const rejected = await api(`/api/requests/${toReject.id}/rejection`, admin, {
      method: 'PUT',
      body: JSON.stringify({ reason: 'Not available in good quality' }),
    })
    expect(rejected.status).toBe(200)
    expect(await pendingCount(admin)).toBe(before - 2)
    const seen = (await (await api(`/api/requests/${toReject.id}`, alice)).json()) as RequestBody
    expect(seen).toMatchObject({ status: 'rejected', rejectionReason: 'Not available in good quality' })

    const again = await api(`/api/requests/${toApprove.id}/rejection`, admin, {
      method: 'PUT',
      body: JSON.stringify({}),
    })
    expect(again.status).toBe(409)
    expect((await api(`/api/requests/${toApprove.id}`, alice, { method: 'DELETE' })).status).toBe(204)
  })

  it("a playlist's songs are looked up among a member's requests in batches D1 accepts, withdrawn ones only when asked", async () => {
    const member = await signIn('Playlist Fan', 'user')
    const deps = createDeps(testEnv)
    const repo = deps.requestsRepo
    const ids = Array.from({ length: 230 }, () => crypto.randomUUID())
    const keys = ids.map((id) => `airmeta:song:mb-${id}`)
    const now = Date.now()
    for (const [index, externalId] of ids.entries()) {
      if (index % 50 !== 0) continue
      const [itemId] = await deps.libraryCatalog.describe({
        collection: 'music',
        items: [
          {
            key: { type: 'Audio', provider: 'airmeta-song', externalId: `mb-${externalId}` },
            card: { title: `Song ${index}` },
          },
        ],
      })
      await repo.create({
        id: crypto.randomUUID(),
        requestedByUserId: member.userId,
        itemId,
        createdAt: now + index,
        status: 'approved',
        subscriptionId: null,
      })
    }
    const found = await repo.listForRequester(member.userId, keys)
    expect(found.map((item) => item.mediaKey)).toEqual([keys[200], keys[150], keys[100], keys[50], keys[0]])

    expect(await repo.withdraw(found[0].id, member.userId, now, ['approved'])).toBe(true)
    expect(await repo.listForRequester(member.userId, keys)).toHaveLength(4)
    expect(await repo.listForRequester(member.userId, keys, { includeWithdrawn: true })).toHaveLength(5)
  })

  it('a download started from an approved request completes it', async () => {
    const asked = (await (await request(alice, { mediaKey: 'tmdb:movie:9001' })).json()) as RequestBody
    const { downloaderId } = await configureDownloads(admin)
    const agent = await connectAgent(admin, downloaderId)
    const release = { title: 'Film.9001.2160p', magnetUrl: 'magnet:?xt=urn:btih:feedface' } as IndexerSearchItem
    const ref = await issueTorrentResourceRef(RESOURCE_REF_SECRET, admin.userId, 'tmdb:movie:9001', release)
    const otherRef = await issueTorrentResourceRef(RESOURCE_REF_SECRET, admin.userId, 'tmdb:movie:1', release)
    const startDownload = (resourceRef: string, key: string) =>
      api('/api/downloads', admin, {
        method: 'POST',
        headers: { 'Idempotency-Key': key },
        body: JSON.stringify({ resourceRef, downloaderId, requestId: asked.id }),
      })

    const tooEarly = await startDownload(ref.resourceRef, 'request-download-early')
    expect(tooEarly.status).toBe(409)
    expect(await tooEarly.json()).toMatchObject({ type: expect.stringContaining('/problems/request-not-fulfillable') })

    await api(`/api/requests/${asked.id}/approval`, admin, { method: 'PUT' })
    expect((await startDownload(otherRef.resourceRef, 'request-download-other')).status).toBe(409)
    const assigned = nextWsMessage(agent)
    const started = await startDownload(ref.resourceRef, 'request-download')
    expect(started.status).toBe(201)
    const download = (await started.json()) as { id: string }
    const { uploadToken } = JSON.parse(await assigned) as { uploadToken: string }

    const inProgress = (await (await api(`/api/requests/${asked.id}?include=download`, alice)).json()) as RequestBody
    expect(inProgress).toMatchObject({
      status: 'approved',
      download: {
        id: download.id,
        status: 'submitted',
        stage: 'downloading',
        storageUploadedBytes: 0,
        downloadBps: 0,
        storageUploadBps: 0,
      },
    })

    const uploaded = await app.fetch(
      new Request(`https://app.test/api/downloads/${download.id}/manifest`, {
        method: 'PUT',
        headers: { Authorization: `Bearer ${uploadToken}`, 'content-type': 'application/json' },
        body: JSON.stringify({ files: [{ path: 'Film 9001.mkv', sizeBytes: 1_000 }], partSizeBytes: 1_000 }),
      }),
      testEnv,
    )
    expect(uploaded.status).toBe(200)
    const done = (await (await api(`/api/requests/${asked.id}?include=download`, alice)).json()) as RequestBody
    expect(done).toMatchObject({ status: 'completed', download: { status: 'completed', totalBytes: 1_000 } })

    const deps = createDeps(testEnv)
    await deps.events.publish(
      downloadCompleted({ downloadId: download.id, requestId: asked.id, releaseTitle: 'Film.9001.2160p' }),
    )
    await deps.events.publish(fileFiled({ fileId: crypto.randomUUID(), downloadId: download.id }))
    const again = (await (await api(`/api/requests/${asked.id}?include=download`, alice)).json()) as RequestBody
    expect(again).toMatchObject({ status: 'completed', download: { id: download.id, status: 'completed' } })
    expect(await env.DB.prepare(`SELECT COUNT(*) AS n FROM jobs WHERE kind = 'event_delivery'`).first('n')).toBe(0)
    agent.close(1000, 'done')
  })

  it('a request still completes when filing its download had to be retried', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    vi.spyOn(console, 'info').mockImplementation(() => undefined)
    const bound = await api('/api/account/notification-channel', alice, {
      method: 'PUT',
      body: JSON.stringify({
        kind: 'ntfy',
        config: { topic: 'alice-alerts' },
        language: 'en',
        events: ['request-completed'],
      }),
    })
    const channelId = ((await bound.json()) as { channel: { id: string } }).channel.id
    const completedNotices = async () =>
      (
        await env.DB.prepare(
          `SELECT COUNT(*) AS n FROM notification_channel_deliveries WHERE channel_id = ? AND event = 'request-completed'`,
        )
          .bind(channelId)
          .first<{ n: number }>()
      )?.n

    const asked = (await (await request(alice, { mediaKey: 'tmdb:movie:9002' })).json()) as RequestBody
    await api(`/api/requests/${asked.id}/approval`, admin, { method: 'PUT' })
    const { downloaderId } = await configureDownloads(admin)
    const agent = await connectAgent(admin, downloaderId)
    const release = { title: 'Film.9002.1080p', magnetUrl: 'magnet:?xt=urn:btih:facefeed' } as IndexerSearchItem
    const ref = await issueTorrentResourceRef(RESOURCE_REF_SECRET, admin.userId, 'tmdb:movie:9002', release)
    const assigned = nextWsMessage(agent)
    const started = await api('/api/downloads', admin, {
      method: 'POST',
      headers: { 'Idempotency-Key': 'filing-retried' },
      body: JSON.stringify({ resourceRef: ref.resourceRef, downloaderId, requestId: asked.id }),
    })
    expect(started.status).toBe(201)
    const download = (await started.json()) as { id: string }
    const { uploadToken } = JSON.parse(await assigned) as { uploadToken: string }
    unfoundFiles = 1
    const held: Array<{ type: string; jobId?: string }> = []
    const queueEnv = {
      ...testEnv,
      JOBS: { send: async (message: { type: string }) => void held.push(message) },
    } as unknown as typeof testEnv
    const uploaded = await app.fetch(
      new Request(`https://app.test/api/downloads/${download.id}/manifest`, {
        method: 'PUT',
        headers: { Authorization: `Bearer ${uploadToken}`, 'content-type': 'application/json' },
        body: JSON.stringify({ files: [{ path: 'Film 9002.mkv', sizeBytes: 1_000 }], partSizeBytes: 1_000 }),
      }),
      queueEnv,
    )
    expect(uploaded.status).toBe(200)
    expect(unfoundFiles).toBe(0)
    const waiting = (await (await api(`/api/requests/${asked.id}?include=download`, alice)).json()) as RequestBody
    expect(waiting).toMatchObject({ status: 'approved', download: { status: 'completed' } })
    expect(await completedNotices()).toBe(0)
    const kept = await env.DB.prepare(`SELECT id, payload FROM jobs WHERE kind = 'event_delivery'`).all<{
      id: string
      payload: string
    }>()
    expect(kept.results).toHaveLength(1)
    expect(JSON.parse(kept.results[0]?.payload ?? '{}')).toMatchObject({ subscriber: 'library.file-downloaded-file' })

    const jobId = kept.results[0]?.id as string
    const message = held.find((sent) => sent.type === 'job' && sent.jobId === jobId)
    expect(message).toBeDefined()
    const deliver = async () => {
      const ack = vi.fn()
      const batch = { messages: [{ id: 'm1', body: message, ack, retry: vi.fn() }] }
      await worker.queue(batch as unknown as Parameters<typeof worker.queue>[0], queueEnv)
      expect(ack).toHaveBeenCalled()
    }
    await deliver()
    expect(await env.DB.prepare('SELECT status FROM jobs WHERE id = ?').bind(jobId).first('status')).toBe('succeeded')

    const done = (await (await api(`/api/requests/${asked.id}?include=download`, alice)).json()) as RequestBody
    expect(done).toMatchObject({ status: 'completed' })
    expect(await completedNotices()).toBe(1)
    await deliver()
    expect(await completedNotices()).toBe(1)
    agent.close(1000, 'done')
    warn.mockRestore()
    error.mockRestore()
  })

  it('tells open pages when a download with no request files its file after the download completed [spec: downloads/tasks/progress/late-filing-shown]', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    vi.spyOn(console, 'info').mockImplementation(() => undefined)
    const { downloaderId } = await configureDownloads(admin)
    const agent = await connectAgent(admin, downloaderId)
    const release = { title: 'Film.9004.1080p', magnetUrl: 'magnet:?xt=urn:btih:beefdead' } as IndexerSearchItem
    const ref = await issueTorrentResourceRef(RESOURCE_REF_SECRET, admin.userId, 'tmdb:movie:9004', release)
    const assigned = nextWsMessage(agent)
    const started = await api('/api/downloads', admin, {
      method: 'POST',
      headers: { 'Idempotency-Key': 'late-filing-shown' },
      body: JSON.stringify({ resourceRef: ref.resourceRef, downloaderId }),
    })
    expect(started.status).toBe(201)
    const download = (await started.json()) as { id: string }
    const { uploadToken } = JSON.parse(await assigned) as { uploadToken: string }
    unfoundFiles = 1
    const held: Array<{ type: string; jobId?: string }> = []
    const queueEnv = {
      ...testEnv,
      JOBS: { send: async (message: { type: string }) => void held.push(message) },
    } as unknown as typeof testEnv
    const uploaded = await app.fetch(
      new Request(`https://app.test/api/downloads/${download.id}/manifest`, {
        method: 'PUT',
        headers: { Authorization: `Bearer ${uploadToken}`, 'content-type': 'application/json' },
        body: JSON.stringify({ files: [{ path: 'Film 9004.mkv', sizeBytes: 1_000 }], partSizeBytes: 1_000 }),
      }),
      queueEnv,
    )
    expect(uploaded.status).toBe(200)
    expect(unfoundFiles).toBe(0)
    const kept = await env.DB.prepare(`SELECT id, payload FROM jobs WHERE kind = 'event_delivery'`).all<{
      id: string
      payload: string
    }>()
    expect(kept.results).toHaveLength(1)
    expect(JSON.parse(kept.results[0]?.payload ?? '{}')).toMatchObject({ subscriber: 'library.file-downloaded-file' })
    const jobId = kept.results[0]?.id as string
    const message = held.find((sent) => sent.type === 'job' && sent.jobId === jobId)
    expect(message).toBeDefined()

    const opened = await api('/api/live', alice, { headers: { Upgrade: 'websocket' } })
    expect(opened.status).toBe(101)
    const socket = opened.webSocket as WebSocket
    socket.accept()
    const frames: string[] = []
    socket.addEventListener('message', (event) => frames.push(String(event.data)))
    const changes = () =>
      frames.flatMap((frame) => {
        try {
          const event = JSON.parse(frame) as { type?: string; id?: string }
          return event.type === 'download.changed' && event.id === download.id ? [event] : []
        } catch {
          return []
        }
      })
    expect(changes()).toEqual([])

    const deliver = async () => {
      const ack = vi.fn()
      const batch = { messages: [{ id: 'm1', body: message, ack, retry: vi.fn() }] }
      await worker.queue(batch as unknown as Parameters<typeof worker.queue>[0], queueEnv)
      expect(ack).toHaveBeenCalled()
    }
    await deliver()
    expect(await env.DB.prepare('SELECT status FROM jobs WHERE id = ?').bind(jobId).first('status')).toBe('succeeded')
    await expect.poll(() => changes().length).toBe(1)
    expect(changes()[0]).toEqual({ type: 'download.changed', id: download.id })

    socket.close(1000, 'done')
    agent.close(1000, 'done')
    warn.mockRestore()
    error.mockRestore()
  })

  it('tells the requester once of a failed download, however often its failure is delivered', async () => {
    const bound = await api('/api/account/notification-channel', alice, {
      method: 'PUT',
      body: JSON.stringify({
        kind: 'ntfy',
        config: { topic: 'alice-alerts' },
        language: 'en',
        events: ['download-failed'],
      }),
    })
    const channelId = ((await bound.json()) as { channel: { id: string } }).channel.id
    const routed = await api('/api/notification-routes/download-failed/requester', admin, {
      method: 'PUT',
      body: JSON.stringify({ enabled: true }),
    })
    expect(routed.status).toBe(200)
    const asked = (await (await request(alice, { mediaKey: 'tmdb:movie:9003' })).json()) as RequestBody
    const deps = createDeps(testEnv)
    const failed = downloadFailed({
      downloadId: crypto.randomUUID(),
      requestId: asked.id,
      title: 'Film.9003',
      error: 'no peers',
    })
    await deps.events.publish(failed)
    await deps.events.publish(failed)
    const notices = await env.DB.prepare(
      `SELECT COUNT(*) AS n FROM notification_channel_deliveries WHERE channel_id = ? AND event = 'download-failed'`,
    )
      .bind(channelId)
      .first('n')
    expect(notices).toBe(1)
  })

  it('a season request refuses a release for another season', async () => {
    const created = await request(alice, { mediaKey: 'tmdb:tv:1399', seasonNumber: 2 })
    expect(created.status).toBe(201)
    const asked = (await created.json()) as RequestBody
    await api(`/api/requests/${asked.id}/approval`, admin, { method: 'PUT' })
    const { downloaderId } = await configureDownloads(admin)
    const startDownload = async (title: string, key: string) => {
      const release = { title, magnetUrl: 'magnet:?xt=urn:btih:feedface' } as IndexerSearchItem
      const ref = await issueTorrentResourceRef(RESOURCE_REF_SECRET, admin.userId, 'tmdb:tv:1399', release)
      return api('/api/downloads', admin, {
        method: 'POST',
        headers: { 'Idempotency-Key': key },
        body: JSON.stringify({ resourceRef: ref.resourceRef, downloaderId, requestId: asked.id }),
      })
    }

    const wrongSeason = await startDownload('Fake.Series.1399.S01.1080p', 'request-download-wrong-season')
    expect(wrongSeason.status).toBe(409)
    expect(await wrongSeason.json()).toMatchObject({
      type: expect.stringContaining('/problems/request-season-mismatch'),
      detail: expect.stringContaining('season 2'),
    })
    const unmarked = await startDownload('Fake.Series.1399.1080p', 'request-download-no-season')
    expect(unmarked.status).toBe(409)
    expect(
      (await (await api(`/api/requests/${asked.id}?include=download`, alice)).json()) as RequestBody,
    ).toMatchObject({ status: 'approved', download: null })

    expect((await startDownload('Fake.Series.1399.S01-S03.1080p', 'request-download-pack')).status).toBe(201)
  })

  it('resumes the requests held up for want of a downloader once a node connects [spec: requests/resumes-with-downloader]', async () => {
    const held = crypto.randomUUID()
    const other = crypto.randomUUID()
    await insertRequest({
      id: held,
      userId: alice.userId,
      itemId: await requestedItemId('tmdb:movie:9010', 'Film 9010'),
      status: 'approved',
    }).run()
    await insertRequest({
      id: other,
      userId: alice.userId,
      itemId: await requestedItemId('tmdb:movie:9011', 'Film 9011'),
      status: 'approved',
    }).run()
    const repo = createDeps(testEnv).requestsRepo
    const later = Date.now() + 86_400_000
    const wait = (id: string, fulfilmentMessage: string) =>
      repo.setFulfilment(
        id,
        { fulfilment: 'failed', fulfilmentMessage, lastSearchedAt: Date.now(), nextSearchAt: later },
        Date.now(),
      )
    await wait(held, 'downloader-not-set-up')
    await wait(other, 'no-storage')

    const { downloaderId } = await configureDownloads(admin)
    expect(await repo.get(held)).toMatchObject({ fulfilmentMessage: 'downloader-not-set-up' })
    const queuedBefore = queuedBackgroundMessages().filter(isRequestFulfilment).length
    const ws = await connectAgent(admin, downloaderId)

    const resumed = await repo.get(held)
    expect(resumed?.fulfilmentMessage).not.toBe('downloader-not-set-up')
    expect(resumed?.nextSearchAt).toBeLessThan(later)
    expect(queuedBackgroundMessages().filter(isRequestFulfilment).slice(queuedBefore)).toEqual([
      expect.objectContaining({ type: 'request_fulfilment', requestId: held }),
    ])
    expect(await repo.get(other)).toMatchObject({ fulfilmentMessage: 'no-storage', nextSearchAt: later })
    ws.close(1000, 'done')
  })

  it('approving a request asks automatic fulfilment to find its release [spec: requests/approval-fulfils]', async () => {
    const asked = (await (await request(alice, { mediaKey: 'tmdb:movie:9010' })).json()) as RequestBody
    const sent: unknown[] = []
    const queueEnv = {
      ...testEnv,
      JOBS: {
        send: async (message: unknown) => {
          sent.push(message)
        },
      },
    } as unknown as typeof testEnv
    const approved = await api(`/api/requests/${asked.id}/approval`, admin, { method: 'PUT' }, queueEnv)
    expect(approved.status).toBe(200)
    expect(sent).toEqual([expect.objectContaining({ type: 'request_fulfilment', requestId: asked.id })])

    // workaround: https://github.com/bonaysoft/airtrove/issues/690
    await env.DB.prepare(`DELETE FROM site_settings WHERE key = 'metadata_busy_until'`).run()

    const ack = vi.fn()
    await worker.queue(
      { messages: [{ body: sent[0], ack, retry: vi.fn() }] } as unknown as MessageBatch<never>,
      testEnv,
    )
    expect(ack).toHaveBeenCalled()
    const seen = (await (await api(`/api/requests/${asked.id}`, alice)).json()) as RequestBody & {
      stage: string
      fulfilmentMessage: string | null
    }
    expect(seen).toMatchObject({
      status: 'approved',
      stage: 'failed',
      fulfilmentMessage: 'no-indexer',
      fulfilmentDetail: null,
    })
    const attention = (await (await api('/api/requests?group=attention', admin)).json()) as { items: RequestBody[] }
    expect(attention.items.map((item) => item.id)).toEqual([asked.id])

    const repo = createDeps(testEnv).requestsRepo
    await repo.setFulfilment(
      asked.id,
      {
        fulfilment: 'waiting',
        fulfilmentMessage: 'no-release',
        fulfilmentDetail: { found: 5, rejections: ['too-few-seeders', 'tier-not-wanted'] },
        lastSearchedAt: Date.now(),
        nextSearchAt: Date.now() + 60_000,
      },
      Date.now(),
    )
    expect(await (await api(`/api/requests/${asked.id}`, admin)).json()).toMatchObject({
      fulfilmentMessage: 'no-release',
      fulfilmentDetail: { found: 5, rejections: ['too-few-seeders', 'tier-not-wanted'] },
    })
    await repo.setFulfilment(
      asked.id,
      { fulfilment: 'waiting', fulfilmentMessage: 'not-released', lastSearchedAt: null, nextSearchAt: null },
      Date.now(),
    )
    expect(await (await api(`/api/requests/${asked.id}`, admin)).json()).toMatchObject({ fulfilmentDetail: null })
    const searched = await api(`/api/requests/${asked.id}/fulfilment`, alice, { method: 'DELETE' })
    expect(searched.status).toBe(204)
    expect(await (await api(`/api/requests/${asked.id}`, alice)).json()).toMatchObject({
      status: 'approved',
      fulfilmentMessage: null,
    })
  })

  it('approving a waiting request again searches it now, though an earlier download finished [spec: requests/reapproval-searches-now]', async () => {
    const asked = (await (await request(alice, { mediaKey: 'tmdb:movie:9012' })).json()) as RequestBody
    await api(`/api/requests/${asked.id}/approval`, admin, { method: 'PUT' })
    const { downloaderId } = await configureDownloads(admin)
    const finished = Date.now() - 86_400_000
    await env.DB.prepare(
      `INSERT INTO downloads (id, user_id, idempotency_key, request_hash, resource_ref, resource_key,
         downloader_id, spec_json, status, request_id, completed_at, created_at, updated_at)
       VALUES (?, ?, ?, 'hash', 'ref', 'tmdb:movie:9012', ?, ?, 'completed', ?, ?, ?, ?)`,
    )
      .bind(
        crypto.randomUUID(),
        admin.userId,
        `key-${asked.id}`,
        downloaderId,
        JSON.stringify({ sourceType: 'magnet', uri: `magnet:?xt=urn:btih:${'c'.repeat(40)}`, title: 'Film.9012' }),
        asked.id,
        finished,
        finished,
        finished,
      )
      .run()
    const tomorrow = Date.now() + 86_400_000
    await createDeps(testEnv).requestsRepo.setFulfilment(
      asked.id,
      { fulfilment: 'waiting', fulfilmentMessage: 'no-release', lastSearchedAt: Date.now(), nextSearchAt: tomorrow },
      Date.now(),
    )
    const sent: unknown[] = []
    const queueEnv = {
      ...testEnv,
      JOBS: {
        send: async (message: unknown) => {
          sent.push(message)
        },
      },
    } as unknown as typeof testEnv

    const approved = await api(`/api/requests/${asked.id}/approval`, admin, { method: 'PUT' }, queueEnv)

    expect(approved.status).toBe(200)
    expect(sent).toEqual([expect.objectContaining({ type: 'request_fulfilment', requestId: asked.id })])
    expect(await approved.json()).toMatchObject({ status: 'approved', stage: 'searching', fulfilmentMessage: null })
  })

  it('a release an administrator picks starts the download for the requester, who can cancel it [spec: requests/manual-pick, requests/cancel]', async () => {
    const asked = (await (await request(alice, { mediaKey: 'tmdb:movie:9011' })).json()) as RequestBody
    await api(`/api/requests/${asked.id}/approval`, admin, { method: 'PUT' })
    const { downloaderId, storageId } = await configureDownloads(admin)
    const agent = await connectAgent(admin, downloaderId)
    const release = { title: 'Film.9011.1080p.WEB-DL', magnetUrl: `magnet:?xt=urn:btih:${'a'.repeat(40)}` }
    const refFor = async (session: Session) =>
      (
        await issueTorrentResourceRef(RESOURCE_REF_SECRET, session.userId, 'tmdb:movie:9011', {
          ...release,
        } as IndexerSearchItem)
      ).resourceRef
    const pick = (session: Session, resourceRef: string, key: string) =>
      api('/api/downloads', session, {
        method: 'POST',
        headers: { 'Idempotency-Key': key },
        body: JSON.stringify({ resourceRef, storageId, requestId: asked.id }),
      })
    expect((await pick(alice, await refFor(alice), 'pick-forbidden')).status).toBe(403)
    const assigned = nextWsMessage(agent)
    const picked = await pick(admin, await refFor(admin), 'pick-manual')
    expect(picked.status).toBe(201)
    await assigned
    const linked = (await (await api(`/api/requests/${asked.id}?include=download`, alice)).json()) as RequestBody & {
      stage: string
    }
    expect(linked).toMatchObject({ stage: 'downloading', download: { status: 'submitted' } })
    const downloadId = linked.download?.id as string
    expect((await api(`/api/downloads/${downloadId}`, admin)).status).toBe(200)
    expect((await pick(admin, await refFor(admin), 'pick-again')).status).toBe(409)

    expect((await api(`/api/requests/${asked.id}/cancellation`, bob, { method: 'PUT' })).status).toBe(404)
    const cancelled = await api(`/api/requests/${asked.id}/cancellation`, alice, { method: 'PUT' })
    expect(cancelled.status).toBe(204)
    expect((await api(`/api/requests/${asked.id}`, alice)).status).toBe(404)
    const download = (await (await api(`/api/downloads/${downloadId}`, admin)).json()) as { status: string }
    expect(download.status).toBe('canceled')
    expect((await api(`/api/requests/${asked.id}/cancellation`, alice, { method: 'PUT' })).status).toBe(404)
    agent.close(1000, 'done')
  })

  it('cancelling a season request cancels every download started for it and no other [spec: requests/cancel]', async () => {
    const season = async (seasonNumber: number) => {
      const asked = (await (await request(alice, { mediaKey: 'tmdb:tv:7095', seasonNumber })).json()) as RequestBody
      await api(`/api/requests/${asked.id}/approval`, admin, { method: 'PUT' })
      return asked
    }
    const asked = await season(2)
    const other = await season(3)
    const { downloaderId, storageId } = await configureDownloads(admin)
    const agent = await connectAgent(admin, downloaderId)
    const deps = createDeps(testEnv)
    const start = async (requestId: string, title: string, hash: string) => {
      const release = { title, magnetUrl: `magnet:?xt=urn:btih:${hash.repeat(40)}` } as IndexerSearchItem
      const ref = await issueTorrentResourceRef(RESOURCE_REF_SECRET, admin.userId, 'tmdb:tv:7095', release)
      const actor = { userId: admin.userId, isAdmin: true }
      return (await createDownload(deps, testEnv, actor, `cancel-all-${hash}`, { ...ref, storageId, requestId })).id
    }
    const pack = await start(asked.id, 'Show.7095.S02.1080p.WEB-DL', 'a')
    const episodes = [
      await start(asked.id, 'Show.7095.S02E05.1080p.WEB-DL', 'b'),
      await start(asked.id, 'Show.7095.S02E06.1080p.WEB-DL', 'c'),
    ]
    const untouched = await start(other.id, 'Show.7095.S03.1080p.WEB-DL', 'd')
    const statusOf = async (id: string) =>
      ((await (await api(`/api/downloads/${id}`, admin)).json()) as { status: string }).status

    expect((await api(`/api/requests/${asked.id}/cancellation`, alice, { method: 'PUT' })).status).toBe(204)
    expect((await api(`/api/requests/${asked.id}`, alice)).status).toBe(404)
    for (const id of [pack, ...episodes]) expect(await statusOf(id)).toBe('canceled')
    expect(await statusOf(untouched)).not.toBe('canceled')
    expect((await api(`/api/requests/${other.id}?include=download`, alice)).status).toBe(200)
    agent.close(1000, 'done')
  })

  it('reports upstream metadata read failures as unavailable instead of 500 when following [spec: requests/metadata-unavailable]', async () => {
    const airmeta = 'https://airmeta-down.app.test'
    const downEnv = { ...testEnv, AIRMETA_ORIGIN: airmeta, AIRMETA_LISTING_CACHE: 'off' }
    const musicStatus = 502
    let bookStatus = 502
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = new URL(input instanceof Request ? input.url : input.toString())
        if (url.origin === airmeta && url.pathname === '/api/mirrors/providers') {
          return json({ providers: [{ id: 'musicbrainz' }, { id: 'openlibrary' }, { id: 'doubanbook' }] })
        }
        if (
          url.origin === airmeta &&
          (url.pathname.startsWith('/api/music/recordings/') || url.pathname.startsWith('/api/music/artists/'))
        ) {
          return new Response(null, { status: musicStatus })
        }
        if (url.origin === airmeta && url.pathname.startsWith('/api/book/')) {
          return new Response(null, { status: bookStatus })
        }
        return new Response(null, { status: 404 })
      }),
    )

    const artist = await api(
      '/api/subscriptions/airmeta%3Aartist%3Amb-a74b1b7f-71a5-4011-9441-d0b5e4122711',
      alice,
      { method: 'PUT', body: JSON.stringify({ mode: 'notify' }) },
      downEnv,
    )
    expect(artist.status).toBe(502)
    expect(await artist.json()).toMatchObject({
      type: expect.stringContaining('/problems/upstream-unavailable'),
      detail: expect.stringContaining('try again'),
    })

    const author = await api(
      '/api/subscriptions/airmeta%3Aauthor%3Aol-OL31353A',
      alice,
      { method: 'PUT', body: JSON.stringify({ mode: 'notify' }) },
      downEnv,
    )
    expect(author.status).toBe(502)
    expect(await author.json()).toMatchObject({
      type: expect.stringContaining('/problems/upstream-unavailable'),
      detail: expect.stringContaining('try again'),
    })

    bookStatus = 404
    expect(
      (
        await api(
          '/api/subscriptions/airmeta%3Aauthor%3Aol-OL31353A',
          alice,
          { method: 'PUT', body: JSON.stringify({ mode: 'notify' }) },
          downEnv,
        )
      ).status,
    ).toBe(404)
  })
})
