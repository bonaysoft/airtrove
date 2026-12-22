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

async function startInstance({ account }: { account: typeof ACCOUNT | null }) {
  const cloud = createFakeCloud({ origin: CLOUD, hasHashCache: true })
  const originalFetch = globalThis.fetch
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init)
    return new URL(request.url).origin === CLOUD ? cloud.handle(request) : originalFetch(input, init)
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
  const storage = await created(
    apiFetch('/api/storages', {
      method: 'POST',
      cookie: admin.cookie,
      body: JSON.stringify({
        name: 'Media S3',
        kind: 's3',
        endpoint: 'https://s3.hashes.test',
        bucket: 'media',
        isDefault: true,
        credentials: { accessKeyId: 'AKIA_HASHES', secretAccessKey: 'SECRET_HASHES' },
      }),
    }),
  )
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
  const askPermit = async () => {
    const answered = permits.length
    ws.send(JSON.stringify({ type: 'permit.request' }))
    await expect.poll(() => permits.length).toBe(answered + 1)
    return permits[answered]
  }
  return { cloud, admin, instanceId, storage, downloader, assignments, key, askPermit }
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
  it('has its own node report to the cloud under the account of the instance [spec: downloads/hash-cache/reported]', async () => {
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

  it('permits only the node that asked [spec: downloads/hash-cache/permit-names-node]', async () => {
    const instance = await startInstance({ account: ACCOUNT })
    const { permit } = await instance.askPermit()
    const stolen = await report(instance, permit as string, reportOf('a whole film'), await nodeKey())
    expect(stolen.status).toBe(401)
    expect(await stolen.json()).toMatchObject({ type: expect.stringMatching(/\/problems\/invalid-permit$/u) })
    expect(instance.cloud.hashCache.reports.size).toBe(0)
  })

  it('asks nodes for nothing and permits nothing without a cloud account [spec: downloads/hash-cache/needs-account]', async () => {
    const instance = await startInstance({ account: null })
    expect((await assignDownload(instance)).hashReportsUrl).toBeUndefined()
    expect(await instance.askPermit()).toEqual({ type: 'permit.result', refusal: 'account-required' })

    const settings = await apiFetch(SETTINGS, { cookie: instance.admin.cookie })
    expect(settings.status).toBe(409)
    expect(await settings.json()).toMatchObject({ type: expect.stringMatching(/\/problems\/account-required$/u) })
    expect((await setReporting(instance, false)).status).toBe(409)
  })

  it('stops asking for hashes while an administrator has reporting off [spec: downloads/hash-cache/turned-off]', async () => {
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
