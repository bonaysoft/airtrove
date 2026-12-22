import { env } from 'cloudflare:test'
import { STORAGE_SPACE_WAIT_MS } from '@server/modules/acquisition/usecases/storage-routing'
import { encryptConnectorPayload } from '@server/modules/platform'
import { DRIVE_ORIGINS } from '@shared/types/storage'
import { afterEach, expect, it, vi } from 'vitest'
import { connectNode } from './node-session'
import { apiFetch, createAuthedUser, nextWsMessage, torrentRef } from './storage-node'

const secret = 'private-access-token'
const post = (cookie: string, path: string, body: unknown) =>
  apiFetch(`/api/${path}`, { cookie, method: 'POST', body: JSON.stringify(body) })
const sockets: WebSocket[] = []
afterEach(() => {
  for (const socket of sockets.splice(0)) socket.close(1000, 'done')
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  vi.useRealTimers()
})

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

const QUOTA_URLS = {
  '115': 'GET https://proapi.115.com/open/user/info',
  baidu: 'GET https://pan.baidu.com/api/quota',
  baiduNas: 'GET https://pan.baidu.com/rest/2.0/xpan/nas',
} as const

async function setup(kind: '115' | 'baidu') {
  const { cookie, userId } = await createAuthedUser('slow-drive', 'admin')
  const source = await post(cookie, 'media-sources', {
    description: 'TMDB',
    kind: 'tmdb',
    connection: 'direct',
    credentials: { apiKey: 'tmdb-token' },
    options: { language: 'en-US' },
    enabled: true,
  })
  expect(source.status, await source.clone().text()).toBe(201)
  const storageId = crypto.randomUUID()
  const sealed = await encryptConnectorPayload(env.connectorCredentialsSecret, { driveSession: secret })
  await env.DB.prepare(
    "INSERT INTO storages (id,name,kind,endpoint,bucket,prefix,credentials_encrypted,created_at,updated_at) VALUES (?,'Media drive',?,?,'','Media',?,1,1)",
  )
    .bind(storageId, kind, DRIVE_ORIGINS[kind], sealed)
    .run()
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
  const start = async () =>
    apiFetch('/api/downloads', {
      cookie,
      method: 'POST',
      headers: { 'Idempotency-Key': `slow-${kind}-${crypto.randomUUID()}` },
      body: JSON.stringify({ resourceRef, downloaderId: downloader.id, storageId }),
    })
  return { cookie, start, ws }
}

function withinBound<T>(promise: Promise<T>, message: string): Promise<T> {
  return Promise.race([promise, new Promise<T>((_, reject) => setTimeout(() => reject(new Error(message)), 1_500))])
}

const quota115 = (used: number) =>
  Response.json({
    state: true,
    data: { rt_space_info: { all_total: { size: 1e12 }, all_use: { size: used } } },
  })

it('[spec: downloads/tasks/routing/slow-storage-does-not-hold-up] starts a download when 115 does not answer the quota read', async () => {
  const { start, ws } = await setup('115')
  const seen = deferred<void>()
  const release = deferred<Response>()
  const requests: string[] = []
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init)
    const url = new URL(request.url)
    const line = `${request.method} ${url.origin}${url.pathname}`
    requests.push(line)
    if (line !== QUOTA_URLS['115']) throw new Error(`Unexpected request: ${line}`)
    seen.resolve()
    return release.promise
  })
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  const assignment = nextWsMessage(ws)
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    let answered = false
    const startPromise = start()
    startPromise.then(
      () => {
        answered = true
      },
      () => {
        answered = true
      },
    )
    await seen.promise
    await vi.advanceTimersByTimeAsync(STORAGE_SPACE_WAIT_MS - 1)
    expect(answered).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    vi.useRealTimers()
    const response = await withinBound(startPromise, 'POST /api/downloads did not answer after the bound')
    expect(response.status, await response.clone().text()).toBe(201)
    const { id } = await response.json<{ id: string }>()
    const message = await assignment
    expect(JSON.parse(message)).toMatchObject({ type: 'task.assign', downloadId: id })
    expect(requests).toEqual([QUOTA_URLS['115']])
    release.resolve(quota115(0))
    await Promise.resolve()
  } finally {
    vi.useRealTimers()
    warn.mockRestore()
  }
})

it('[spec: downloads/tasks/routing/slow-storage-does-not-hold-up] refuses a download when 115 answers just in time that it is full', async () => {
  const { cookie, start } = await setup('115')
  const seen = deferred<void>()
  const release = deferred<Response>()
  const requests: string[] = []
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init)
    const url = new URL(request.url)
    const line = `${request.method} ${url.origin}${url.pathname}`
    requests.push(line)
    if (line !== QUOTA_URLS['115']) throw new Error(`Unexpected request: ${line}`)
    seen.resolve()
    return release.promise
  })
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    const startPromise = start()
    await seen.promise
    await vi.advanceTimersByTimeAsync(STORAGE_SPACE_WAIT_MS - 1_000)
    release.resolve(quota115(1e12))
    vi.useRealTimers()
    const response = await withinBound(startPromise, 'POST /api/downloads waited for the bound')
    expect(response.status, await response.clone().text()).toBe(409)
    expect(await response.json()).toMatchObject({ type: 'https://app.test/problems/storage-full' })
    expect(requests).toEqual([QUOTA_URLS['115']])
    const list = await apiFetch('/api/downloads', { cookie })
    expect(list.status).toBe(200)
    expect(await list.json()).toMatchObject({ items: [] })
  } finally {
    vi.useRealTimers()
  }
})

it('[spec: downloads/tasks/routing/slow-storage-does-not-hold-up] starts a download when 115 answers just in time with room', async () => {
  const { start, ws } = await setup('115')
  const seen = deferred<void>()
  const release = deferred<Response>()
  const requests: string[] = []
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init)
    const url = new URL(request.url)
    const line = `${request.method} ${url.origin}${url.pathname}`
    requests.push(line)
    if (line !== QUOTA_URLS['115']) throw new Error(`Unexpected request: ${line}`)
    seen.resolve()
    return release.promise
  })
  const assignment = nextWsMessage(ws)
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    const startPromise = start()
    await seen.promise
    await vi.advanceTimersByTimeAsync(STORAGE_SPACE_WAIT_MS - 1_000)
    release.resolve(quota115(0))
    vi.useRealTimers()
    const response = await withinBound(startPromise, 'POST /api/downloads waited for the bound')
    expect(response.status, await response.clone().text()).toBe(201)
    const { id } = await response.json<{ id: string }>()
    const message = await assignment
    expect(JSON.parse(message)).toMatchObject({ type: 'task.assign', downloadId: id })
    expect(requests).toEqual([QUOTA_URLS['115']])
  } finally {
    vi.useRealTimers()
  }
})

it('[spec: downloads/tasks/routing/slow-storage-does-not-hold-up] bounds a Baidu quota read hanging on its second request to one wait', async () => {
  const { start, ws } = await setup('baidu')
  const nasSeen = deferred<void>()
  const releaseNas = deferred<Response>()
  const requests: string[] = []
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init)
    const url = new URL(request.url)
    const line = `${request.method} ${url.origin}${url.pathname}`
    requests.push(line)
    if (line === QUOTA_URLS.baidu) return Response.json({ errno: 0, total: 1e12, used: 0 })
    if (line === QUOTA_URLS.baiduNas) {
      nasSeen.resolve()
      return releaseNas.promise
    }
    throw new Error(`Unexpected request: ${line}`)
  })
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  const assignment = nextWsMessage(ws)
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    let answered = false
    const startPromise = start()
    startPromise.then(
      () => {
        answered = true
      },
      () => {
        answered = true
      },
    )
    await nasSeen.promise
    await vi.advanceTimersByTimeAsync(STORAGE_SPACE_WAIT_MS - 1)
    expect(answered).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    vi.useRealTimers()
    const response = await withinBound(startPromise, 'POST /api/downloads did not answer after the bound')
    expect(response.status, await response.clone().text()).toBe(201)
    const { id } = await response.json<{ id: string }>()
    const message = await assignment
    expect(JSON.parse(message)).toMatchObject({ type: 'task.assign', downloadId: id })
    expect(requests).toEqual([QUOTA_URLS.baidu, QUOTA_URLS.baiduNas])
    releaseNas.resolve(Response.json({ errno: 0 }))
    await Promise.resolve()
  } finally {
    vi.useRealTimers()
    warn.mockRestore()
  }
})
