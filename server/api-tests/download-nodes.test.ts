import { env } from 'cloudflare:test'
import { app } from '@server/app'
import type { AdminDownloadTaskDetails, DownloaderSummary } from '@shared/types/acquisition'
import { beforeEach, describe, expect, it } from 'vitest'
import { type NodeKey, nodeKey, nodeProof as proof } from './node-session'
import { seedProLicense } from './pro-license'
import { sessionCookie, sessionInsert } from './sessions'

beforeEach(seedProLicense)

const ORIGIN = 'https://app.test'

function apiFetch(path: string, init?: RequestInit & { cookie?: string }) {
  const headers = new Headers(init?.headers)
  if (init?.body && !headers.has('content-type')) headers.set('content-type', 'application/json')
  if (init?.cookie) headers.set('cookie', init.cookie)
  return app.fetch(new Request(`${ORIGIN}${path}`, { ...init, headers }), env)
}

async function createAdmin(): Promise<string> {
  const userId = crypto.randomUUID()
  const sessionToken = crypto.randomUUID()
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO users
        (id, name, email, role, disabled, created_at, updated_at)
       VALUES (?, 'Admin', ?, 'admin', 0, ?, ?)`,
    ).bind(userId, `${userId}@app.test`, Date.now(), Date.now()),
    sessionInsert(env.DB, userId, sessionToken),
  ])
  return await sessionCookie(sessionToken)
}

async function createDownloader(cookie: string): Promise<string> {
  const created = await apiFetch('/api/downloaders', {
    method: 'POST',
    cookie,
    body: JSON.stringify({ description: 'Node', kind: 'agent', credentials: {}, options: {}, enabled: true }),
  })
  expect(created.status).toBe(201)
  const { id } = (await created.json()) as { id: string }
  expect(created.headers.get('Location')).toBe(`${ORIGIN}/api/downloaders/${id}`)
  expect((await apiFetch(`/api/downloaders/${id}`, { cookie })).status).toBe(200)
  return id
}

async function issueJoinCode(cookie: string, downloaderId: string) {
  const issued = await apiFetch(`/api/downloaders/${downloaderId}/join-codes`, { method: 'POST', cookie })
  expect(issued.status).toBe(201)
  const code = (await issued.json()) as { id: string; joinCode: string; instanceUrl: string; expiresAt: string }
  expect(issued.headers.get('Location')).toBe(`${ORIGIN}/api/downloaders/${downloaderId}/join-codes/${code.id}`)
  return code
}

async function join(key: NodeKey, joinCode: string, extra: { proofKey?: NodeKey } = {}) {
  return apiFetch('/api/downloaders/joins', {
    method: 'POST',
    headers: { DPoP: await proof(extra.proofKey ?? key, 'POST', `${ORIGIN}/api/downloaders/joins`) },
    body: JSON.stringify({
      joinCode,
      nodePublicKey: key.publicJwk,
      nodeName: 'nas',
      agentVersion: '0.3.0',
      platform: 'linux/amd64',
    }),
  })
}

function sessionUrl(downloaderId: string) {
  return `${ORIGIN}/api/downloaders/${downloaderId}/session`
}

async function openSession(downloaderId: string, dpop: string) {
  return apiFetch(`/api/downloaders/${downloaderId}/session`, { headers: { Upgrade: 'websocket', DPoP: dpop } })
}

async function getNode(cookie: string, downloaderId: string) {
  const response = await apiFetch(`/api/downloaders/${downloaderId}`, { cookie })
  return ((await response.json()) as { node: { keyThumbprint: string; capabilities: string[] } | null }).node
}

function nextMessage(ws: WebSocket): Promise<string> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Timed out waiting for a WebSocket message')), 5_000)
    ws.addEventListener(
      'message',
      (event) => {
        clearTimeout(timer)
        resolve(String(event.data))
      },
      { once: true },
    )
  })
}

function closed(ws: WebSocket): Promise<number> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Timed out waiting for the WebSocket to close')), 5_000)
    ws.addEventListener(
      'close',
      (event) => {
        clearTimeout(timer)
        resolve(event.code)
      },
      { once: true },
    )
  })
}

async function waitFor<T>(predicate: () => Promise<T | null>): Promise<T> {
  const deadline = Date.now() + 5_000
  while (Date.now() < deadline) {
    const value = await predicate()
    if (value !== null) return value
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  throw new Error('Timed out waiting for condition')
}

function inbox(ws: WebSocket): string[] {
  const received: string[] = []
  ws.addEventListener('message', (event) => {
    received.push(String(event.data))
  })
  return received
}

async function insertRunningDownload(downloaderId: string): Promise<string> {
  const userId = crypto.randomUUID()
  const id = crypto.randomUUID()
  const now = Date.now()
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO users (id, name, role, disabled, created_at, updated_at) VALUES (?, 'Mum', 'user', 0, ?, ?)`,
    ).bind(userId, now, now),
    env.DB.prepare(
      `INSERT INTO downloads (id, user_id, idempotency_key, request_hash, resource_ref, resource_key,
         downloader_id, info_hash, spec_json, status, downloaded_bytes, total_bytes, download_bps,
         created_at, updated_at)
       VALUES (?, ?, ?, 'hash', 'ref', 'tmdb:movie:1', ?, 'b3f1c2', ?, 'running', 400, 1000, 50, ?, ?)`,
    ).bind(
      id,
      userId,
      `key-${id}`,
      downloaderId,
      JSON.stringify({ sourceType: 'magnet', uri: 'magnet:?xt=urn:btih:b3f1c2', title: 'Oppenheimer.2023.1080p' }),
      now,
      now,
    ),
  ])
  return id
}

async function taskDetail(cookie: string, downloadId: string): Promise<AdminDownloadTaskDetails> {
  const response = await apiFetch(`/api/node-tasks/${downloadId}`, { cookie })
  expect(response.status).toBe(200)
  return (await response.json()) as AdminDownloadTaskDetails
}

describe('download nodes', () => {
  it('joins a node with a join code, opens its session with a proof and reports it online [spec: downloads/nodes/online-while-connected]', async () => {
    const cookie = await createAdmin()
    const downloaderId = await createDownloader(cookie)
    const key = await nodeKey()

    const code = await issueJoinCode(cookie, downloaderId)
    expect(code.joinCode).toMatch(/^akj_[A-Za-z0-9_-]{43}$/u)
    expect(code.instanceUrl).toBe(ORIGIN)
    const ttl = Date.parse(code.expiresAt) - Date.now()
    expect(ttl).toBeGreaterThan(24 * 3_600_000 - 60_000)
    expect(ttl).toBeLessThanOrEqual(24 * 3_600_000)

    const codePath = `/api/downloaders/${downloaderId}/join-codes/${code.id}`
    const unused = await apiFetch(codePath, { cookie })
    expect(unused.status).toBe(200)
    expect(await unused.json()).toEqual({
      id: code.id,
      downloaderId,
      expiresAt: code.expiresAt,
      usedAt: null,
      revokedAt: null,
    })

    const joined = await join(key, code.joinCode)
    expect(joined.status).toBe(201)
    const nodeUrl = `${ORIGIN}/api/downloaders/${downloaderId}/nodes/${key.thumbprint}`
    expect(await joined.json()).toEqual({
      downloaderId,
      sessionUrl: `wss://app.test/api/downloaders/${downloaderId}/session`,
      nodeKeyThumbprint: key.thumbprint,
      links: { node: nodeUrl },
    })
    expect(joined.headers.get('Location')).toBe(nodeUrl)
    const node = await apiFetch(new URL(nodeUrl).pathname, { cookie })
    expect(node.status).toBe(200)
    expect(await node.json()).toMatchObject({ keyThumbprint: key.thumbprint, nodeName: 'nas', agentVersion: '0.3.0' })
    expect(await (await apiFetch(codePath, { cookie })).json()).toMatchObject({ usedAt: expect.any(String) })
    const view = (await (await apiFetch(`/api/downloaders/${downloaderId}`, { cookie })).json()) as Record<
      string,
      unknown
    >
    expect(view).toMatchObject({
      node: { keyThumbprint: key.thumbprint, nodeName: 'nas', agentVersion: '0.3.0', joinedAt: expect.any(String) },
    })

    const session = await openSession(downloaderId, await proof(key, 'GET', sessionUrl(downloaderId)))
    expect(session.status).toBe(101)
    const ws = session.webSocket as WebSocket
    ws.accept()
    const pong = nextMessage(ws)
    ws.send('ping')
    expect(await pong).toBe('pong')
    const welcome = nextMessage(ws)
    ws.send(JSON.stringify({ type: 'worker.hello', agentVersion: '0.3.0' }))
    expect(JSON.parse(await welcome)).toMatchObject({ type: 'hub.welcome', downloaderId })
    const health = await apiFetch(`/api/downloaders/${downloaderId}/health`, { cookie })
    expect(await health.json()).toMatchObject({ status: 'online', message: 'Agent connected (0.3.0).' })
    ws.close(1000, 'bye')
  })

  it('refuses a join code that was used, expired or replaced, and binds no key [spec: downloads/nodes/join-code-single-use]', async () => {
    const cookie = await createAdmin()

    const usedDownloader = await createDownloader(cookie)
    const first = await nodeKey()
    const second = await nodeKey()
    const used = await issueJoinCode(cookie, usedDownloader)
    expect((await join(first, used.joinCode)).status).toBe(201)
    const reused = await join(second, used.joinCode)
    expect(reused.status).toBe(401)
    expect(await reused.json()).toMatchObject({ type: expect.stringMatching(/\/problems\/invalid-join-code$/u) })
    expect(await getNode(cookie, usedDownloader)).toMatchObject({ keyThumbprint: first.thumbprint })

    const expiredDownloader = await createDownloader(cookie)
    const expired = await issueJoinCode(cookie, expiredDownloader)
    await env.DB.prepare('UPDATE downloader_join_codes SET created_at = ?, expires_at = ? WHERE downloader_id = ?')
      .bind(Date.now() - 25 * 3_600_000, Date.now() - 3_600_000, expiredDownloader)
      .run()
    const late = await join(first, expired.joinCode)
    expect(late.status).toBe(401)
    expect(await late.json()).toMatchObject({ type: expect.stringMatching(/\/problems\/invalid-join-code$/u) })
    expect(await getNode(cookie, expiredDownloader)).toBeNull()

    const replacedDownloader = await createDownloader(cookie)
    const older = await issueJoinCode(cookie, replacedDownloader)
    const newer = await issueJoinCode(cookie, replacedDownloader)
    expect((await join(first, older.joinCode)).status).toBe(401)
    expect(await getNode(cookie, replacedDownloader)).toBeNull()
    expect((await join(first, newer.joinCode)).status).toBe(201)

    expect((await join(first, 'akj_unknown')).status).toBe(401)
    const mismatchDownloader = await createDownloader(cookie)
    const mismatch = await join(first, (await issueJoinCode(cookie, mismatchDownloader)).joinCode, {
      proofKey: second,
    })
    expect(mismatch.status).toBe(401)
    expect(await mismatch.json()).toMatchObject({ type: expect.stringMatching(/\/problems\/invalid-node-proof$/u) })
    expect(await getNode(cookie, mismatchDownloader)).toBeNull()
    const disabledDownloader = await createDownloader(cookie)
    const disabledCode = await issueJoinCode(cookie, disabledDownloader)
    await apiFetch(`/api/downloaders/${disabledDownloader}`, {
      method: 'PATCH',
      cookie,
      headers: { 'Content-Type': 'application/merge-patch+json' },
      body: JSON.stringify({ enabled: false }),
    })
    const refused = await join(first, disabledCode.joinCode)
    expect(refused.status).toBe(403)
    expect(await refused.json()).toMatchObject({ type: expect.stringMatching(/\/problems\/downloader-disabled$/u) })
    expect(await getNode(cookie, disabledDownloader)).toBeNull()
  })

  it("opens the session only with a fresh proof from the joined key, and closes the old key's session on a new join [spec: downloads/nodes/only-joined-node-connects]", async () => {
    const cookie = await createAdmin()
    const downloaderId = await createDownloader(cookie)
    const joinedKey = await nodeKey()
    const otherKey = await nodeKey()
    expect((await join(joinedKey, (await issueJoinCode(cookie, downloaderId)).joinCode)).status).toBe(201)

    const other = await openSession(downloaderId, await proof(otherKey, 'GET', sessionUrl(downloaderId)))
    expect(other.status).toBe(401)
    expect(other.headers.get('WWW-Authenticate')).toContain('DPoP')
    expect(await other.json()).toMatchObject({ type: expect.stringMatching(/\/problems\/invalid-node-proof$/u) })

    expect((await openSession(downloaderId, await proof(joinedKey, 'GET', `${ORIGIN}/api/downloaders`))).status).toBe(
      401,
    )
    const stale = await proof(joinedKey, 'GET', sessionUrl(downloaderId), Math.floor(Date.now() / 1000) - 120)
    expect((await openSession(downloaderId, stale)).status).toBe(401)

    const fresh = await proof(joinedKey, 'GET', sessionUrl(downloaderId))
    const opened = await openSession(downloaderId, fresh)
    expect(opened.status).toBe(101)
    const ws = opened.webSocket as WebSocket
    ws.accept()
    expect((await openSession(downloaderId, fresh)).status).toBe(401)

    const disabledClose = closed(ws)
    await apiFetch(`/api/downloaders/${downloaderId}`, {
      method: 'PATCH',
      cookie,
      headers: { 'Content-Type': 'application/merge-patch+json' },
      body: JSON.stringify({ enabled: false }),
    })
    expect(await disabledClose).toBe(4401)
    expect((await openSession(downloaderId, await proof(joinedKey, 'GET', sessionUrl(downloaderId)))).status).toBe(401)
    await apiFetch(`/api/downloaders/${downloaderId}`, {
      method: 'PATCH',
      cookie,
      headers: { 'Content-Type': 'application/merge-patch+json' },
      body: JSON.stringify({ enabled: true }),
    })

    const reopened = await openSession(downloaderId, await proof(joinedKey, 'GET', sessionUrl(downloaderId)))
    expect(reopened.status).toBe(101)
    const oldSession = reopened.webSocket as WebSocket
    oldSession.accept()
    const oldClosed = closed(oldSession)
    const newKey = await nodeKey()
    expect((await join(newKey, (await issueJoinCode(cookie, downloaderId)).joinCode)).status).toBe(201)
    expect(await oldClosed).toBe(4401)
    expect(await getNode(cookie, downloaderId)).toMatchObject({ keyThumbprint: newKey.thumbprint })
    expect((await openSession(downloaderId, await proof(joinedKey, 'GET', sessionUrl(downloaderId)))).status).toBe(401)
    const replaced = await openSession(downloaderId, await proof(newKey, 'GET', sessionUrl(downloaderId)))
    expect(replaced.status).toBe(101)
    const newSession = replaced.webSocket as WebSocket
    newSession.accept()

    const deletedClose = closed(newSession)
    expect((await apiFetch(`/api/downloaders/${downloaderId}`, { method: 'DELETE', cookie })).status).toBe(204)
    expect(await deletedClose).toBe(4401)
    await waitFor(async () =>
      (await apiFetch(`/api/downloaders/${downloaderId}`, { cookie })).status === 404 ? true : null,
    )
  })

  it('drops a frame that breaks the channel schema and keeps the session working [spec: downloads/nodes/broken-frame-ignored]', async () => {
    const cookie = await createAdmin()
    const downloaderId = await createDownloader(cookie)
    const key = await nodeKey()
    expect((await join(key, (await issueJoinCode(cookie, downloaderId)).joinCode)).status).toBe(201)
    const ws = (await openSession(downloaderId, await proof(key, 'GET', sessionUrl(downloaderId))))
      .webSocket as WebSocket
    ws.accept()
    const received = inbox(ws)
    ws.send(JSON.stringify({ type: 'worker.hello', agentVersion: '0.3.0' }))
    await waitFor(async () => (received.length > 0 ? true : null))
    expect(JSON.parse(received[0] as string)).toMatchObject({ type: 'hub.welcome', protocolVersion: 2, downloaderId })

    const downloadId = await insertRunningDownload(downloaderId)
    const before = received.length
    ws.send(JSON.stringify({ type: 'task.progress', downloadId, stage: 'downloading', downloadedBytes: 'lots' }))
    ws.send(JSON.stringify({ type: 'worker.hello', agentVersion: 42 }))
    ws.send('ping')
    expect(await waitFor(async () => (received.length > before ? received.slice(before) : null))).toEqual(['pong'])
    const health = await apiFetch(`/api/downloaders/${downloaderId}/health`, { cookie })
    expect(await health.json()).toMatchObject({ status: 'online', message: 'Agent connected (0.3.0).' })
    expect((await taskDetail(cookie, downloadId)).downloadedBytes).toBe(400)
    ws.close(1000, 'bye')
  })

  it('shows what the instance stored while the node is older or offline, and what the node reports while it can answer [spec: downloads/tasks/showing/stored-details-when-node-unreachable]', async () => {
    const cookie = await createAdmin()
    const downloaderId = await createDownloader(cookie)
    const key = await nodeKey()
    expect((await join(key, (await issueJoinCode(cookie, downloaderId)).joinCode)).status).toBe(201)
    const downloadId = await insertRunningDownload(downloaderId)
    const ws = (await openSession(downloaderId, await proof(key, 'GET', sessionUrl(downloaderId))))
      .webSocket as WebSocket
    ws.accept()
    const received = inbox(ws)
    ws.send(JSON.stringify({ type: 'worker.hello', agentVersion: '0.2.0' }))
    await waitFor(async () => (received.some((frame) => frame.includes('hub.welcome')) ? true : null))

    const older = await taskDetail(cookie, downloadId)
    expect(older).toMatchObject({ id: downloadId, downloadedBytes: 400, totalBytes: 1000, live: null })
    expect(received.filter((frame) => frame.includes('jsonrpc'))).toEqual([])

    ws.send(JSON.stringify({ type: 'worker.hello', agentVersion: '0.4.0', protocolVersion: 2 }))
    const asked = taskDetail(cookie, downloadId)
    const call = JSON.parse(await waitFor(async () => received.find((frame) => frame.includes('jsonrpc')) ?? null)) as {
      id: string
      method: string
      params: [{ methodName: string }[]]
    }
    expect(call.method).toBe('system.multicall')
    expect(call.params[0].map((entry) => entry.methodName)).toEqual([
      'aria2.tellStatus',
      'aria2.getFiles',
      'aria2.getPeers',
    ])
    ws.send(
      JSON.stringify({
        jsonrpc: '2.0',
        id: call.id,
        result: [
          [{ status: 'active', connections: '3', numSeeders: '2', numPieces: '4', infoHash: 'b3f1c2' }],
          [
            [
              {
                index: '1',
                path: '/data/Oppenheimer.mkv',
                length: '1000',
                completedLength: '400',
                selected: 'true',
                uris: [],
              },
            ],
          ],
          [
            [
              {
                peerId: '-qB4650-abcdefghijkl',
                ip: '203.0.113.7',
                port: '51413',
                bitfield: 'c0',
                downloadSpeed: '2048',
                uploadSpeed: '0',
                seeder: 'false',
              },
            ],
          ],
        ],
      }),
    )
    expect((await asked).live).toEqual({
      connections: 3,
      seeders: 2,
      peers: [
        { address: '203.0.113.7:51413', client: 'qBittorrent 4.6.5.0', downloadBps: 2048, uploadBps: 0, progress: 0.5 },
      ],
      files: [{ path: '/data/Oppenheimer.mkv', sizeBytes: 1000, completedBytes: 400 }],
    })

    ws.close(1000, 'bye')
    await waitFor(async () => {
      const health = (await (await apiFetch(`/api/downloaders/${downloaderId}/health`, { cookie })).json()) as {
        status: string
      }
      return health.status === 'online' ? null : true
    })
    expect(await taskDetail(cookie, downloadId)).toMatchObject({ downloadedBytes: 400, live: null })
  })

  it('lists each online node with the totals it reports, asking the node and storing nothing [spec: downloads/nodes/node-totals]', async () => {
    const cookie = await createAdmin()
    const downloaderId = await createDownloader(cookie)
    const key = await nodeKey()
    expect((await join(key, (await issueJoinCode(cookie, downloaderId)).joinCode)).status).toBe(201)
    const ws = (await openSession(downloaderId, await proof(key, 'GET', sessionUrl(downloaderId))))
      .webSocket as WebSocket
    ws.accept()
    const received = inbox(ws)
    ws.send(JSON.stringify({ type: 'worker.hello', agentVersion: '0.4.0', protocolVersion: 2 }))
    await waitFor(async () => (received.some((frame) => frame.includes('hub.welcome')) ? true : null))

    const plain = (await (await apiFetch('/api/downloaders', { cookie })).json()) as { items: DownloaderSummary[] }
    expect(plain.items.find((item) => item.id === downloaderId)).not.toHaveProperty('totals')
    expect(received.filter((frame) => frame.includes('jsonrpc'))).toEqual([])

    const listed = apiFetch('/api/downloaders?include=totals', { cookie })
    const call = JSON.parse(await waitFor(async () => received.find((frame) => frame.includes('jsonrpc')) ?? null)) as {
      id: string
      params: [{ methodName: string }[]]
    }
    expect(call.params[0].map((entry) => entry.methodName)).toEqual(['aria2.getGlobalStat'])
    ws.send(
      JSON.stringify({
        jsonrpc: '2.0',
        id: call.id,
        result: [
          [
            {
              downloadSpeed: '2048',
              uploadSpeed: '512',
              numActive: '2',
              numWaiting: '1',
              numStopped: '3',
              numStoppedTotal: '7',
              'airtrove.diskFree': '1073741824',
              'airtrove.diskTotal': '4294967296',
              'airtrove.maxConcurrentTasks': '3',
            },
          ],
        ],
      }),
    )
    const response = await listed
    expect(response.status).toBe(200)
    const { items } = (await response.json()) as { items: DownloaderSummary[] }
    expect(items.find((item) => item.id === downloaderId)?.totals).toEqual({
      activeCount: 2,
      waitingCount: 1,
      stoppedCount: 3,
      downloadBps: 2048,
      uploadBps: 512,
      diskFreeBytes: 1073741824,
      diskTotalBytes: 4294967296,
      maxConcurrentTasks: 3,
    })
    ws.close(1000, 'bye')
  })

  it('lists an offline or older node with the details the instance kept and no totals [spec: downloads/nodes/offline-node-stored-details]', async () => {
    const cookie = await createAdmin()
    const downloaderId = await createDownloader(cookie)
    const key = await nodeKey()
    expect((await join(key, (await issueJoinCode(cookie, downloaderId)).joinCode)).status).toBe(201)
    const totalsOf = async () => {
      const { items } = (await (await apiFetch('/api/downloaders?include=totals', { cookie })).json()) as {
        items: DownloaderSummary[]
      }
      return items.find((item) => item.id === downloaderId)
    }

    expect(await totalsOf()).toMatchObject({ totals: null, node: { nodeName: 'nas', agentVersion: '0.3.0' } })

    const ws = (await openSession(downloaderId, await proof(key, 'GET', sessionUrl(downloaderId))))
      .webSocket as WebSocket
    ws.accept()
    const received = inbox(ws)
    ws.send(JSON.stringify({ type: 'worker.hello', agentVersion: '0.2.0', platform: 'linux/arm64' }))
    await waitFor(async () => (received.some((frame) => frame.includes('hub.welcome')) ? true : null))
    expect(await totalsOf()).toMatchObject({
      healthStatus: 'online',
      totals: null,
      node: { agentVersion: '0.2.0', platform: 'linux/arm64', lastSeenAt: expect.any(String) },
    })
    expect(received.filter((frame) => frame.includes('jsonrpc'))).toEqual([])

    ws.close(1000, 'bye')
    await waitFor(async () => ((await totalsOf())?.healthStatus === 'offline' ? true : null))
    expect(await totalsOf()).toMatchObject({ totals: null, node: { agentVersion: '0.2.0', platform: 'linux/arm64' } })
  })

  it('keeps what a node says it supports and shows it on the node [spec: downloads/nodes/capabilities-shown]', async () => {
    const cookie = await createAdmin()
    const downloaderId = await createDownloader(cookie)
    const key = await nodeKey()
    expect((await join(key, (await issueJoinCode(cookie, downloaderId)).joinCode)).status).toBe(201)
    expect(await getNode(cookie, downloaderId)).toMatchObject({ capabilities: [] })

    const ws = (await openSession(downloaderId, await proof(key, 'GET', sessionUrl(downloaderId))))
      .webSocket as WebSocket
    ws.accept()
    const received = inbox(ws)
    ws.send(
      JSON.stringify({
        type: 'worker.hello',
        agentVersion: '0.4.0',
        protocolVersion: 2,
        capabilities: ['magnet', 'http', ' http ', 'multipart_upload'],
      }),
    )
    await waitFor(async () => (received.some((frame) => frame.includes('hub.welcome')) ? true : null))
    expect(await getNode(cookie, downloaderId)).toMatchObject({ capabilities: ['magnet', 'http', 'multipart_upload'] })
    ws.send(JSON.stringify({ type: 'worker.hello', agentVersion: '0.4.0', protocolVersion: 2 }))
    ws.send('ping')
    await waitFor(async () => (received.includes('pong') ? true : null))
    expect(await getNode(cookie, downloaderId)).toMatchObject({ capabilities: ['magnet', 'http', 'multipart_upload'] })
    ws.close(1000, 'bye')
  })

  it('offers no way to issue an agent token, only join codes', async () => {
    const cookie = await createAdmin()
    const downloaderId = await createDownloader(cookie)

    const issued = await apiFetch(`/api/downloaders/${downloaderId}/tokens`, { method: 'POST', cookie })
    expect(issued.status).toBe(404)
    const document = (await (await apiFetch('/api/openapi.json')).json()) as { paths: Record<string, unknown> }
    expect(Object.keys(document.paths).filter((path) => path.startsWith('/downloaders/'))).not.toContain(
      '/downloaders/{downloaderId}/tokens',
    )
    expect(document.paths).toHaveProperty('/downloaders/{downloaderId}/join-codes')

    const code = await issueJoinCode(cookie, downloaderId)
    expect(code.joinCode).toMatch(/^akj_/u)
  })

  it('stores the commit a node reports beside its version and returns it on the node [spec: downloads/nodes/version-and-commit-shown]', async () => {
    const cookie = await createAdmin()
    const downloaderId = await createDownloader(cookie)
    const key = await nodeKey()
    const code = await issueJoinCode(cookie, downloaderId)
    const joined = await apiFetch('/api/downloaders/joins', {
      method: 'POST',
      headers: { DPoP: await proof(key, 'POST', `${ORIGIN}/api/downloaders/joins`) },
      body: JSON.stringify({
        joinCode: code.joinCode,
        nodePublicKey: key.publicJwk,
        nodeName: 'nas',
        agentVersion: '1.2.0',
        agentCommit: 'abc1234',
        platform: 'linux/amd64',
      }),
    })
    expect(joined.status).toBe(201)

    expect(await getNode(cookie, downloaderId)).toMatchObject({ agentVersion: '1.2.0', agentCommit: 'abc1234' })
    const node = (await (
      await apiFetch(`/api/downloaders/${downloaderId}/nodes/${key.thumbprint}`, { cookie })
    ).json()) as Record<string, unknown>
    expect(node).toMatchObject({ agentVersion: '1.2.0', agentCommit: 'abc1234' })
    const row = await env.DB.prepare('SELECT agent_commit FROM downloader_nodes WHERE key_thumbprint = ?')
      .bind(key.thumbprint)
      .first<{ agent_commit: string | null }>()
    expect(row?.agent_commit).toBe('abc1234')

    const ws = (await openSession(downloaderId, await proof(key, 'GET', sessionUrl(downloaderId))))
      .webSocket as WebSocket
    ws.accept()
    const received = inbox(ws)
    ws.send(JSON.stringify({ type: 'worker.hello', agentVersion: '1.2.0', agentCommit: 'abc1234', protocolVersion: 2 }))
    await waitFor(async () => (received.some((frame) => frame.includes('hub.welcome')) ? true : null))
    expect(await getNode(cookie, downloaderId)).toMatchObject({ agentVersion: '1.2.0', agentCommit: 'abc1234' })
    ws.close(1000, 'bye')
  })

  it('accepts an older node without a commit and keeps its commit null [spec: downloads/nodes/version-and-commit-shown]', async () => {
    const cookie = await createAdmin()
    const downloaderId = await createDownloader(cookie)
    const key = await nodeKey()
    const code = await issueJoinCode(cookie, downloaderId)
    const joined = await apiFetch('/api/downloaders/joins', {
      method: 'POST',
      headers: { DPoP: await proof(key, 'POST', `${ORIGIN}/api/downloaders/joins`) },
      body: JSON.stringify({
        joinCode: code.joinCode,
        nodePublicKey: key.publicJwk,
        nodeName: 'old-nas',
        agentVersion: '0.8.7',
        platform: 'linux/amd64',
      }),
    })
    expect(joined.status).toBe(201)

    const node = (await (
      await apiFetch(`/api/downloaders/${downloaderId}/nodes/${key.thumbprint}`, { cookie })
    ).json()) as Record<string, unknown>
    expect(node).toMatchObject({ agentVersion: '0.8.7', agentCommit: null })
    expect(Object.hasOwn(node, 'agentCommit')).toBe(true)
    const row = await env.DB.prepare('SELECT agent_commit FROM downloader_nodes WHERE key_thumbprint = ?')
      .bind(key.thumbprint)
      .first<{ agent_commit: string | null }>()
    expect(row?.agent_commit).toBeNull()

    const ws = (await openSession(downloaderId, await proof(key, 'GET', sessionUrl(downloaderId))))
      .webSocket as WebSocket
    ws.accept()
    const received = inbox(ws)
    ws.send(JSON.stringify({ type: 'worker.hello', agentVersion: '0.8.7', platform: 'linux/amd64' }))
    await waitFor(async () => (received.some((frame) => frame.includes('hub.welcome')) ? true : null))
    expect(await getNode(cookie, downloaderId)).toMatchObject({ agentVersion: '0.8.7', agentCommit: null })
    ws.close(1000, 'bye')
  })
})
