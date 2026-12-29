import { env, runInDurableObject } from 'cloudflare:test'
import { app } from '@server/app'
import { createDeps } from '@server/composition'
import { cancelLongPausedDownloads, resetLiveEventThrottle, startStreamingDownload } from '@server/modules/acquisition'
import { issueTorrentResourceRef } from '@server/modules/acquisition/usecases/download-resource-ref'
import { openLiveStream, StreamQueuedError } from '@server/modules/views/usecases/stremio'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createFakeCloud, type FakeCloud, type FakeNodeFrame } from '../../scripts/fake-cloud/cloud'
import { newDownloadRecord } from '../modules/acquisition/domain/download'
import { startDownloadTask } from '../modules/acquisition/usecases/agent-dispatch'
import { type NodeKey, nodeKey, nodeProof } from './node-session'
import { sessionCookie, sessionInsert } from './sessions'

const ORIGIN = 'https://app.test'
const CLOUD = (env as { CLOUD_ORIGIN?: string }).CLOUD_ORIGIN as string
const ACCOUNT = { id: 'acc_tasks', name: 'Tasks household' }

afterEach(() => vi.unstubAllGlobals())

function apiFetch(path: string, init?: RequestInit & { cookie?: string }) {
  const headers = new Headers(init?.headers)
  if (typeof init?.body === 'string' && !headers.has('content-type')) headers.set('content-type', 'application/json')
  if (init?.cookie) headers.set('cookie', init.cookie)
  return app.fetch(new Request(`${ORIGIN}${path}`, { ...init, headers }), env, {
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
       VALUES (?, 'Tasks', ?, ?, 0, ?, ?)`,
    ).bind(userId, `${userId}@app.test`, role, Date.now(), Date.now()),
    sessionInsert(env.DB, userId, token),
  ])
  return { userId, cookie: await sessionCookie(token) }
}

function inbox(ws: WebSocket) {
  const messages: Array<Record<string, unknown>> = []
  ws.addEventListener('message', (event) => messages.push(JSON.parse(String(event.data))))
  return {
    messages,
    async next(match: (message: Record<string, unknown>) => boolean): Promise<Record<string, unknown>> {
      await expect.poll(() => messages.find(match), { timeout: 5_000 }).toBeTruthy()
      return messages.find(match) as Record<string, unknown>
    },
  }
}

interface HostedNode {
  name: string
  key: NodeKey
  ws: WebSocket
  hub: ReturnType<typeof inbox>
  frames: FakeNodeFrame[]
  channel: ReturnType<FakeCloud['connectNode']>
  claim(downloadId: string): Promise<Record<string, unknown>>
}

async function hostedInstance() {
  const cloud = createFakeCloud({ origin: CLOUD, hasHashCache: true })
  const originalFetch = globalThis.fetch
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init)
    return new URL(request.url).origin === CLOUD ? cloud.handle(request) : originalFetch(input, init)
  })
  await env.DB.prepare('UPDATE downloader_nodes SET deleted_at = ? WHERE deleted_at IS NULL').bind(Date.now()).run()
  const admin = await signIn()
  const sync = async () => {
    const response = await apiFetch('/api/license/syncs', { method: 'POST', cookie: admin.cookie })
    expect(response.status).toBe(201)
    return ((await response.json()) as { license: { instanceId: string } }).license
  }
  const { instanceId } = await sync()
  cloud.connect(instanceId, ACCOUNT)
  await sync()
  const listed = (await (await apiFetch('/api/downloaders', { cookie: admin.cookie })).json()) as {
    items: Array<{ id: string; kind: string; attachment?: { attachmentId: string } }>
  }
  const hosted = listed.items.find((item) => item.kind === 'hosted')
  expect(hosted?.attachment?.attachmentId).toBeTruthy()
  const storage = await apiFetch('/api/storages', {
    method: 'POST',
    cookie: admin.cookie,
    body: JSON.stringify({
      name: `Hosted S3 ${crypto.randomUUID()}`,
      kind: 's3',
      endpoint: 'https://s3.hosted.test',
      bucket: 'media',
      prefix: 'library',
      isDefault: true,
      credentials: { accessKeyId: 'AKIA_HOSTED', secretAccessKey: 'SECRET_HOSTED' },
    }),
  })
  expect(storage.status).toBe(201)
  return {
    cloud,
    admin,
    instanceId,
    sync,
    downloaderId: hosted?.id as string,
    attachmentId: hosted?.attachment?.attachmentId as string,
    storageId: ((await storage.json()) as { id: string }).id,
  }
}

type Instance = Awaited<ReturnType<typeof hostedInstance>>

async function joinHostedNode(instance: Instance, name: string, joinCode?: string): Promise<HostedNode> {
  const code = joinCode ?? instance.cloud.attachments.get(instance.attachmentId)?.joinCode
  expect(code).toMatch(/^akj_/u)
  const key = await nodeKey()
  const joined = await apiFetch('/api/downloaders/joins', {
    method: 'POST',
    headers: { DPoP: await nodeProof(key, 'POST', `${ORIGIN}/api/downloaders/joins`) },
    body: JSON.stringify({ joinCode: code, nodePublicKey: key.publicJwk, nodeName: name }),
  })
  expect(joined.status).toBe(201)
  const node = await openSession(instance.downloaderId, key)
  const frames: FakeNodeFrame[] = []
  const channel = instance.cloud.connectNode(name, (frame) => frames.push(frame))
  channel.receive({ type: 'join.result', attachmentId: instance.attachmentId, ok: true })
  return { name, key, frames, channel, ...node }
}

async function openSession(downloaderId: string, key: NodeKey) {
  const path = `/api/downloaders/${downloaderId}/session`
  const session = await apiFetch(path, {
    headers: { Upgrade: 'websocket', DPoP: await nodeProof(key, 'GET', `${ORIGIN}${path}`) },
  })
  expect(session.status).toBe(101)
  const ws = session.webSocket as WebSocket
  ws.accept()
  const hub = inbox(ws)
  ws.send(JSON.stringify({ type: 'worker.hello', agentVersion: 'test' }))
  await hub.next((message) => message.type === 'hub.welcome')
  return {
    ws,
    hub,
    async claim(downloadId: string) {
      ws.send(JSON.stringify({ type: 'task.claim', downloadId }))
      return hub.next(
        (message) =>
          message.downloadId === downloadId &&
          ['task.assign', 'task.resume', 'task.refused'].includes(String(message.type)),
      )
    },
  }
}

async function createDownload(instance: Instance, downloaderId = instance.downloaderId) {
  const hash = crypto.randomUUID().replaceAll('-', '').padEnd(40, '0').slice(0, 40)
  const { resourceRef } = await issueTorrentResourceRef(
    env.downloadResourceRefSecret,
    instance.admin.userId,
    'tmdb:movie:550',
    {
      id: `item-${hash}`,
      downloadTarget: null,
      title: `Release ${hash.slice(0, 6)}`,
      fileName: 'release.mkv',
      indexer: 'mock',
      size: 16,
      seeders: 10,
      leechers: 1,
      files: 1,
      protocol: 'torrent',
      publishDate: '2026-12-01T00:00:00.000Z',
      downloadUrl: null,
      magnetUrl: `magnet:?xt=urn:btih:${hash}`,
      infoUrl: null,
      infoHash: hash,
      categories: ['Movies/HD'],
      categoryIds: [2040],
      indexerFlags: [],
      imdbId: null,
      tmdbId: 550,
      tvdbId: null,
    },
  )
  const response = await apiFetch('/api/downloads', {
    method: 'POST',
    cookie: instance.admin.cookie,
    headers: { 'Idempotency-Key': `dl-${crypto.randomUUID()}` },
    body: JSON.stringify({ resourceRef, downloaderId, storageId: instance.storageId }),
  })
  expect(response.status).toBe(201)
  return (await response.json()) as { id: string; status: string; queueReason?: string }
}

async function readDownload(instance: Instance, id: string) {
  const response = await apiFetch(`/api/downloads/${id}`, { cookie: instance.admin.cookie })
  expect(response.status).toBe(200)
  return (await response.json()) as {
    id: string
    status: string
    stage: string | null
    error?: string | null
    queueReason?: string
    downloaderId: string
  }
}

async function createDirectDownload(instance: Instance) {
  const deps = createDeps(env)
  const record = newDownloadRecord({
    userId: instance.admin.userId,
    idempotencyKey: `direct-${crypto.randomUUID()}`,
    requestHash: 'direct',
    resourceRef: 'torrent-ref:test',
    resourceKey: 'test:release',
    downloaderId: instance.downloaderId,
    storageId: instance.storageId,
    infoHash: null,
    spec: {
      sourceType: 'http',
      uri: 'https://files.test/track.mp3',
      title: 'Track.mp3',
      category: 'media:music',
      tags: [],
    },
    isAutoRouted: false,
  })
  await deps.downloadsRepo.create(record)
  return startDownloadTask(deps, env, record)
}

const started = (node: HostedNode, downloadId: string) =>
  node.frames.some((frame) => frame.type === 'task.start' && frame.downloadId === downloadId)

describe('hosted tasks in the cloud queue', () => {
  it('queues a hosted download past the account limit with its reason, and runs it once the cloud starts it and a node claims it [spec: downloads/hosted/waits-its-turn]', async () => {
    const instance = await hostedInstance()
    const node = await joinHostedNode(instance, 'node-a')

    const first = await createDownload(instance)
    expect(first).toMatchObject({ status: 'submitted' })
    expect(first).not.toHaveProperty('queueReason')
    expect(started(node, first.id)).toBe(true)
    expect(await node.claim(first.id)).toMatchObject({ type: 'task.assign', downloadId: first.id })

    const second = await createDownload(instance)
    expect(second).toMatchObject({ status: 'queued', queueReason: 'account-limit' })
    expect(await readDownload(instance, second.id)).toMatchObject({ status: 'queued', queueReason: 'account-limit' })
    expect(started(node, second.id)).toBe(false)
    expect(node.hub.messages.some((message) => message.downloadId === second.id)).toBe(false)

    node.channel.receive({
      type: 'usage.report',
      attachmentId: instance.attachmentId,
      downloadId: first.id,
      final: true,
    })
    expect(started(node, second.id)).toBe(true)
    expect(await node.claim(second.id)).toMatchObject({
      type: 'task.assign',
      downloadId: second.id,
      storageId: instance.storageId,
    })
    node.ws.send(JSON.stringify({ type: 'task.progress', downloadId: second.id, downloadedBytes: 4, totalBytes: 16 }))
    await expect.poll(async () => (await readDownload(instance, second.id)).status).toBe('running')
    expect(await readDownload(instance, second.id)).not.toHaveProperty('queueReason')
    node.ws.close(1000, 'done')
  })

  it('starts a direct download while the account’s torrent places are full [spec: downloads/hosted/direct-counted-apart]', async () => {
    const instance = await hostedInstance()
    const node = await joinHostedNode(instance, 'node-a')

    const torrent = await createDownload(instance)
    expect(torrent).toMatchObject({ status: 'submitted' })
    expect(started(node, torrent.id)).toBe(true)

    const direct = await createDirectDownload(instance)
    expect(direct).toMatchObject({ status: 'submitted' })
    expect(started(node, direct.id)).toBe(true)
    expect(await readDownload(instance, direct.id)).not.toHaveProperty('queueReason')

    const waiting = await createDownload(instance)
    expect(waiting).toMatchObject({ status: 'queued', queueReason: 'account-limit' })
    expect(started(node, waiting.id)).toBe(false)

    node.ws.close(1000, 'done')
  })

  it('refuses a claim from a node not joined to the hosted downloader, and for a withdrawn or moved download [spec: downloads/hosted/runs-only-on-hosted-nodes]', async () => {
    const instance = await hostedInstance()
    const waiting = await createDownload(instance)
    expect(waiting).toMatchObject({ status: 'queued', queueReason: 'pool-full' })

    const own = await apiFetch('/api/downloaders', {
      method: 'POST',
      cookie: instance.admin.cookie,
      body: JSON.stringify({
        description: 'Own node',
        kind: 'agent',
        credentials: {},
        options: {},
        enabled: true,
      }),
    })
    const ownId = ((await own.json()) as { id: string }).id
    const code = await apiFetch(`/api/downloaders/${ownId}/join-codes`, {
      method: 'POST',
      cookie: instance.admin.cookie,
    })
    const { joinCode } = (await code.json()) as { joinCode: string }
    const ownKey = await nodeKey()
    const ownJoin = await apiFetch('/api/downloaders/joins', {
      method: 'POST',
      headers: { DPoP: await nodeProof(ownKey, 'POST', `${ORIGIN}/api/downloaders/joins`) },
      body: JSON.stringify({ joinCode, nodePublicKey: ownKey.publicJwk }),
    })
    expect(ownJoin.status).toBe(201)
    const ownSession = await openSession(ownId, ownKey)
    expect(await ownSession.claim(waiting.id)).toEqual({
      type: 'task.refused',
      downloadId: waiting.id,
      reason: 'not-hosted-node',
    })

    const canceled = await apiFetch(`/api/downloads/${waiting.id}/cancellation`, {
      method: 'PUT',
      cookie: instance.admin.cookie,
    })
    expect(canceled.status).toBe(201)
    expect(instance.cloud.tasks.has(`${instance.attachmentId}:${waiting.id}`)).toBe(false)
    const node = await joinHostedNode(instance, 'node-b')
    expect(await node.claim(waiting.id)).toEqual({
      type: 'task.refused',
      downloadId: waiting.id,
      reason: 'not-waiting',
    })

    const moved = await createDownload(instance, ownId)
    expect(await node.claim(moved.id)).toEqual({ type: 'task.refused', downloadId: moved.id, reason: 'not-waiting' })
    expect(node.hub.messages.some((message) => message.type === 'task.assign')).toBe(false)
    expect(await readDownload(instance, waiting.id)).toMatchObject({ status: 'canceled' })
    node.ws.close(1000, 'done')
    ownSession.ws.close(1000, 'done')
  })

  it('issues another join code while the cloud wants more nodes, and keeps each download and its stream reads on the node that claimed it', async () => {
    const instance = await hostedInstance()
    const first = await joinHostedNode(instance, 'node-a')
    const codes = () => instance.cloud.attachmentRequests.filter((request) => request.joinCode).length

    const before = codes()
    await instance.sync()
    expect(codes()).toBe(before)

    instance.cloud.setNodesWanted(instance.instanceId, 2)
    const frames: FakeNodeFrame[] = []
    const channel = instance.cloud.connectNode('node-b', (frame) => frames.push(frame))
    await instance.sync()
    expect(codes()).toBe(before + 1)
    const request = frames.find((frame) => frame.type === 'join.request')
    expect(request).toMatchObject({ attachmentId: instance.attachmentId, joinCode: expect.stringMatching(/^akj_/u) })
    const key = await nodeKey()
    const joined = await apiFetch('/api/downloaders/joins', {
      method: 'POST',
      headers: { DPoP: await nodeProof(key, 'POST', `${ORIGIN}/api/downloaders/joins`) },
      body: JSON.stringify({ joinCode: request?.joinCode, nodePublicKey: key.publicJwk, nodeName: 'node-b' }),
    })
    expect(joined.status).toBe(201)
    expect(await joined.json()).toMatchObject({ downloaderId: instance.downloaderId })
    channel.receive({ type: 'join.result', attachmentId: instance.attachmentId, ok: true })
    const second: HostedNode = {
      name: 'node-b',
      key,
      frames,
      channel,
      ...(await openSession(instance.downloaderId, key)),
    }
    expect(instance.cloud.attachments.get(instance.attachmentId)?.nodes).toEqual(['node-a', 'node-b'])

    const download = await createDownload(instance)
    expect(started(first, download.id)).toBe(true)
    const assignment = await first.claim(download.id)
    expect(assignment).toMatchObject({ type: 'task.assign', downloadId: download.id })
    expect(await second.claim(download.id)).toEqual({
      type: 'task.refused',
      downloadId: download.id,
      reason: 'not-waiting',
    })

    first.ws.send(
      JSON.stringify({
        type: 'task.metadata',
        downloadId: download.id,
        infoHash: 'f'.repeat(40),
        totalBytes: 16,
        name: 'release',
        pieceLength: 16,
        pieceCount: 1,
        files: [{ index: 0, path: 'release/movie.mp4', offset: 0, length: 16 }],
      }),
    )
    await expect.poll(async () => (await readDownload(instance, download.id)).status).toBe('running')
    const read = apiFetch(`/api/downloads/${download.id}/files/0/stream`, {
      cookie: instance.admin.cookie,
      headers: { Range: 'bytes=0-' },
    })
    const want = await first.hub.next((message) => message.type === 'stream.want' && message.downloadId === download.id)
    expect(want).toMatchObject({ fileIdx: 0, offset: 0 })
    const uploaded = await apiFetch(`/api/downloads/${download.id}/stream-pieces/0`, {
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${assignment.uploadToken}`,
        'Content-Type': 'application/octet-stream',
        'Content-Length': '16',
      },
      body: new Uint8Array(16).fill(7),
    })
    expect(uploaded.status).toBe(204)
    expect((await read).status).toBe(206)
    expect(second.hub.messages.some((message) => message.type === 'stream.want')).toBe(false)

    second.ws.send(JSON.stringify({ type: 'task.failed', downloadId: download.id, error: 'not mine' }))
    first.ws.send(
      JSON.stringify({ type: 'task.progress', downloadId: download.id, downloadedBytes: 16, totalBytes: 16 }),
    )
    await expect.poll(async () => (await readDownload(instance, download.id)).status).toBe('running')
    first.ws.close(1000, 'done')
    second.ws.close(1000, 'done')
  })

  it('asks a hosted node for hashes and permits it to report them itself [spec: downloads/hash-cache/reporting/reported]', async () => {
    const instance = await hostedInstance()
    const node = await joinHostedNode(instance, 'node-a')
    const download = await createDownload(instance)
    expect(await node.claim(download.id)).toMatchObject({
      type: 'task.assign',
      downloadId: download.id,
      hashReportsUrl: `${CLOUD}/v1/hash-cache/reports`,
    })
    node.ws.send(JSON.stringify({ type: 'permit.request' }))
    const { permit } = await node.hub.next((message) => message.type === 'permit.result')
    expect(await instance.cloud.hashCache.readPermit(permit as string, node.key.thumbprint)).toMatchObject({
      instanceId: instance.instanceId,
    })
    node.ws.close(1000, 'done')
  })

  it('keeps a failed download terminal when late progress arrives [spec: downloads/tasks/progress/terminal-stays-terminal]', async () => {
    const instance = await hostedInstance()
    const own = await ownNode(instance)
    const session = await own.open()
    const download = await createDownload(instance, own.id)
    const marker = await createDownload(instance, own.id)
    session.ws.send(JSON.stringify({ type: 'task.failed', downloadId: download.id, error: 'Disk full' }))
    await expect.poll(async () => (await readDownload(instance, download.id)).status).toBe('failed')

    session.ws.send(JSON.stringify({ type: 'task.progress', downloadId: download.id, downloadedBytes: 8 }))
    session.ws.send(JSON.stringify({ type: 'task.progress', downloadId: marker.id, downloadedBytes: 1 }))
    await expect.poll(async () => (await readDownload(instance, marker.id)).status).toBe('running')
    expect(await readDownload(instance, download.id)).toMatchObject({
      status: 'failed',
      progress: { downloadedBytes: 0, downloadBps: 0 },
      error: 'Disk full',
    })
    session.ws.close(1000, 'done')
  })

  it('lets a hosted download wait again when the node turns it down for a claim that lapsed [spec: downloads/nodes/lapsed-claim-waits]', async () => {
    const instance = await hostedInstance()
    const node = await joinHostedNode(instance, 'node-a')
    const download = await createDownload(instance)
    expect(await node.claim(download.id)).toMatchObject({ type: 'task.assign', downloadId: download.id })
    expect(await readDownload(instance, download.id)).toMatchObject({ status: 'submitted', stage: 'downloading' })

    node.ws.send(
      JSON.stringify({ type: 'task.failed', downloadId: download.id, error: 'not_claimed', reason: 'not_claimed' }),
    )
    await expect.poll(async () => (await readDownload(instance, download.id)).stage).toBeNull()
    expect(await readDownload(instance, download.id)).toMatchObject({ status: 'submitted', error: null })

    instance.cloud.setNodesWanted(instance.instanceId, 2)
    await instance.sync()
    const other = await joinHostedNode(instance, 'node-b')
    expect(await other.claim(download.id)).toMatchObject({ type: 'task.assign', downloadId: download.id })
    for (const session of [node, other]) session.ws.close(1000, 'done')
  })

  it('submits a download to the cloud again when the node running it goes away [spec: downloads/hosted/waits-again-without-node]', async () => {
    const instance = await hostedInstance()
    const node = await joinHostedNode(instance, 'node-a')
    const download = await createDownload(instance)
    expect(await node.claim(download.id)).toMatchObject({ type: 'task.assign' })
    node.ws.send(JSON.stringify({ type: 'task.progress', downloadId: download.id, downloadedBytes: 4, totalBytes: 16 }))
    await expect.poll(async () => (await readDownload(instance, download.id)).status).toBe('running')

    node.channel.close()
    expect(instance.cloud.tasks.has(`${instance.attachmentId}:${download.id}`)).toBe(false)
    node.ws.close(1001, 'gone')

    await expect
      .poll(() => instance.cloud.tasks.get(`${instance.attachmentId}:${download.id}`)?.status, { timeout: 5_000 })
      .toBe('queued')
    await expect
      .poll(async () => readDownload(instance, download.id), { timeout: 5_000 })
      .toMatchObject({ status: 'queued', queueReason: 'pool-full' })

    instance.cloud.setNodesWanted(instance.instanceId, 2)
    await instance.sync()
    const replacement = await joinHostedNode(instance, 'node-c')
    expect(started(replacement, download.id)).toBe(true)
    expect(await replacement.claim(download.id)).toMatchObject({ type: 'task.assign', downloadId: download.id })
    replacement.ws.close(1000, 'done')
  })

  it('keeps a hosted download claimable when the node disconnects while the cloud still reports it running [spec: downloads/hosted/requeues-while-cloud-running]', async () => {
    const instance = await hostedInstance()
    const node = await joinHostedNode(instance, 'node-a')
    const download = await createDownload(instance)
    expect(await node.claim(download.id)).toMatchObject({ type: 'task.assign' })
    node.channel.receive({
      type: 'usage.report',
      attachmentId: instance.attachmentId,
      downloadId: download.id,
      state: 'running',
    })
    node.ws.send(JSON.stringify({ type: 'task.progress', downloadId: download.id, downloadedBytes: 4, totalBytes: 16 }))
    await expect.poll(async () => (await readDownload(instance, download.id)).status).toBe('running')

    node.ws.close(1001, 'restarting')
    await expect
      .poll(async () => readDownload(instance, download.id), { timeout: 5_000 })
      .toMatchObject({ status: 'submitted', error: null })

    const deps = createDeps(env)
    const current = await deps.downloadsRepo.get(instance.admin.userId, download.id)
    expect(current).not.toBeNull()
    await deps.downloadsRepo.update(instance.admin.userId, download.id, current!.updatedAt, {
      status: 'submissionUnknown',
      downloaderNodeId: null,
      error: 'temporary cloud error',
    })
    const reconnected = await openSession(instance.downloaderId, node.key)
    reconnected.ws.send(
      JSON.stringify({ type: 'task.progress', downloadId: download.id, downloadedBytes: 8, totalBytes: 16 }),
    )
    const marker = await createDownload(instance)
    expect(await reconnected.claim(marker.id)).toMatchObject({ type: 'task.assign' })
    reconnected.ws.send(
      JSON.stringify({ type: 'task.progress', downloadId: marker.id, downloadedBytes: 1, totalBytes: 2 }),
    )
    await expect.poll(async () => (await readDownload(instance, marker.id)).status).toBe('running')
    expect(await readDownload(instance, download.id)).toMatchObject({
      status: 'submissionUnknown',
    })
    expect((await deps.downloadsRepo.get(instance.admin.userId, download.id))?.error).toBe('temporary cloud error')

    expect(await reconnected.claim(download.id)).toMatchObject({ type: 'task.assign', downloadId: download.id })
    reconnected.ws.close(1000, 'done')
  })

  it('cancels a hosted download with its abort reason when task.abort arrives after disconnect and requeue [spec: downloads/hosted/abort-after-disconnect]', async () => {
    const instance = await hostedInstance()
    const node = await joinHostedNode(instance, 'node-a')
    const queuedAfterDisconnect = await createDownload(instance)
    expect(await node.claim(queuedAfterDisconnect.id)).toMatchObject({ type: 'task.assign' })
    node.ws.send(
      JSON.stringify({
        type: 'task.progress',
        downloadId: queuedAfterDisconnect.id,
        downloadedBytes: 4,
        totalBytes: 16,
      }),
    )
    await expect.poll(async () => (await readDownload(instance, queuedAfterDisconnect.id)).status).toBe('running')

    node.channel.receive({
      type: 'usage.report',
      attachmentId: instance.attachmentId,
      downloadId: queuedAfterDisconnect.id,
      final: true,
    })
    node.channel.close()
    node.ws.close(1001, 'network-drop')
    await expect
      .poll(async () => readDownload(instance, queuedAfterDisconnect.id), { timeout: 5_000 })
      .toMatchObject({ status: 'queued', queueReason: 'pool-full' })
    expect(instance.cloud.tasks.has(`${instance.attachmentId}:${queuedAfterDisconnect.id}`)).toBe(true)

    const reconnected = await openSession(instance.downloaderId, node.key)
    reconnected.ws.send(
      JSON.stringify({ type: 'task.abort', downloadId: queuedAfterDisconnect.id, reason: 'quota_exceeded' }),
    )
    await expect
      .poll(async () => readDownload(instance, queuedAfterDisconnect.id), { timeout: 5_000 })
      .toMatchObject({ status: 'canceled', stage: null, error: 'quota_exceeded' })
    expect(await readDownload(instance, queuedAfterDisconnect.id)).not.toHaveProperty('queueReason')
    expect(instance.cloud.tasks.has(`${instance.attachmentId}:${queuedAfterDisconnect.id}`)).toBe(false)

    const deps = createDeps(env)
    const unknown = await createDownload(instance)
    const unknownRow = await deps.downloadsRepo.get(instance.admin.userId, unknown.id)
    expect(unknownRow).not.toBeNull()
    await deps.downloadsRepo.update(instance.admin.userId, unknown.id, unknownRow!.updatedAt, {
      status: 'submissionUnknown',
      downloaderNodeId: null,
      error: 'The cloud did not take the task.',
    })
    reconnected.ws.send(JSON.stringify({ type: 'task.abort', downloadId: unknown.id, reason: 'quota_exceeded' }))
    await expect
      .poll(async () => readDownload(instance, unknown.id), { timeout: 5_000 })
      .toMatchObject({ status: 'canceled', stage: null, error: 'quota_exceeded' })

    reconnected.ws.close(1000, 'done')
  })

  it('submits a live stream to the cloud queue rather than refusing it, and a player retry reuses it', async () => {
    const instance = await hostedInstance()
    const node = await joinHostedNode(instance, 'node-a')
    const running = await createDownload(instance)
    expect(await node.claim(running.id)).toMatchObject({ type: 'task.assign' })

    const deps = createDeps(env)
    const infoHash = 'c'.repeat(40)
    const ticket = {
      kind: 'live' as const,
      userId: instance.admin.userId,
      magnet: `magnet:?xt=urn:btih:${infoHash}`,
      infoHash,
      mediaKey: 'tmdb:movie:45745',
      title: 'Sintel 2010',
      season: null,
      episode: null,
      exp: Math.floor(Date.now() / 1000) + 3600,
    }
    const play = () =>
      openLiveStream(
        deps,
        env,
        env.connectorCredentialsSecret,
        { ticket, limit: 2 },
        { filesWaitMs: 50, filesPollMs: 10 },
      )

    await expect(play()).rejects.toBeInstanceOf(StreamQueuedError)
    const attempts = await deps.downloadsRepo.listByIdempotencyPrefix(instance.admin.userId, `stremio:${infoHash}:`)
    expect(attempts).toHaveLength(1)
    expect(attempts[0]).toMatchObject({ status: 'queued', queueReason: 'account-limit' })
    expect(instance.cloud.tasks.get(`${instance.attachmentId}:${attempts[0]?.id}`)).toMatchObject({ status: 'queued' })

    await expect(play()).rejects.toBeInstanceOf(StreamQueuedError)
    expect(
      await deps.downloadsRepo.listByIdempotencyPrefix(instance.admin.userId, `stremio:${infoHash}:`),
    ).toHaveLength(1)
    node.ws.close(1000, 'done')
  })

  it('shows the build of a hosted node that reconnects with a new version and commit [spec: downloads/nodes/hosted-reconnect-refreshes-build]', async () => {
    const instance = await hostedInstance()
    const first = await joinHostedNode(instance, 'node-a')
    instance.cloud.setNodesWanted(instance.instanceId, 2)
    await instance.sync()
    const second = await joinHostedNode(instance, 'node-b')
    const listedNode = async () => {
      const response = await apiFetch('/api/downloaders?include=totals', { cookie: instance.admin.cookie })
      expect(response.status).toBe(200)
      const { items } = (await response.json()) as {
        items: Array<{ id: string; node: Record<string, unknown> | null }>
      }
      return items.find((item) => item.id === instance.downloaderId)?.node ?? null
    }
    expect(await listedNode()).toMatchObject({ keyThumbprint: second.key.thumbprint })

    const reconnected = await openSession(instance.downloaderId, first.key)
    reconnected.ws.send(JSON.stringify({ type: 'worker.hello', agentVersion: '1.2.0', agentCommit: 'abc1234' }))
    await expect.poll(async () => (await listedNode())?.agentCommit).toBe('abc1234')
    expect(await listedNode()).toMatchObject({
      keyThumbprint: first.key.thumbprint,
      agentVersion: '1.2.0',
      agentCommit: 'abc1234',
    })
    const stored = await apiFetch(`/api/downloaders/${instance.downloaderId}/nodes/${first.key.thumbprint}`, {
      cookie: instance.admin.cookie,
    })
    expect(await stored.json()).toMatchObject({ agentVersion: '1.2.0', agentCommit: 'abc1234' })
    for (const session of [first, second, reconnected]) session.ws.close(1000, 'done')
  })
})

async function ownNode(instance: Instance, description = `Own node ${crypto.randomUUID().slice(0, 6)}`) {
  const created = await apiFetch('/api/downloaders', {
    method: 'POST',
    cookie: instance.admin.cookie,
    body: JSON.stringify({ description, kind: 'agent', credentials: {}, options: {}, enabled: true }),
  })
  expect(created.status).toBe(201)
  const id = ((await created.json()) as { id: string }).id
  const code = await apiFetch(`/api/downloaders/${id}/join-codes`, { method: 'POST', cookie: instance.admin.cookie })
  const { joinCode } = (await code.json()) as { joinCode: string }
  const key = await nodeKey()
  const joined = await apiFetch('/api/downloaders/joins', {
    method: 'POST',
    headers: { DPoP: await nodeProof(key, 'POST', `${ORIGIN}/api/downloaders/joins`) },
    body: JSON.stringify({ joinCode, nodePublicKey: key.publicJwk }),
  })
  expect(joined.status).toBe(201)
  return { id, open: () => openSession(id, key) }
}

async function setSuspension(instance: Instance, id: string, method: 'PUT' | 'DELETE') {
  return apiFetch(`/api/downloads/${id}/suspension`, { method, cookie: instance.admin.cookie })
}

describe('routing, pause and resume', () => {
  it("routes automatic downloads by the administrator's order, and moves one waiting in the cloud's queue to a self-hosted node once it is online", async () => {
    const instance = await hostedInstance()
    const hostedNode = await joinHostedNode(instance, 'node-a')
    const own = await ownNode(instance)
    const saved = await apiFetch('/api/downloader-order', {
      method: 'PUT',
      cookie: instance.admin.cookie,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ order: [instance.downloaderId, own.id] }),
    })
    expect(saved.status).toBe(200)
    const ordered = { ...env, settings: { ...env.settings, downloaderOrder: [instance.downloaderId, own.id] } }
    const deps = createDeps(ordered)
    const actor = { userId: instance.admin.userId, isAdmin: true }
    const start = (hash: string) =>
      startStreamingDownload(deps, ordered, actor, `auto:${crypto.randomUUID()}`, { infoHash: hash.repeat(40) })

    const started = await start('d')
    expect(started).toMatchObject({ downloaderId: instance.downloaderId, status: 'submitted', isAutoRouted: true })
    expect(await hostedNode.claim(started.id)).toMatchObject({ type: 'task.assign' })

    const waiting = await start('e')
    expect(waiting).toMatchObject({
      downloaderId: instance.downloaderId,
      status: 'queued',
      queueReason: 'account-limit',
    })
    expect(instance.cloud.tasks.get(`${instance.attachmentId}:${waiting.id}`)).toMatchObject({ status: 'queued' })

    const ownSession = await own.open()
    const assigned = await ownSession.hub.next(
      (message) => message.type === 'task.assign' && message.downloadId === waiting.id,
    )
    expect(assigned).toMatchObject({ downloadId: waiting.id })
    await expect.poll(async () => (await readDownload(instance, waiting.id)).downloaderId).toBe(own.id)
    expect(instance.cloud.tasks.has(`${instance.attachmentId}:${waiting.id}`)).toBe(false)
    expect(await hostedNode.claim(waiting.id)).toMatchObject({ type: 'task.refused', reason: 'not-waiting' })

    const next = await start('f')
    expect(next).toMatchObject({ downloaderId: own.id, status: 'submitted' })
    expect(instance.cloud.tasks.has(`${instance.attachmentId}:${next.id}`)).toBe(false)

    expect(await readDownload(instance, started.id)).toMatchObject({ downloaderId: instance.downloaderId })
    hostedNode.ws.close(1000, 'done')
    ownSession.ws.close(1000, 'done')
  })

  it('pauses a submitted download while its node is away [spec: downloads/tasks/pause/pause-offline]', async () => {
    const instance = await hostedInstance()
    const own = await ownNode(instance)
    const paused = await createDownload(instance, own.id)
    expect((await setSuspension(instance, paused.id, 'PUT')).status).toBe(201)
    expect(await readDownload(instance, paused.id)).toMatchObject({ status: 'paused', managementSupported: true })

    const waiting = await createDownload(instance, own.id)
    const session = await own.open()
    await session.hub.next((message) => message.type === 'task.assign' && message.downloadId === waiting.id)
    expect(session.hub.messages.some((message) => message.downloadId === paused.id)).toBe(false)
    expect((await setSuspension(instance, paused.id, 'DELETE')).status).toBe(204)
    await session.hub.next((message) => message.type === 'task.assign' && message.downloadId === paused.id)
    session.ws.close(1000, 'done')
  })

  it('pauses a self-hosted download keeping its data, resumes it with a fresh assignment, and cancels it past the pause limit', async () => {
    const instance = await hostedInstance()
    const own = await ownNode(instance)
    const session = await own.open()
    const download = await createDownload(instance, own.id)
    const first = await session.hub.next(
      (message) => message.type === 'task.assign' && message.downloadId === download.id,
    )
    session.ws.send(
      JSON.stringify({ type: 'task.progress', downloadId: download.id, downloadedBytes: 8, totalBytes: 16 }),
    )
    await expect.poll(async () => (await readDownload(instance, download.id)).status).toBe('running')
    expect(await readDownload(instance, download.id)).toMatchObject({ managementSupported: true })

    expect((await setSuspension(instance, download.id, 'PUT')).status).toBe(201)
    await session.hub.next((message) => message.type === 'task.pause' && message.downloadId === download.id)
    expect(await readDownload(instance, download.id)).toMatchObject({ status: 'pausing' })
    session.ws.send(
      JSON.stringify({ type: 'task.progress', downloadId: download.id, downloadedBytes: 8, totalBytes: 16 }),
    )
    session.ws.send(JSON.stringify({ type: 'task.paused', downloadId: download.id }))
    await expect.poll(async () => (await readDownload(instance, download.id)).status).toBe('paused')
    expect(await readDownload(instance, download.id)).toMatchObject({
      progress: { downloadedBytes: 8, totalBytes: 16, downloadBps: 0 },
    })

    expect((await setSuspension(instance, download.id, 'DELETE')).status).toBe(204)
    const again = await session.hub.next(
      (message) => message.type === 'task.assign' && message.downloadId === download.id && message !== first,
    )
    expect(again.uploadToken).not.toBe(first.uploadToken)
    expect(await readDownload(instance, download.id)).toMatchObject({ status: 'resuming' })
    session.ws.send(
      JSON.stringify({ type: 'task.progress', downloadId: download.id, downloadedBytes: 12, totalBytes: 16 }),
    )
    await expect.poll(async () => (await readDownload(instance, download.id)).status).toBe('running')

    expect((await setSuspension(instance, download.id, 'PUT')).status).toBe(201)
    await runInDurableObject(env.DOWNLOADER_HUB.getByName(own.id), async (hub, state) => {
      const [socket] = state.getWebSockets()
      const progress = { type: 'task.progress', downloadId: download.id, downloadedBytes: 14, downloadBps: 2 }
      await Promise.all([
        hub.webSocketMessage(socket, JSON.stringify(progress)),
        hub.webSocketMessage(socket, JSON.stringify({ type: 'task.paused', downloadId: download.id })),
      ])
    })
    await expect.poll(async () => (await readDownload(instance, download.id)).status).toBe('paused')
    expect(await readDownload(instance, download.id)).toMatchObject({
      progress: { downloadedBytes: 14, downloadBps: 0 },
    })
    const deps = createDeps(env)
    expect(env.settings.pauseLimitMinutes).toBe(30)
    await cancelLongPausedDownloads(deps, env, Date.now() + 29 * 60_000)
    expect(await readDownload(instance, download.id)).toMatchObject({ status: 'paused' })
    await cancelLongPausedDownloads(deps, env, Date.now() + 31 * 60_000)
    expect(await readDownload(instance, download.id)).toMatchObject({ status: 'canceled' })
    await session.hub.next((message) => message.type === 'task.cancel' && message.downloadId === download.id)
    session.ws.close(1000, 'done')
  })

  it.each([
    'member',
    'node',
  ])('clears the stage when a %s cancels a download [spec: downloads/tasks/pause/cancel-stage]', async (who) => {
    const instance = await hostedInstance()
    const own = await ownNode(instance)
    const session = await own.open()
    const download = await createDownload(instance, own.id)
    await session.hub.next((message) => message.type === 'task.assign' && message.downloadId === download.id)
    expect(await readDownload(instance, download.id)).toMatchObject({ stage: 'downloading' })
    if (who === 'member') {
      const response = await apiFetch(`/api/downloads/${download.id}/cancellation`, {
        method: 'PUT',
        cookie: instance.admin.cookie,
      })
      expect(response.status).toBe(201)
    } else {
      session.ws.send(JSON.stringify({ type: 'task.cancel', downloadId: download.id }))
    }
    await expect
      .poll(async () => readDownload(instance, download.id))
      .toMatchObject({ status: 'canceled', stage: null })
    const row = await env.DB.prepare('SELECT stage FROM downloads WHERE id = ?').bind(download.id).first()
    expect(row?.stage).toBeNull()
    session.ws.close(1000, 'done')
  })

  it('pauses a hosted download, freeing its place, and resumes it through the cloud on the same node once its turn comes', async () => {
    const instance = await hostedInstance()
    const node = await joinHostedNode(instance, 'node-a')
    const download = await createDownload(instance)
    const first = await node.claim(download.id)
    expect(first).toMatchObject({ type: 'task.assign' })
    node.ws.send(JSON.stringify({ type: 'task.progress', downloadId: download.id, downloadedBytes: 8, totalBytes: 16 }))
    await expect.poll(async () => (await readDownload(instance, download.id)).status).toBe('running')

    expect((await setSuspension(instance, download.id, 'PUT')).status).toBe(201)
    await node.hub.next((message) => message.type === 'task.pause' && message.downloadId === download.id)
    node.channel.receive({
      type: 'usage.report',
      attachmentId: instance.attachmentId,
      downloadId: download.id,
      state: 'paused',
    })
    node.ws.send(JSON.stringify({ type: 'task.paused', downloadId: download.id }))
    await expect.poll(async () => (await readDownload(instance, download.id)).status).toBe('paused')

    const other = await createDownload(instance)
    expect(other).toMatchObject({ status: 'submitted' })
    expect(await node.claim(other.id)).toMatchObject({ type: 'task.assign' })

    expect((await setSuspension(instance, download.id, 'DELETE')).status).toBe(204)
    expect(await readDownload(instance, download.id)).toMatchObject({ status: 'queued', queueReason: 'account-limit' })
    expect(instance.cloud.tasks.get(`${instance.attachmentId}:${download.id}`)).toMatchObject({
      nodeId: 'node-a',
      resume: true,
    })

    node.channel.receive({
      type: 'usage.report',
      attachmentId: instance.attachmentId,
      downloadId: other.id,
      final: true,
    })
    expect(node.frames).toContainEqual({
      type: 'task.start',
      attachmentId: instance.attachmentId,
      downloadId: download.id,
      resume: true,
    })
    node.ws.send(JSON.stringify({ type: 'task.claim', downloadId: download.id }))
    const again = await node.hub.next(
      (message) => message.type === 'task.assign' && message.downloadId === download.id && message !== first,
    )
    expect(again.uploadToken).not.toBe(first.uploadToken)
    node.ws.send(
      JSON.stringify({ type: 'task.progress', downloadId: download.id, downloadedBytes: 12, totalBytes: 16 }),
    )
    await expect.poll(async () => (await readDownload(instance, download.id)).status).toBe('running')
    node.ws.close(1000, 'done')
  })

  it('clears stale speed and redispatches a running download when its node reconnects [spec: downloads/tasks/routing/reconnect]', async () => {
    const instance = await hostedInstance()
    const own = await ownNode(instance)
    const session = await own.open()
    const download = await createDownload(instance, own.id)
    const matches = (message: Record<string, unknown>) =>
      message.type === 'task.assign' && message.downloadId === download.id
    await session.hub.next(matches)
    session.ws.send(
      JSON.stringify({ type: 'task.progress', downloadId: download.id, downloadedBytes: 8, downloadBps: 9000 }),
    )
    await expect
      .poll(async () => readDownload(instance, download.id))
      .toMatchObject({
        status: 'running',
        progress: { downloadBps: 9000 },
      })

    session.ws.close(1001, 'restarting')
    await expect
      .poll(async () => readDownload(instance, download.id))
      .toMatchObject({
        status: 'submitted',
        progress: { downloadedBytes: 8, downloadBps: 0, storageUploadBps: 0 },
      })
    const again = await own.open()
    await again.hub.next(matches)
    again.ws.send(JSON.stringify({ type: 'task.progress', downloadId: download.id, downloadedBytes: 12 }))
    await expect
      .poll(async () => readDownload(instance, download.id))
      .toMatchObject({
        status: 'running',
        progress: { downloadedBytes: 12 },
      })
    again.ws.close(1000, 'done')
  })

  it('gives a running download back to its node when the node restarts before its old session is seen closing [spec: downloads/tasks/routing/reconnect]', async () => {
    const instance = await hostedInstance()
    const node = await joinHostedNode(instance, 'node-a')
    const download = await createDownload(instance)
    expect(await node.claim(download.id)).toMatchObject({ type: 'task.assign', downloadId: download.id })
    node.ws.send(
      JSON.stringify({ type: 'task.progress', downloadId: download.id, downloadedBytes: 8, downloadBps: 9000 }),
    )
    await expect.poll(async () => (await readDownload(instance, download.id)).status).toBe('running')

    const restarted = await openSession(instance.downloaderId, node.key)
    expect(await restarted.claim(download.id)).toMatchObject({ type: 'task.assign', downloadId: download.id })
    restarted.ws.send(JSON.stringify({ type: 'task.progress', downloadId: download.id, downloadedBytes: 12 }))
    await expect
      .poll(async () => readDownload(instance, download.id))
      .toMatchObject({ status: 'running', progress: { downloadedBytes: 12 } })
    for (const session of [node, restarted]) session.ws.close(1000, 'done')
  })

  it('queues a started download again when its node cannot reach the instance yet, and starts it once the node can claim it [spec: downloads/hosted/waits-again-without-node]', async () => {
    const instance = await hostedInstance()
    const node = await joinHostedNode(instance, 'node-a')
    node.channel.close()
    node.ws.close(1001, 'restarting')
    const frames: FakeNodeFrame[] = []
    const channel = instance.cloud.connectNode('node-a', (frame) => frames.push(frame))
    channel.receive({ type: 'node.hello', attachments: [{ attachmentId: instance.attachmentId }] })

    const download = await createDownload(instance)
    const startFrame = (frame: FakeNodeFrame) => frame.type === 'task.start' && frame.downloadId === download.id
    expect(frames.filter(startFrame)).toHaveLength(1)
    channel.receive({
      type: 'task.released',
      attachmentId: instance.attachmentId,
      downloadId: download.id,
      reason: 'instance_unreachable',
    })
    expect(instance.cloud.tasks.get(`${instance.attachmentId}:${download.id}`)).toMatchObject({ status: 'queued' })
    expect(frames.filter(startFrame)).toHaveLength(1)

    const session = await openSession(instance.downloaderId, node.key)
    await expect.poll(() => frames.filter(startFrame).length, { timeout: 5_000 }).toBe(2)
    expect(await session.claim(download.id)).toMatchObject({ type: 'task.assign', downloadId: download.id })
    session.ws.close(1000, 'done')
  })
})

describe('Stremio streams on the downloaders', () => {
  const liveTicket = (userId: string, infoHash: string) => ({
    kind: 'live' as const,
    userId,
    magnet: `magnet:?xt=urn:btih:${infoHash}`,
    infoHash,
    mediaKey: 'tmdb:movie:45745',
    title: `Sintel 2010 ${infoHash.slice(0, 4)}`,
    season: null,
    episode: null,
    exp: Math.floor(Date.now() / 1000) + 3600,
  })

  it("pauses the user's earlier stream when they pick another release, and resumes it when they pick it again", async () => {
    const instance = await hostedInstance()
    const own = await ownNode(instance)
    const session = await own.open()
    const ordered = { ...env, settings: { ...env.settings, downloaderOrder: [own.id] } }
    const deps = createDeps(ordered)
    const play = (ticket: ReturnType<typeof liveTicket>) =>
      openLiveStream(
        deps,
        ordered,
        env.connectorCredentialsSecret,
        { ticket, limit: 2 },
        { filesWaitMs: 50, filesPollMs: 10 },
      )
    const running = async (downloadId: string) => {
      session.ws.send(JSON.stringify({ type: 'task.progress', downloadId, downloadedBytes: 8, totalBytes: 16 }))
      await expect.poll(async () => (await deps.downloadsRepo.findById(downloadId))?.status).toBe('running')
    }
    const attempts = (userId: string, hash: string) =>
      deps.downloadsRepo.listByIdempotencyPrefix(userId, `stremio:${hash}:`)

    const other = await signIn('user')
    const othersHash = '7'.repeat(40)
    await expect(play(liveTicket(other.userId, othersHash))).rejects.toMatchObject({ reason: 'piece-timeout' })
    const [othersDownload] = await attempts(other.userId, othersHash)
    await session.hub.next((message) => message.type === 'task.assign' && message.downloadId === othersDownload?.id)
    await running(othersDownload?.id as string)

    const first = '8'.repeat(40)
    await expect(play(liveTicket(instance.admin.userId, first))).rejects.toMatchObject({ reason: 'piece-timeout' })
    const [firstDownload] = await attempts(instance.admin.userId, first)
    const firstAssign = await session.hub.next(
      (message) => message.type === 'task.assign' && message.downloadId === firstDownload?.id,
    )
    await running(firstDownload?.id as string)

    const second = '9'.repeat(40)
    await expect(play(liveTicket(instance.admin.userId, second))).rejects.toMatchObject({ reason: 'piece-timeout' })
    const [secondDownload] = await attempts(instance.admin.userId, second)
    await session.hub.next((message) => message.type === 'task.assign' && message.downloadId === secondDownload?.id)
    await running(secondDownload?.id as string)
    await session.hub.next((message) => message.type === 'task.pause' && message.downloadId === firstDownload?.id)
    expect(await readDownload(instance, firstDownload?.id as string)).toMatchObject({ status: 'pausing' })
    session.ws.send(JSON.stringify({ type: 'task.paused', downloadId: firstDownload?.id }))
    await expect.poll(async () => (await readDownload(instance, firstDownload?.id as string)).status).toBe('paused')
    expect(session.hub.messages.filter((message) => message.type === 'task.cancel')).toEqual([])

    expect(session.hub.messages.some((m) => m.type === 'task.pause' && m.downloadId === othersDownload?.id)).toBe(false)
    expect((await deps.downloadsRepo.get(other.userId, othersDownload?.id as string))?.status).toBe('running')

    await expect(play(liveTicket(instance.admin.userId, first))).rejects.toMatchObject({ reason: 'piece-timeout' })
    const again = await session.hub.next(
      (message) =>
        message.type === 'task.assign' && message.downloadId === firstDownload?.id && message !== firstAssign,
    )
    expect(again.uploadToken).not.toBe(firstAssign.uploadToken)
    expect(await attempts(instance.admin.userId, first)).toHaveLength(1)
    await running(firstDownload?.id as string)
    await session.hub.next((message) => message.type === 'task.pause' && message.downloadId === secondDownload?.id)
    expect((await deps.downloadsRepo.get(other.userId, othersDownload?.id as string))?.status).toBe('running')
    session.ws.close(1000, 'done')
  })

  it('pauses the user’s earlier stream waiting in the hosted queue when they pick another release, and never claims it [spec: stremio/switch-release]', async () => {
    const instance = await hostedInstance()
    const node = await joinHostedNode(instance, 'node-a')
    const busy = await createDownload(instance)
    expect(await node.claim(busy.id)).toMatchObject({ type: 'task.assign', downloadId: busy.id })
    const deps = createDeps(env)
    const play = (ticket: ReturnType<typeof liveTicket>) =>
      openLiveStream(
        deps,
        env,
        env.connectorCredentialsSecret,
        { ticket, limit: 2 },
        { filesWaitMs: 50, filesPollMs: 10 },
      )
    const attempts = (userId: string, hash: string) =>
      deps.downloadsRepo.listByIdempotencyPrefix(userId, `stremio:${hash}:`)
    const other = await signIn('user')
    const othersHash = '7'.repeat(40)
    await expect(play(liveTicket(other.userId, othersHash))).rejects.toBeInstanceOf(StreamQueuedError)
    const [othersStream] = await attempts(other.userId, othersHash)
    expect(othersStream).toMatchObject({ status: 'queued', queueReason: 'account-limit' })

    const firstHash = '8'.repeat(40)
    await expect(play(liveTicket(instance.admin.userId, firstHash))).rejects.toBeInstanceOf(StreamQueuedError)
    const [first] = await attempts(instance.admin.userId, firstHash)
    expect(first).toMatchObject({ status: 'queued', queueReason: 'account-limit' })
    const plain = await createDownload(instance)
    expect(plain).toMatchObject({ status: 'queued', queueReason: 'account-limit' })

    const secondHash = '9'.repeat(40)
    await expect(play(liveTicket(instance.admin.userId, secondHash))).rejects.toBeInstanceOf(StreamQueuedError)
    const [second] = await attempts(instance.admin.userId, secondHash)
    expect(second).toMatchObject({ status: 'queued' })
    expect(await readDownload(instance, first?.id as string)).toMatchObject({ status: 'paused' })
    expect(await deps.downloadsRepo.get(instance.admin.userId, first?.id as string)).toMatchObject({
      queueReason: null,
      suspensionCreatedAt: expect.any(String),
    })
    expect(instance.cloud.tasks.has(`${instance.attachmentId}:${first?.id}`)).toBe(false)
    expect(await deps.downloadsRepo.get(other.userId, othersStream?.id as string)).toMatchObject({
      status: 'queued',
      queueReason: 'account-limit',
    })
    expect(await readDownload(instance, plain.id)).toMatchObject({ status: 'queued', queueReason: 'account-limit' })
    expect(instance.cloud.tasks.has(`${instance.attachmentId}:${othersStream?.id}`)).toBe(true)
    expect(instance.cloud.tasks.has(`${instance.attachmentId}:${plain.id}`)).toBe(true)

    node.channel.receive({
      type: 'usage.report',
      attachmentId: instance.attachmentId,
      downloadId: busy.id,
      final: true,
    })
    expect(node.frames.some((frame) => frame.type === 'task.start' && frame.downloadId === first?.id)).toBe(false)
    expect(await node.claim(first?.id as string)).toEqual({
      type: 'task.refused',
      downloadId: first?.id,
      reason: 'not-waiting',
    })

    await expect(play(liveTicket(instance.admin.userId, firstHash))).rejects.toBeInstanceOf(StreamQueuedError)
    expect(await attempts(instance.admin.userId, firstHash)).toEqual([expect.objectContaining({ id: first?.id })])
    expect(await readDownload(instance, first?.id as string)).toMatchObject({
      status: 'queued',
      queueReason: 'account-limit',
    })
    expect(await deps.downloadsRepo.get(instance.admin.userId, first?.id as string)).toMatchObject({
      suspensionCreatedAt: null,
    })
    expect(await readDownload(instance, second?.id as string)).toMatchObject({ status: 'paused' })
    expect(await deps.downloadsRepo.get(other.userId, othersStream?.id as string)).toMatchObject({ status: 'queued' })
    expect(await readDownload(instance, plain.id)).toMatchObject({ status: 'queued' })
    node.ws.close(1000, 'done')
  })

  it('answers a stream waiting in the cloud queue as queued, and the retry reuses its download', async () => {
    const instance = await hostedInstance()
    const node = await joinHostedNode(instance, 'node-a')
    const busy = await createDownload(instance)
    expect(await node.claim(busy.id)).toMatchObject({ type: 'task.assign' })
    const deps = createDeps(env)
    const hash = '6'.repeat(40)
    const play = () =>
      openLiveStream(
        deps,
        env,
        env.connectorCredentialsSecret,
        { ticket: liveTicket(instance.admin.userId, hash), limit: 2 },
        { filesWaitMs: 50, filesPollMs: 10 },
      )

    const queued = play()
    await expect(queued).rejects.toBeInstanceOf(StreamQueuedError)
    await expect(queued).rejects.toMatchObject({ retryAfterSeconds: 10 })
    const [download] = await deps.downloadsRepo.listByIdempotencyPrefix(instance.admin.userId, `stremio:${hash}:`)
    expect(download).toMatchObject({ status: 'queued', queueReason: 'account-limit' })

    await expect(play()).rejects.toBeInstanceOf(StreamQueuedError)
    expect(await deps.downloadsRepo.listByIdempotencyPrefix(instance.admin.userId, `stremio:${hash}:`)).toEqual([
      expect.objectContaining({ id: download?.id }),
    ])
    node.ws.close(1000, 'done')
  })

  it('switches between releases on a node at a limit of one stream [spec: stremio/switch-release]', async () => {
    const instance = await hostedInstance()
    const own = await ownNode(instance)
    const session = await own.open()
    const ordered = { ...env, settings: { ...env.settings, downloaderOrder: [own.id] } }
    const deps = createDeps(ordered)
    const play = (ticket: ReturnType<typeof liveTicket>) =>
      openLiveStream(
        deps,
        ordered,
        env.connectorCredentialsSecret,
        { ticket, limit: 1 },
        { filesWaitMs: 50, filesPollMs: 10 },
      )
    const running = async (downloadId: string) => {
      session.ws.send(JSON.stringify({ type: 'task.progress', downloadId, downloadedBytes: 8, totalBytes: 16 }))
      await expect.poll(async () => (await deps.downloadsRepo.findById(downloadId))?.status).toBe('running')
    }
    const attempts = (userId: string, hash: string) =>
      deps.downloadsRepo.listByIdempotencyPrefix(userId, `stremio:${hash}:`)

    const first = '8'.repeat(40)
    await expect(play(liveTicket(instance.admin.userId, first))).rejects.toMatchObject({ reason: 'piece-timeout' })
    const [firstDownload] = await attempts(instance.admin.userId, first)
    const firstAssign = await session.hub.next(
      (message) => message.type === 'task.assign' && message.downloadId === firstDownload?.id,
    )
    await running(firstDownload?.id as string)

    const second = '9'.repeat(40)
    await expect(play(liveTicket(instance.admin.userId, second))).rejects.toMatchObject({ reason: 'piece-timeout' })
    const [secondDownload] = await attempts(instance.admin.userId, second)
    await session.hub.next((message) => message.type === 'task.assign' && message.downloadId === secondDownload?.id)
    await session.hub.next((message) => message.type === 'task.pause' && message.downloadId === firstDownload?.id)
    expect(await readDownload(instance, firstDownload?.id as string)).toMatchObject({ status: 'pausing' })
    session.ws.send(JSON.stringify({ type: 'task.paused', downloadId: firstDownload?.id }))
    await expect.poll(async () => (await readDownload(instance, firstDownload?.id as string)).status).toBe('paused')
    expect(session.hub.messages.filter((message) => message.type === 'task.cancel')).toEqual([])
    await running(secondDownload?.id as string)

    await expect(play(liveTicket(instance.admin.userId, first))).rejects.toMatchObject({ reason: 'piece-timeout' })
    const again = await session.hub.next(
      (message) =>
        message.type === 'task.assign' && message.downloadId === firstDownload?.id && message !== firstAssign,
    )
    expect(again.uploadToken).not.toBe(firstAssign.uploadToken)
    expect(await attempts(instance.admin.userId, first)).toEqual([expect.objectContaining({ id: firstDownload?.id })])
    await session.hub.next((message) => message.type === 'task.pause' && message.downloadId === secondDownload?.id)
    session.ws.close(1000, 'done')
  })

  it('switches from a stream waiting in the hosted queue at a limit of one stream [spec: stremio/switch-release]', async () => {
    const instance = await hostedInstance()
    const node = await joinHostedNode(instance, 'node-a')
    const busy = await createDownload(instance)
    expect(await node.claim(busy.id)).toMatchObject({ type: 'task.assign', downloadId: busy.id })
    const deps = createDeps(env)
    const play = (ticket: ReturnType<typeof liveTicket>) =>
      openLiveStream(
        deps,
        env,
        env.connectorCredentialsSecret,
        { ticket, limit: 1 },
        { filesWaitMs: 50, filesPollMs: 10 },
      )
    const attempts = (userId: string, hash: string) =>
      deps.downloadsRepo.listByIdempotencyPrefix(userId, `stremio:${hash}:`)

    const firstHash = '8'.repeat(40)
    await expect(play(liveTicket(instance.admin.userId, firstHash))).rejects.toBeInstanceOf(StreamQueuedError)
    const [first] = await attempts(instance.admin.userId, firstHash)
    expect(first).toMatchObject({ status: 'queued', queueReason: 'account-limit' })

    const secondHash = '9'.repeat(40)
    await expect(play(liveTicket(instance.admin.userId, secondHash))).rejects.toBeInstanceOf(StreamQueuedError)
    const [second] = await attempts(instance.admin.userId, secondHash)
    expect(await readDownload(instance, second?.id as string)).toMatchObject({ status: 'queued' })
    expect(await readDownload(instance, first?.id as string)).toMatchObject({ status: 'paused' })
    expect(await deps.downloadsRepo.get(instance.admin.userId, first?.id as string)).toMatchObject({
      queueReason: null,
      suspensionCreatedAt: expect.any(String),
    })
    expect(instance.cloud.tasks.has(`${instance.attachmentId}:${first?.id}`)).toBe(false)
    node.ws.close(1000, 'done')
  })
})

describe('progress reports', () => {
  it('neither stores nor announces a progress report that changes nothing, and stores and announces one that does [spec: downloads/tasks/progress/unchanged-progress-ignored]', async () => {
    const instance = await hostedInstance()
    const node = await joinHostedNode(instance, 'node-quiet')
    const download = await createDownload(instance)
    expect(await node.claim(download.id)).toMatchObject({ type: 'task.assign', downloadId: download.id })

    const opened = await apiFetch('/api/live', { cookie: instance.admin.cookie, headers: { Upgrade: 'websocket' } })
    expect(opened.status).toBe(101)
    const browser = opened.webSocket as WebSocket
    browser.accept()
    const heard: Array<Record<string, unknown>> = []
    browser.addEventListener('message', (event) => {
      if (event.data !== 'pong') heard.push(JSON.parse(String(event.data)))
    })
    browser.send('ping')
    const progressHeard = () => heard.filter((event) => event.type === 'download.progress' && event.id === download.id)

    const row = async () =>
      (await env.DB.prepare(
        'SELECT updated_at AS updatedAt, downloaded_bytes AS downloadedBytes, download_bps AS downloadBps, stage FROM downloads WHERE id = ?',
      )
        .bind(download.id)
        .first()) as { updatedAt: number; downloadedBytes: number; downloadBps: number; stage: string }
    const metered = async () =>
      Number(
        (await env.DB.prepare('SELECT coalesce(sum(downloaded_bytes), 0) AS bytes FROM hosted_download_usages').first())
          ?.bytes,
      )
    const report = (frame: Record<string, unknown>) =>
      node.ws.send(JSON.stringify({ type: 'task.progress', downloadId: download.id, ...frame }))

    const meteredBefore = await metered()
    report({ stage: 'downloading', downloadedBytes: 4, totalBytes: 16, downloadBps: 2 })
    await expect.poll(async () => (await row()).downloadedBytes).toBe(4)
    const stored = await row()
    await expect.poll(async () => await metered()).toBe(meteredBefore + 4)

    resetLiveEventThrottle()
    heard.length = 0
    report({ stage: 'downloading', downloadedBytes: 4, totalBytes: 16, downloadBps: 2 })
    report({ downloadedBytes: 4, totalBytes: 16 })
    await new Promise((resolve) => setTimeout(resolve, 500))
    expect((await row()).updatedAt).toBe(stored.updatedAt)
    expect(progressHeard()).toEqual([])

    report({ stage: 'downloading', downloadedBytes: 8, totalBytes: 16, downloadBps: 2 })
    await expect.poll(async () => (await row()).downloadedBytes).toBe(8)
    await expect.poll(() => progressHeard()).toEqual([expect.objectContaining({ downloadedBytes: 8, downloadBps: 2 })])
    expect((await row()).updatedAt).toBeGreaterThan(stored.updatedAt)
    await expect.poll(async () => await metered()).toBe(meteredBefore + 8)
    const afterBytes = await row()

    resetLiveEventThrottle()
    heard.length = 0
    report({ stage: 'downloading', downloadedBytes: 8, totalBytes: 16, downloadBps: 0 })
    await expect.poll(async () => (await row()).downloadBps).toBe(0)
    await expect.poll(() => progressHeard()).toEqual([expect.objectContaining({ downloadedBytes: 8, downloadBps: 0 })])
    expect((await row()).updatedAt).toBeGreaterThan(afterBytes.updatedAt)
    expect(await metered()).toBe(meteredBefore + 8)

    resetLiveEventThrottle()
    heard.length = 0
    report({ stage: 'uploading', downloadedBytes: 8, totalBytes: 16, downloadBps: 0 })
    await expect.poll(async () => (await row()).stage).toBe('uploading')
    await expect.poll(() => progressHeard()).toEqual([expect.objectContaining({ stage: 'uploading' })])

    browser.close(1000, 'done')
    node.ws.close(1000, 'done')
  })

  it('stores a reported zero speed and keeps the stored speed when an older node omits it [spec: downloads/tasks/progress/zero-speed-stored]', async () => {
    const instance = await hostedInstance()
    const node = await joinHostedNode(instance, 'node-zero-speed')
    const download = await createDownload(instance)
    expect(await node.claim(download.id)).toMatchObject({ type: 'task.assign', downloadId: download.id })

    const row = async () =>
      (await env.DB.prepare(
        'SELECT downloaded_bytes AS downloadedBytes, download_bps AS downloadBps FROM downloads WHERE id = ?',
      )
        .bind(download.id)
        .first()) as { downloadedBytes: number; downloadBps: number }
    const report = (frame: Record<string, unknown>) =>
      node.ws.send(JSON.stringify({ type: 'task.progress', downloadId: download.id, ...frame }))

    report({ stage: 'downloading', downloadedBytes: 4, totalBytes: 16, downloadBps: 9000 })
    await expect.poll(async () => (await row()).downloadBps).toBe(9000)

    report({ stage: 'downloading', downloadedBytes: 8, totalBytes: 16 })
    await expect.poll(async () => (await row()).downloadedBytes).toBe(8)
    expect((await row()).downloadBps).toBe(9000)

    report({ stage: 'downloading', downloadedBytes: 8, totalBytes: 16, downloadBps: 0 })
    await expect.poll(async () => (await row()).downloadBps).toBe(0)

    node.ws.close(1000, 'done')
  })

  it('keeps the connections and seeders a node reports and the reason it names for a failure [spec: downloads/tasks/progress/progress-stored]', async () => {
    const instance = await hostedInstance()
    const node = await joinHostedNode(instance, 'node-tell-status')
    const download = await createDownload(instance)
    expect(await node.claim(download.id)).toMatchObject({ type: 'task.assign', downloadId: download.id })

    node.ws.send(
      JSON.stringify({
        jsonrpc: '2.0',
        method: 'airtrove.onDownloadProgress',
        params: [
          {
            gid: 'bd58049c015e70db',
            status: 'active',
            totalLength: '16',
            completedLength: '4',
            uploadLength: '0',
            downloadSpeed: '9000',
            uploadSpeed: '0',
            connections: '7',
            numSeeders: '3',
            airtrove: {
              downloadId: download.id,
              stage: 'downloading',
              storageUploadedLength: '0',
              storageUploadSpeed: '0',
            },
          },
        ],
      }),
    )
    await expect
      .poll(async () => readDownload(instance, download.id))
      .toMatchObject({
        status: 'running',
        stage: 'downloading',
        progress: { downloadedBytes: 4, totalBytes: 16, downloadBps: 9000, connections: 7, seeders: 3 },
      })

    node.ws.send(
      JSON.stringify({
        type: 'task.failed',
        downloadId: download.id,
        error: 'download: torrent stalled: no new bytes for 6h0m0s',
        code: 'stalled',
      }),
    )
    await expect.poll(async () => readDownload(instance, download.id)).toMatchObject({ status: 'failed' })
    expect(await readDownload(instance, download.id)).toMatchObject({
      error: 'download: torrent stalled: no new bytes for 6h0m0s',
      failureCode: 'stalled',
    })
    const task = await apiFetch(`/api/node-tasks/${download.id}`, { cookie: instance.admin.cookie })
    expect(await task.json()).toMatchObject({ failureCode: 'stalled', connections: 7, seeders: 3 })

    node.ws.close(1000, 'done')
  })

  it('keeps how far a node has checked a finished download only until its upload [spec: downloads/tasks/progress/check-stored]', async () => {
    const instance = await hostedInstance()
    const node = await joinHostedNode(instance, 'node-checking')
    const download = await createDownload(instance)
    expect(await node.claim(download.id)).toMatchObject({ type: 'task.assign', downloadId: download.id })
    const report = (airtrove: Record<string, string>) =>
      node.ws.send(
        JSON.stringify({
          jsonrpc: '2.0',
          method: 'airtrove.onDownloadProgress',
          params: [
            {
              gid: 'bd58049c015e70db',
              status: 'active',
              totalLength: '16',
              completedLength: '16',
              uploadLength: '0',
              downloadSpeed: '0',
              uploadSpeed: '0',
              connections: '0',
              airtrove: { downloadId: download.id, storageUploadedLength: '0', storageUploadSpeed: '0', ...airtrove },
            },
          ],
        }),
      )

    report({ stage: 'downloading', checkedLength: '0' })
    await expect
      .poll(async () => readDownload(instance, download.id))
      .toMatchObject({ stage: 'downloading', progress: { downloadedBytes: 16, checkedBytes: 0 } })
    report({ stage: 'downloading', checkedLength: '6' })
    await expect.poll(async () => readDownload(instance, download.id)).toMatchObject({ progress: { checkedBytes: 6 } })

    report({ stage: 'uploading', storageUploadedLength: '4' })
    await expect
      .poll(async () => readDownload(instance, download.id))
      .toMatchObject({ stage: 'uploading', progress: { storageUploadedBytes: 4, checkedBytes: null } })

    node.ws.close(1000, 'done')
  })

  it('takes the progress and failure of a node of the previous release as before [spec: downloads/tasks/progress/previous-node-accepted]', async () => {
    const instance = await hostedInstance()
    const node = await joinHostedNode(instance, 'node-previous-release')
    const download = await createDownload(instance)
    expect(await node.claim(download.id)).toMatchObject({ type: 'task.assign', downloadId: download.id })

    node.ws.send(
      JSON.stringify({
        type: 'task.progress',
        downloadId: download.id,
        stage: 'downloading',
        downloadedBytes: 8,
        totalBytes: 16,
        downloadBps: 500,
        storageUploadBps: 0,
      }),
    )
    await expect
      .poll(async () => readDownload(instance, download.id))
      .toMatchObject({
        status: 'running',
        progress: {
          downloadedBytes: 8,
          totalBytes: 16,
          downloadBps: 500,
          checkedBytes: null,
          connections: null,
          seeders: null,
        },
      })

    node.ws.send(JSON.stringify({ type: 'task.failed', downloadId: download.id, error: 'download: disk on fire' }))
    await expect
      .poll(async () => readDownload(instance, download.id))
      .toMatchObject({ status: 'failed', error: 'download: disk on fire', failureCode: null })

    node.ws.close(1000, 'done')
  })
})
