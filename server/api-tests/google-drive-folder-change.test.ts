import { createExecutionContext, env } from 'cloudflare:test'
import { app } from '@server/app'
import { createDeps } from '@server/composition'
import { jobHandlers } from '@server/job-handlers'
import { runJob } from '@server/modules/platform'
import worker from '@server/worker'
import type { StorageScan } from '@shared/types/library'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { fileVideo, testLibrary } from './library-fixtures'
import { connectNode } from './node-session'
import { seedProLicense } from './pro-license'
import { sessionCookie, sessionInsert } from './sessions'
import { nextWsMessage, torrentRef } from './storage-node'

const DRIVE_ORIGIN = 'https://drive.folder-change.test'
const FOLDER_MIME = 'application/vnd.google-apps.folder'
const testEnv = { ...env }

beforeEach(seedProLicense)
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

function appFetch(url: string, init?: RequestInit & { cookie?: string }) {
  const headers = new Headers(init?.headers)
  if (init?.body && !headers.has('content-type')) headers.set('content-type', 'application/json')
  if (init?.cookie) headers.set('cookie', init.cookie)
  const target = url.startsWith('https://') ? url : `https://app.test${url}`
  return app.fetch(new Request(target, { ...init, headers }), testEnv)
}

const apiFetch = appFetch

async function signIn(label: string, role: 'admin' | 'user') {
  const userId = crypto.randomUUID()
  const token = crypto.randomUUID()
  const name = `${label}-${crypto.randomUUID().slice(0, 8)}`
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO users
        (id, name, email, role, disabled, created_at, updated_at)
       VALUES (?, ?, ?, ?, 0, ?, ?)`,
    ).bind(userId, name, `${name}@app.test`, role, Date.now(), Date.now()),
    sessionInsert(env.DB, userId, token),
  ])
  return { userId, name, cookie: await sessionCookie(token) }
}

function tmdb(url: URL): Response {
  const path = url.pathname.replace(/^\/3/u, '')
  if (path.includes('/genre/')) return Response.json({ genres: [] })
  if (path === '/search/multi') {
    const query = url.searchParams.get('query') ?? ''
    if (/inception/iu.test(query)) {
      return Response.json({
        results: [
          { id: 27205, media_type: 'movie', title: 'Inception', release_date: '2010-07-16', poster_path: '/in.jpg' },
        ],
      })
    }
    return Response.json({ results: [] })
  }
  if (path === '/movie/27205') {
    return Response.json({
      id: 27205,
      title: 'Inception',
      release_date: '2010-07-16',
      runtime: 148,
      poster_path: '/in.jpg',
      external_ids: { imdb_id: 'tt1375666' },
    })
  }
  return new Response('not found', { status: 404 })
}

type StubFolder = { id: string; name: string; parentId: string | null; trashed: boolean }
type StubFile = {
  id: string
  name: string
  mimeType: string
  parentId: string
  content: Uint8Array
  version: string
  trashed: boolean
}

function fileResponse(file: StubFile, range: string | null): Response {
  const content = file.content
  const total = content.length
  const match = /^bytes=(\d+)-(\d*)$/u.exec(range ?? '')
  if (match) {
    const start = Number(match[1])
    const end = match[2] ? Math.min(Number(match[2]), total - 1) : total - 1
    if (start >= total || start > end) {
      return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${total}` } })
    }
    const slice = content.slice(start, end + 1)
    const body = slice.buffer.slice(slice.byteOffset, slice.byteOffset + slice.byteLength) as ArrayBuffer
    return new Response(body, {
      status: 206,
      headers: {
        'Content-Type': file.mimeType,
        'Content-Length': String(slice.length),
        'Content-Range': `bytes ${start}-${end}/${total}`,
        'Accept-Ranges': 'bytes',
      },
    })
  }
  return new Response(content.buffer as ArrayBuffer, {
    status: 200,
    headers: {
      'Content-Type': file.mimeType,
      'Content-Length': String(total),
      'Accept-Ranges': 'bytes',
    },
  })
}

function createDrive(origin: string) {
  const folders = new Map<string, StubFolder>()
  const files = new Map<string, StubFile>()
  const createdFolders: Array<{ id: string; name: string; parentId: string }> = []
  const trashed: string[] = []
  const queries: string[] = []
  let sessions = 0
  folders.set('A', { id: 'A', name: 'A', parentId: null, trashed: false })
  folders.set('B', { id: 'B', name: 'B', parentId: null, trashed: false })

  function addFolder(id: string, name: string, parentId: string) {
    folders.set(id, { id, name, parentId, trashed: false })
    return id
  }

  function addFile(
    id: string,
    parentId: string,
    name: string,
    content: string,
    mimeType = 'video/x-matroska',
    version = '1',
  ) {
    files.set(id, {
      id,
      name,
      mimeType,
      parentId,
      content: new TextEncoder().encode(content),
      version,
      trashed: false,
    })
    return id
  }

  function listing(query: string) {
    const name = /name = '((?:[^'\\]|\\.)*)'/u.exec(query)?.[1]?.replace(/\\'/gu, "'").replace(/\\\\/gu, '\\')
    const parent = /'((?:[^'\\]|\\.)*)' in parents/u.exec(query)?.[1]?.replace(/\\'/gu, "'").replace(/\\\\/gu, '\\')
    const folderOnly = query.includes(`mimeType = '${FOLDER_MIME}'`)
    const notFolder = query.includes(`mimeType != '${FOLDER_MIME}'`)
    const entries: Array<Record<string, unknown>> = []
    if (!notFolder) {
      for (const folder of folders.values()) {
        if (!folder.trashed && folder.parentId === parent && (name === undefined || folder.name === name)) {
          entries.push({ id: folder.id, name: folder.name, mimeType: FOLDER_MIME })
        }
      }
    }
    if (!folderOnly) {
      for (const file of files.values()) {
        if (!file.trashed && file.parentId === parent && (name === undefined || file.name === name)) {
          entries.push({
            id: file.id,
            name: file.name,
            mimeType: file.mimeType,
            size: String(file.content.length),
            version: file.version,
          })
        }
      }
    }
    return entries
  }

  async function handle(request: Request): Promise<Response> {
    const url = new URL(request.url)
    if (url.pathname === '/token') return Response.json({ access_token: 'access-token' })
    if (url.pathname === '/drive/v3/about') {
      return Response.json({
        user: { permissionId: 'account', emailAddress: 'owner@example.test' },
        storageQuota: { limit: '1000000', usage: '4000' },
      })
    }
    if (url.pathname === '/drive/v3/changes/startPageToken') return Response.json({ startPageToken: 'start-token' })
    if (url.pathname === '/drive/v3/changes') {
      return Response.json({
        changes: [],
        newStartPageToken: url.searchParams.get('pageToken') ?? 'start-token',
      })
    }
    if (url.pathname === '/drive/v3/files' && request.method === 'GET') {
      const query = url.searchParams.get('q') ?? ''
      queries.push(query)
      return Response.json({ files: listing(query) })
    }
    if (url.pathname === '/drive/v3/files' && request.method === 'POST') {
      const body = (await request.json()) as { name: string; mimeType: string; parents?: string[] }
      const id = `created-${createdFolders.length + 1}`
      const parentId = body.parents?.[0] ?? 'root'
      folders.set(id, { id, name: body.name, parentId, trashed: false })
      createdFolders.push({ id, name: body.name, parentId })
      return Response.json({ id })
    }
    if (url.pathname.startsWith('/drive/v3/files/') && request.method === 'GET') {
      const id = decodeURIComponent(url.pathname.slice('/drive/v3/files/'.length))
      if (url.searchParams.get('alt') === 'media') {
        const file = files.get(id)
        if (!file || file.trashed) return new Response(null, { status: 404 })
        return fileResponse(file, request.headers.get('Range'))
      }
      if (id === 'root') return Response.json({ id: 'my-drive-id', mimeType: FOLDER_MIME, trashed: false })
      const folder = folders.get(id)
      if (folder) return Response.json({ id: folder.id, mimeType: FOLDER_MIME, trashed: folder.trashed })
      const file = files.get(id)
      if (file) {
        return Response.json({
          id: file.id,
          name: file.name,
          mimeType: file.mimeType,
          size: String(file.content.length),
          version: file.version,
        })
      }
      return new Response(null, { status: 404 })
    }
    if (url.pathname.startsWith('/drive/v3/files/') && request.method === 'PATCH') {
      const id = decodeURIComponent(url.pathname.slice('/drive/v3/files/'.length))
      const body = (await request.json()) as { trashed?: boolean }
      if (body.trashed) {
        const file = files.get(id)
        if (file) {
          file.trashed = true
          trashed.push(id)
        }
        const folder = folders.get(id)
        if (folder) folder.trashed = true
      }
      return Response.json({ id, trashed: body.trashed ?? false })
    }
    if (url.pathname === '/upload/drive/v3/files' && (request.method === 'POST' || request.method === 'PATCH')) {
      sessions += 1
      return new Response(null, { status: 200, headers: { Location: `${origin}/upload/session/${sessions}` } })
    }
    return new Response(`Unhandled Drive request ${request.method} ${url.pathname}${url.search}`, { status: 500 })
  }

  return { handle, addFolder, addFile, folders, files, createdFolders, trashed, queries }
}

function stubDriveFetch(drive: ReturnType<typeof createDrive>) {
  const originalFetch = globalThis.fetch
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(input, init)
    const url = new URL(request.url)
    if (url.pathname === '/api/mirrors/providers') return Response.json({ items: [] })
    if (url.hostname === 'api.themoviedb.org') return tmdb(url)
    if (url.origin === DRIVE_ORIGIN) return drive.handle(request)
    return originalFetch(input, init)
  })
}

async function configureDrive() {
  const admin = await signIn('admin', 'admin')
  const source = await apiFetch('/api/media-sources', {
    method: 'POST',
    cookie: admin.cookie,
    body: JSON.stringify({
      description: 'TMDB',
      kind: 'tmdb',
      connection: 'direct',
      credentials: { apiKey: 'tmdb-token' },
      options: { language: 'en-US' },
      enabled: true,
    }),
  })
  expect(source.status).toBe(201)
  const created = await apiFetch('/api/storages', {
    method: 'POST',
    cookie: admin.cookie,
    body: JSON.stringify({
      name: 'Drive',
      kind: 'google_drive',
      endpoint: DRIVE_ORIGIN,
      bucket: 'A',
      credentials: {
        clientId: 'client',
        clientSecret: 'secret',
        refreshToken: 'refresh',
        tokenEndpoint: `${DRIVE_ORIGIN}/token`,
      },
    }),
  })
  expect(created.status, await created.clone().text()).toBe(201)
  const storage = (await created.json()) as { id: string; name: string; bucket: string }
  const etag = created.headers.get('ETag')
  expect(etag).toBeTruthy()
  return { admin, storage, etag: etag as string }
}

async function createDriveStorage(cookie: string, name: string, bucket: string) {
  const res = await apiFetch('/api/storages', {
    method: 'POST',
    cookie,
    body: JSON.stringify({
      name,
      kind: 'google_drive',
      endpoint: DRIVE_ORIGIN,
      bucket,
      credentials: {
        clientId: 'client',
        clientSecret: 'secret',
        refreshToken: 'refresh',
        tokenEndpoint: `${DRIVE_ORIGIN}/token`,
      },
    }),
  })
  expect(res.status, await res.clone().text()).toBe(201)
  return (await res.json()) as { id: string; name: string; bucket: string }
}

async function patchFolder(instance: Awaited<ReturnType<typeof configureDrive>>, bucket: string) {
  const res = await apiFetch(`/api/storages/${instance.storage.id}`, {
    method: 'PATCH',
    cookie: instance.admin.cookie,
    headers: { 'If-Match': instance.etag, 'Content-Type': 'application/merge-patch+json' },
    body: JSON.stringify({ bucket }),
  })
  expect(res.status, await res.clone().text()).toBe(200)
  instance.etag = res.headers.get('ETag') as string
}

async function runStorageScan(jobId: string) {
  const deps = createDeps(testEnv)
  for (let page = 0; page < 20; page += 1) {
    await runJob(deps, jobId, jobHandlers(testEnv, deps))
    const job = await deps.jobsRepo.get(jobId)
    if (job?.status !== 'queued') return
  }
  throw new Error('The storage scan did not finish.')
}

async function scanStorage(cookie: string, storageId: string, mode: 'full' | 'incremental' = 'incremental') {
  const created = await app.fetch(
    new Request('https://app.test/api/storage-scans', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ storageId, mode }),
    }),
    { ...testEnv, JOBS: { send: async () => undefined } },
  )
  expect(created.status).toBe(201)
  const scan = (await created.json()) as StorageScan
  await runStorageScan(scan.id)
  return (await (await apiFetch(`/api/storage-scans/${scan.id}`, { cookie })).json()) as StorageScan
}

async function mediaFiles(cookie: string, tmdbId = 27205) {
  const res = await apiFetch(`/api/media-files?tmdbId=${tmdbId}&mediaType=movie`, { cookie })
  expect(res.status).toBe(200)
  return (await res.json()) as { items: Array<{ id: string; objectKey: string; fileName: string }> }
}

async function webStream(fileId: string, cookie: string) {
  const res = await apiFetch(`/api/media-files/${fileId}/stream`, { cookie })
  expect(res.status).toBe(200)
  return res.text()
}

function jellyfinClient(deviceId: string) {
  const authorization = (token?: string) =>
    `MediaBrowser Client="Infuse", Device="${deviceId}", DeviceId="${deviceId}", Version="8.0"${token ? `, Token="${token}"` : ''}`
  let token: string | undefined
  const request = (path: string, init?: RequestInit) => {
    const headers = new Headers(init?.headers)
    headers.set('X-Emby-Authorization', authorization(token))
    if (init?.body) headers.set('content-type', 'application/json')
    return worker.fetch(
      new Request(`https://app.test/jellyfin${path}`, { ...init, headers, redirect: 'manual' }),
      testEnv,
      createExecutionContext(),
    )
  }
  return {
    request,
    async signIn(username: string, password: string) {
      const res = await request('/Users/AuthenticateByName', {
        method: 'POST',
        body: JSON.stringify({ Username: username, Pw: password }),
      })
      if (res.status !== 200) return { status: res.status, userId: null }
      const body = (await res.json()) as { AccessToken: string; User: { Id: string } }
      token = body.AccessToken
      return { status: res.status, userId: body.User.Id }
    },
  }
}

async function createAppPassword(cookie: string) {
  const res = await apiFetch('/api/app-passwords', {
    method: 'POST',
    cookie,
    body: JSON.stringify({ name: 'Living room TV' }),
  })
  expect(res.status).toBe(201)
  return (await res.json()) as { password: string }
}

async function jellyfinStream(adminName: string, cookie: string) {
  const appPassword = await createAppPassword(cookie)
  const client = jellyfinClient(`drive-${crypto.randomUUID().slice(0, 6)}`)
  const signed = await client.signIn(adminName, appPassword.password)
  expect(signed.status).toBe(200)
  const list = await client.request(`/Users/${signed.userId}/Items?Recursive=true&IncludeItemTypes=Movie`)
  expect(list.status).toBe(200)
  const items = ((await list.json()) as { Items: Array<{ Id: string; ProviderIds: Record<string, string> }> }).Items
  const film = items.find((item) => item.ProviderIds.Tmdb === '27205')
  expect(film).toBeTruthy()
  const info = await client.request(`/Items/${film!.Id}/PlaybackInfo`, { method: 'POST', body: '{}' })
  expect(info.status).toBe(200)
  const { MediaSources } = (await info.json()) as { MediaSources: Array<{ DirectStreamUrl: string }> }
  const stream = await client.request(MediaSources[0]!.DirectStreamUrl)
  expect(stream.status).toBe(200)
  return stream.text()
}

async function stremioStream(cookie: string) {
  const installed = await apiFetch('/api/stremio-addon', { cookie })
  expect(installed.status).toBe(200)
  const { manifestUrl } = (await installed.json()) as { manifestUrl: string }
  const base = manifestUrl.replace(/\/manifest\.json$/u, '')
  const listed = await appFetch(`${base}/stream/movie/tt1375666.json`)
  expect(listed.status).toBe(200)
  const { streams } = (await listed.json()) as { streams: Array<{ url: string }> }
  expect(streams.length).toBeGreaterThan(0)
  const played = await appFetch(streams[0]!.url)
  expect(played.status).toBe(200)
  return played.text()
}

it('case 9 keeps playing folder A files after the folder changes to B and back [spec: storages/folder-change-keeps-playing]', async () => {
  const drive = createDrive(DRIVE_ORIGIN)
  drive.addFolder('movies-a', 'Movies', 'A')
  drive.addFile('film-a', 'movies-a', 'Inception (2010).mkv', 'AAAA')
  drive.addFolder('movies-b', 'Movies', 'B')
  drive.addFile('film-b', 'movies-b', 'Inception (2010).mkv', 'BBBB')
  stubDriveFetch(drive)
  const instance = await configureDrive()
  expect(await scanStorage(instance.admin.cookie, instance.storage.id)).toMatchObject({
    status: 'completed',
    addedCount: 1,
  })
  const files = await mediaFiles(instance.admin.cookie)
  expect(files.items).toHaveLength(1)
  const fileId = files.items[0]!.id
  vi.useFakeTimers({ toFake: ['Date'] })
  const expectFolderA = async (proveFresh: boolean) => {
    const plays = [
      () => webStream(fileId, instance.admin.cookie),
      () => jellyfinStream(instance.admin.name, instance.admin.cookie),
      () => stremioStream(instance.admin.cookie),
    ]
    for (const play of plays) {
      vi.advanceTimersByTime(11 * 60 * 1000)
      const before = drive.queries.length
      expect(await play()).toBe('AAAA')
      if (proveFresh) {
        const added = drive.queries.slice(before)
        expect(added.some((query) => query.includes("'A' in parents") || query.includes("'movies-a' in parents"))).toBe(
          true,
        )
        expect(
          added.every((query) => !query.includes("'B' in parents") && !query.includes("'movies-b' in parents")),
        ).toBe(true)
      }
    }
  }
  await expectFolderA(false)
  await patchFolder(instance, 'B')
  await expectFolderA(true)
  await patchFolder(instance, 'A')
  await expectFolderA(false)
})

it('case 10 opens a new download upload beneath B and shows no marker to the node [spec: storages/folder-change-keeps-playing]', async () => {
  const drive = createDrive(DRIVE_ORIGIN)
  drive.addFolder('movies-a', 'Movies', 'A')
  drive.addFolder('movies-b', 'Movies', 'B')
  stubDriveFetch(drive)
  const instance = await configureDrive()
  await patchFolder(instance, 'B')
  const downloaderRes = await apiFetch('/api/downloaders', {
    method: 'POST',
    cookie: instance.admin.cookie,
    body: JSON.stringify({ description: 'Agent', kind: 'agent', credentials: {}, options: {}, enabled: true }),
  })
  expect(downloaderRes.status).toBe(201)
  const downloader = (await downloaderRes.json()) as { id: string }
  const wsRes = await connectNode(apiFetch, instance.admin.cookie, downloader.id)
  const ws = wsRes.webSocket as WebSocket
  ws.accept()
  const welcome = nextWsMessage(ws)
  ws.send(JSON.stringify({ type: 'worker.hello', agentVersion: '2.0.0' }))
  await welcome
  const { resourceRef } = await torrentRef(instance.admin.userId)
  const assignment = nextWsMessage(ws)
  const started = await apiFetch('/api/downloads', {
    method: 'POST',
    cookie: instance.admin.cookie,
    headers: { 'Idempotency-Key': `drive-${crypto.randomUUID()}` },
    body: JSON.stringify({ resourceRef, downloaderId: downloader.id, storageId: instance.storage.id }),
  })
  expect(started.status, await started.clone().text()).toBe(201)
  const { id: downloadId } = (await started.json()) as { id: string }
  const { uploadToken } = JSON.parse(await assignment) as { uploadToken: string }
  const manifest = await apiFetch(`/api/downloads/${downloadId}/manifest`, {
    method: 'PUT',
    headers: { Authorization: `Bearer ${uploadToken}` },
    body: JSON.stringify({ files: [{ path: 'fight-club.mkv', sizeBytes: 12 }] }),
  })
  expect(manifest.status, await manifest.clone().text()).toBe(200)
  const {
    files: [{ upload }],
  } = (await manifest.json()) as { files: Array<{ upload: { id: string; objectKey: string } }> }
  expect(upload.objectKey).not.toContain('folder-id:')
  const row = await env.DB.prepare('SELECT object_key FROM download_uploads WHERE id = ?')
    .bind(upload.id)
    .first<{ object_key: string }>()
  expect(row?.object_key).toMatch(/^folder-id:B\//u)
  const underB = (id: string | null): boolean => {
    if (id === 'B') return true
    const folder = id ? drive.folders.get(id) : undefined
    return folder?.parentId ? underB(folder.parentId) : false
  }
  expect(drive.createdFolders.length).toBeGreaterThan(0)
  expect(drive.createdFolders.every((folder) => underB(folder.parentId))).toBe(true)
  expect(drive.createdFolders.every((folder) => !folder.name.includes('folder-id:'))).toBe(true)
  ws.close(1000, 'done')
})

it('case 11 deletes the stored file from folder A and never the same path in B [spec: storages/folder-change-keeps-playing]', async () => {
  const drive = createDrive(DRIVE_ORIGIN)
  drive.addFolder('movies-a', 'Movies', 'A')
  drive.addFile('film-a', 'movies-a', 'Inception (2010).mkv', 'AAAA')
  drive.addFolder('movies-b', 'Movies', 'B')
  drive.addFile('film-b', 'movies-b', 'Inception (2010).mkv', 'BBBB')
  stubDriveFetch(drive)
  const instance = await configureDrive()
  expect(await scanStorage(instance.admin.cookie, instance.storage.id)).toMatchObject({ status: 'completed' })
  const files = await mediaFiles(instance.admin.cookie)
  expect(files.items).toHaveLength(1)
  await patchFolder(instance, 'B')
  const removed = await apiFetch(`/api/media-files/${files.items[0]!.id}?storedObject=delete`, {
    method: 'DELETE',
    cookie: instance.admin.cookie,
  })
  expect(removed.status, await removed.clone().text()).toBe(204)
  expect(drive.trashed).toEqual(['film-a'])
  expect(drive.files.get('film-a')?.trashed).toBe(true)
  expect(drive.files.get('film-b')?.trashed).toBe(false)
})

it('case 12 scans take folder A out and file folder B, and changing back brings A back [spec: storages/folder-change-keeps-playing]', async () => {
  const drive = createDrive(DRIVE_ORIGIN)
  drive.addFolder('movies-a', 'Movies', 'A')
  drive.addFile('film-a', 'movies-a', 'Inception (2010).mkv', 'AAAA')
  drive.addFolder('movies-b', 'Movies', 'B')
  drive.addFile('film-b', 'movies-b', 'Inception (2010).mkv', 'BBBB')
  stubDriveFetch(drive)
  const instance = await configureDrive()
  expect(await scanStorage(instance.admin.cookie, instance.storage.id)).toMatchObject({ status: 'completed' })
  const liveKey = async () => {
    const row = await env.DB.prepare('SELECT remote_id FROM jf_media_files WHERE storage_id = ? AND deleted_at IS NULL')
      .bind(instance.storage.id)
      .all<{ remote_id: string }>()
    expect(row.results).toHaveLength(1)
    return row.results[0]!.remote_id
  }
  expect(await liveKey()).toBe('folder-id:A/Movies/Inception (2010).mkv')
  await patchFolder(instance, 'B')
  expect(await scanStorage(instance.admin.cookie, instance.storage.id)).toMatchObject({ status: 'completed' })
  expect(await liveKey()).toBe('folder-id:B/Movies/Inception (2010).mkv')
  const afterB = await mediaFiles(instance.admin.cookie)
  expect(afterB.items).toHaveLength(1)
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.advanceTimersByTime(11 * 60 * 1000)
  expect(await webStream(afterB.items[0]!.id, instance.admin.cookie)).toBe('BBBB')
  await patchFolder(instance, 'A')
  expect(await scanStorage(instance.admin.cookie, instance.storage.id)).toMatchObject({ status: 'completed' })
  expect(await liveKey()).toBe('folder-id:A/Movies/Inception (2010).mkv')
  const afterA = await mediaFiles(instance.admin.cookie)
  expect(afterA.items).toHaveLength(1)
  vi.advanceTimersByTime(11 * 60 * 1000)
  expect(await webStream(afterA.items[0]!.id, instance.admin.cookie)).toBe('AAAA')
})

it('case 13 lists and matches an unidentified Drive file without showing the marker [spec: storages/folder-change-keeps-playing]', async () => {
  const drive = createDrive(DRIVE_ORIGIN)
  drive.addFolder('movies-a', 'Movies', 'A')
  drive.addFile('clip-a', 'movies-a', 'Unmatched Clip.mkv', 'ZZZZ')
  stubDriveFetch(drive)
  const instance = await configureDrive()
  const scan = await scanStorage(instance.admin.cookie, instance.storage.id)
  expect(scan).toMatchObject({ status: 'completed', addedCount: 0, unidentifiedCount: 1 })
  const listed = await apiFetch(`/api/storage-scan-files?storageId=${instance.storage.id}`, {
    cookie: instance.admin.cookie,
  })
  expect(listed.status).toBe(200)
  const listedText = await listed.text()
  expect(listedText).not.toContain('folder-id:')
  const items = (JSON.parse(listedText) as { items: Array<{ id: string; path: string }> }).items
  expect(items).toHaveLength(1)
  expect(items[0]!.path).toBe('Movies/Unmatched Clip.mkv')

  const scans = await apiFetch('/api/storage-scans', { cookie: instance.admin.cookie })
  expect(await scans.text()).not.toContain('folder-id:')
  const oneScan = await apiFetch(`/api/storage-scans/${scan.id}`, { cookie: instance.admin.cookie })
  expect(await oneScan.text()).not.toContain('folder-id:')

  const inbox = await apiFetch('/api/account/inbox/messages?language=en', { cookie: instance.admin.cookie })
  expect(inbox.status).toBe(200)
  const messages = (await inbox.json()) as { items: Array<{ event: string; text: string }> }
  const finished = messages.items.find((message) => message.event === 'storage-scan-finished')
  expect(finished).toBeTruthy()
  expect(finished!.text).not.toContain('folder-id:')

  const matched = await apiFetch(`/api/storage-scan-files/${items[0]!.id}/match`, {
    method: 'PUT',
    cookie: instance.admin.cookie,
    body: JSON.stringify({ kind: 'movie', tmdbId: 27205 }),
  })
  expect(matched.status, await matched.clone().text()).toBe(200)
  expect(await matched.text()).not.toContain('folder-id:')
  const files = await mediaFiles(instance.admin.cookie)
  expect(files.items).toHaveLength(1)
  expect(files.items[0]!.objectKey).toBe('Movies/Unmatched Clip.mkv')
  const filesResponse = await apiFetch('/api/media-files?tmdbId=27205&mediaType=movie', {
    cookie: instance.admin.cookie,
  })
  expect(await filesResponse.text()).not.toContain('folder-id:')
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.advanceTimersByTime(11 * 60 * 1000)
  expect(await webStream(files.items[0]!.id, instance.admin.cookie)).toBe('ZZZZ')
})

it('case 16 plays a film whose bare key the migration marked after the folder changes [spec: storages/folder-change-keeps-playing]', async () => {
  const drive = createDrive(DRIVE_ORIGIN)
  drive.addFolder('movies-a', 'Movies', 'A')
  drive.addFile('film-a', 'movies-a', 'Inception (2010).mkv', 'AAAA')
  drive.addFolder('movies-b', 'Movies', 'B')
  drive.addFile('film-b', 'movies-b', 'Inception (2010).mkv', 'BBBB')
  stubDriveFetch(drive)
  const instance = await configureDrive()
  const file = await fileVideo({
    storageId: instance.storage.id,
    tmdbId: 27205,
    mediaType: 'movie',
    fileName: 'Inception (2010).mkv',
    objectKey: 'Movies/Inception (2010).mkv',
    sizeBytes: 4,
    imdbId: 'tt1375666',
    card: { title: 'Inception' },
  })
  const migration = env.TEST_MIGRATIONS.find((item) => item.name.includes('google_drive_folder_keys'))
  expect(migration).toBeTruthy()
  for (const query of migration!.queries) await env.DB.prepare(query).run()
  const migrated = await env.DB.prepare('SELECT remote_id, remote_path FROM jf_media_files WHERE id = ?')
    .bind(file.id)
    .first<{ remote_id: string; remote_path: string }>()
  expect(migrated).toEqual({
    remote_id: 'folder-id:A/Movies/Inception (2010).mkv',
    remote_path: 'folder-id:A/Movies/Inception (2010).mkv',
  })
  await patchFolder(instance, 'B')
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.advanceTimersByTime(11 * 60 * 1000)
  expect(await webStream(file.id, instance.admin.cookie)).toBe('AAAA')
  vi.advanceTimersByTime(11 * 60 * 1000)
  expect(await jellyfinStream(instance.admin.name, instance.admin.cookie)).toBe('AAAA')
  vi.advanceTimersByTime(11 * 60 * 1000)
  expect(await stremioStream(instance.admin.cookie)).toBe('AAAA')
})

it('case 18 guards removal over marked Drive keys across storages and stops at path boundaries [spec: storages/folder-change-keeps-playing]', async () => {
  const drive = createDrive(DRIVE_ORIGIN)
  stubDriveFetch(drive)
  const instance = await configureDrive()
  const second = await createDriveStorage(instance.admin.cookie, 'Drive B', 'B')
  const third = await createDriveStorage(instance.admin.cookie, 'Drive C', 'C')
  const firstFile = await fileVideo({
    storageId: instance.storage.id,
    tmdbId: 741_101,
    mediaType: 'movie',
    fileName: 'Film.mkv',
    objectKey: 'folder-id:A/Movies/Film (2012)/Film.mkv',
    sizeBytes: 6,
    card: { title: 'Film A' },
  })
  const secondFile = await fileVideo({
    storageId: second.id,
    tmdbId: 741_102,
    mediaType: 'movie',
    fileName: 'Film.mkv',
    objectKey: 'folder-id:B/Film (2012)/Film.mkv',
    sizeBytes: 6,
    card: { title: 'Film B' },
  })
  await fileVideo({
    storageId: instance.storage.id,
    tmdbId: 741_103,
    mediaType: 'movie',
    fileName: 'Other.mkv',
    objectKey: 'folder-id:A/Movies/Other/Other.mkv',
    sizeBytes: 6,
    card: { title: 'Other A' },
  })
  await fileVideo({
    storageId: third.id,
    tmdbId: 741_104,
    mediaType: 'movie',
    fileName: 'Other.mkv',
    objectKey: 'folder-id:C/xMovies/Other/Other.mkv',
    sizeBytes: 6,
    card: { title: 'Other C' },
  })

  const removeFirst = await apiFetch(`/api/media-files/${firstFile.id}?storedObject=delete`, {
    method: 'DELETE',
    cookie: instance.admin.cookie,
  })
  expect(removeFirst.status, await removeFirst.clone().text()).toBe(409)
  const firstProblem = (await removeFirst.json()) as { detail: string }
  expect(firstProblem.detail).toContain(second.name)
  expect(firstProblem.detail).toMatch(/may hold this same file/iu)

  const removeSecond = await apiFetch(`/api/media-files/${secondFile.id}?storedObject=delete`, {
    method: 'DELETE',
    cookie: instance.admin.cookie,
  })
  expect(removeSecond.status, await removeSecond.clone().text()).toBe(409)
  const secondProblem = (await removeSecond.json()) as { detail: string }
  expect(secondProblem.detail).toContain(instance.storage.name)
  expect(secondProblem.detail).toMatch(/may hold this same file/iu)
  expect(drive.trashed).toEqual([])
  expect(await testLibrary().libraryCatalog.getFile(firstFile.id)).not.toBeNull()
  expect(await testLibrary().libraryCatalog.getFile(secondFile.id)).not.toBeNull()
  expect(
    await testLibrary().libraryCatalog.filesSharingObject([third.id], 'folder-id:A/Movies/Other/Other.mkv'),
  ).toEqual([])
  expect(
    await testLibrary().libraryCatalog.filesSharingObject([instance.storage.id], 'folder-id:C/xMovies/Other/Other.mkv'),
  ).toEqual([])
})
