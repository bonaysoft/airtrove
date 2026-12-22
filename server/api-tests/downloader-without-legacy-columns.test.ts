import { applyD1Migrations, env, reset } from 'cloudflare:test'
import { app } from '@server/app'
import { createDeps } from '@server/composition'
import type { DownloaderSummary } from '@shared/types/acquisition'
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

async function createDownloader(cookie: string, body: Record<string, unknown>): Promise<string> {
  const created = await apiFetch('/api/downloaders', { method: 'POST', cookie, body: JSON.stringify(body) })
  expect(created.status).toBe(201)
  const { id } = (await created.json()) as { id: string }
  return id
}

async function issueJoinCode(cookie: string, downloaderId: string) {
  const issued = await apiFetch(`/api/downloaders/${downloaderId}/join-codes`, { method: 'POST', cookie })
  expect(issued.status).toBe(201)
  return (await issued.json()) as { id: string; joinCode: string }
}

async function join(key: NodeKey, joinCode: string) {
  return apiFetch('/api/downloaders/joins', {
    method: 'POST',
    headers: { DPoP: await proof(key, 'POST', `${ORIGIN}/api/downloaders/joins`) },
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

async function waitFor<T>(predicate: () => Promise<T | null>): Promise<T> {
  const deadline = Date.now() + 5_000
  while (Date.now() < deadline) {
    const value = await predicate()
    if (value !== null) return value
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  throw new Error('Timed out waiting for condition')
}

async function downloaderColumns(): Promise<Set<string>> {
  const { results } = await env.DB.prepare("SELECT name FROM pragma_table_info('downloaders')").all<{
    name: string
  }>()
  return new Set(results.map((row) => row.name))
}

async function restoreSchema() {
  await reset()
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS)
}

describe('downloaders without the legacy columns', () => {
  it('keeps working after the endpoint and credentials_encrypted columns are dropped', async () => {
    const cookie = await createAdmin()
    const agentId = await createDownloader(cookie, { description: 'Node', kind: 'agent', options: {}, enabled: true })
    const firstKey = await nodeKey()
    const firstCode = await issueJoinCode(cookie, agentId)
    expect((await join(firstKey, firstCode.joinCode)).status).toBe(201)

    const hosted = await createDeps(env).downloadersRepo.ensureHosted({
      description: 'Hosted download',
      now: new Date().toISOString(),
    })

    const columns = await downloaderColumns()
    if (columns.has('endpoint')) await env.DB.prepare('ALTER TABLE downloaders DROP COLUMN endpoint').run()
    if (columns.has('credentials_encrypted')) {
      await env.DB.prepare('ALTER TABLE downloaders DROP COLUMN credentials_encrypted').run()
    }

    let ws: WebSocket | null = null
    try {
      const listed = await apiFetch('/api/downloaders', { cookie })
      expect(listed.status).toBe(200)
      const { items } = (await listed.json()) as { items: DownloaderSummary[] }
      expect(items.map((item) => item.id).sort()).toEqual([agentId, hosted.id].sort())

      expect((await apiFetch(`/api/downloaders/${agentId}`, { cookie })).status).toBe(200)
      expect((await apiFetch(`/api/downloaders/${hosted.id}`, { cookie })).status).toBe(200)

      const patched = await apiFetch(`/api/downloaders/${agentId}`, {
        method: 'PATCH',
        cookie,
        headers: { 'Content-Type': 'application/merge-patch+json' },
        body: JSON.stringify({ description: 'Renamed' }),
      })
      expect(patched.status).toBe(200)
      expect(await patched.json()).toMatchObject({ id: agentId, description: 'Renamed' })

      const secondKey = await nodeKey()
      const secondCode = await issueJoinCode(cookie, agentId)
      expect((await join(secondKey, secondCode.joinCode)).status).toBe(201)

      const session = await openSession(agentId, await proof(secondKey, 'GET', sessionUrl(agentId)))
      expect(session.status).toBe(101)
      ws = session.webSocket as WebSocket
      ws.accept()
      const welcome = nextMessage(ws)
      ws.send(JSON.stringify({ type: 'worker.hello', agentVersion: '0.3.0' }))
      expect(JSON.parse(await welcome)).toMatchObject({ type: 'hub.welcome', downloaderId: agentId })
      await waitFor(async () => {
        const response = await apiFetch(`/api/downloaders/${agentId}`, { cookie })
        const view = (await response.json()) as DownloaderSummary
        return view.healthStatus === 'online' ? true : null
      })
      expect((await apiFetch(`/api/downloaders/${agentId}/health`, { cookie })).status).toBe(200)

      const deps = createDeps(env)
      const again = await deps.downloadersRepo.ensureHosted({
        description: 'Hosted download',
        now: new Date().toISOString(),
      })
      expect(again.id).toBe(hosted.id)
      expect(
        await env.DB.prepare(
          "SELECT COUNT(*) AS n FROM downloaders WHERE kind = 'hosted' AND deleted_at IS NULL",
        ).first('n'),
      ).toBe(1)

      const provisioned = await deps.downloadersRepo.provisionHosted(
        hosted.id,
        { attachmentId: 'att_1', status: 'joined' },
        new Date().toISOString(),
      )
      expect(provisioned?.id).toBe(hosted.id)
      const revoked = await deps.downloadersRepo.revokeHosted(hosted.id, Date.now())
      expect(revoked?.id).toBe(hosted.id)

      expect((await apiFetch(`/api/downloaders/${agentId}`, { method: 'DELETE', cookie })).status).toBe(204)
      expect((await apiFetch(`/api/downloaders/${agentId}`, { cookie })).status).toBe(404)
    } finally {
      ws?.close(1000, 'bye')
      await restoreSchema()
    }
  })

  it('ignores the endpoint and credentials an older client sends when creating a downloader', async () => {
    const cookie = await createAdmin()
    const created = await apiFetch('/api/downloaders', {
      method: 'POST',
      cookie,
      body: JSON.stringify({
        description: 'Old client',
        kind: 'agent',
        endpoint: 'https://old-endpoint.test',
        credentials: { token: 'old-client-secret' },
        options: { dir: '/media' },
        enabled: true,
      }),
    })
    expect(created.status).toBe(201)
    const item = (await created.json()) as Record<string, unknown>
    for (const field of ['endpoint', 'credentials', 'configuredCredentials']) {
      expect(item).not.toHaveProperty(field)
    }

    const listed = await apiFetch('/api/downloaders', { cookie })
    expect(listed.status).toBe(200)
    const { items } = (await listed.json()) as { items: Array<Record<string, unknown>> }
    for (const row of items) {
      for (const field of ['endpoint', 'credentials', 'configuredCredentials']) {
        expect(row).not.toHaveProperty(field)
      }
    }

    const detailResponse = await apiFetch(`/api/downloaders/${String(item.id)}`, { cookie })
    expect(detailResponse.status).toBe(200)
    const detail = (await detailResponse.json()) as Record<string, unknown>
    for (const field of ['endpoint', 'credentials', 'configuredCredentials']) {
      expect(detail).not.toHaveProperty(field)
    }
    expect(detail.options).toEqual({ dir: '/media' })

    const stored = await env.DB.prepare('SELECT * FROM downloaders').all()
    expect(JSON.stringify(stored)).not.toContain('old-endpoint.test')
    expect(JSON.stringify(stored)).not.toContain('old-client-secret')
  })

  it('creates a downloader from the fields a new client sends', async () => {
    const cookie = await createAdmin()
    const created = await apiFetch('/api/downloaders', {
      method: 'POST',
      cookie,
      body: JSON.stringify({ kind: 'agent', options: {}, enabled: true }),
    })
    expect(created.status).toBe(201)
  })

  it('ignores the endpoint and credentials an older client sends on update', async () => {
    const cookie = await createAdmin()
    const id = await createDownloader(cookie, {
      description: 'Node',
      kind: 'agent',
      options: { dir: '/media' },
      enabled: true,
    })
    const patched = await apiFetch(`/api/downloaders/${id}`, {
      method: 'PATCH',
      cookie,
      headers: { 'Content-Type': 'application/merge-patch+json' },
      body: JSON.stringify({
        description: 'Renamed',
        endpoint: 'https://old-endpoint.test',
        credentials: { token: 'old-client-secret' },
      }),
    })
    expect(patched.status).toBe(200)
    const item = (await patched.json()) as Record<string, unknown>
    expect(item).toMatchObject({ description: 'Renamed', enabled: true })
    for (const field of ['endpoint', 'credentials', 'configuredCredentials']) {
      expect(item).not.toHaveProperty(field)
    }

    const detailResponse = await apiFetch(`/api/downloaders/${id}`, { cookie })
    expect(detailResponse.status).toBe(200)
    const detail = (await detailResponse.json()) as Record<string, unknown>
    expect(detail.options).toEqual({ dir: '/media' })
    expect(detail.enabled).toBe(true)

    const stored = await env.DB.prepare('SELECT * FROM downloaders').all()
    expect(JSON.stringify(stored)).not.toContain('old-endpoint.test')
    expect(JSON.stringify(stored)).not.toContain('old-client-secret')

    const ignored = await apiFetch(`/api/downloaders/${id}`, {
      method: 'PATCH',
      cookie,
      headers: { 'Content-Type': 'application/merge-patch+json' },
      body: JSON.stringify({ endpoint: 'https://old-endpoint.test', credentials: { token: 'old-client-secret' } }),
    })
    expect(ignored.status).toBe(422)
    const unchanged = await (await apiFetch(`/api/downloaders/${id}`, { cookie })).json()
    expect(unchanged).toEqual(detail)
  })

  it('reads a downloader whose leftover endpoint or corrupt credentials are still stored', async () => {
    const cookie = await createAdmin()
    const id = await createDownloader(cookie, { description: 'Node', kind: 'agent', options: {}, enabled: true })
    const columns = await downloaderColumns()
    if (columns.has('endpoint')) {
      await env.DB.prepare('UPDATE downloaders SET endpoint = ? WHERE id = ?').bind('https://leftover.test', id).run()
    }
    if (columns.has('credentials_encrypted')) {
      await env.DB.prepare('UPDATE downloaders SET credentials_encrypted = ? WHERE id = ?').bind('corrupt', id).run()
    }

    const listed = await apiFetch('/api/downloaders', { cookie })
    expect(listed.status).toBe(200)
    const listText = JSON.stringify(await listed.json())
    expect(listText).not.toContain('leftover.test')
    expect(listText).not.toContain('corrupt')

    const detail = await apiFetch(`/api/downloaders/${id}`, { cookie })
    expect(detail.status).toBe(200)
    const detailText = JSON.stringify(await detail.json())
    expect(detailText).not.toContain('leftover.test')
    expect(detailText).not.toContain('corrupt')

    const patched = await apiFetch(`/api/downloaders/${id}`, {
      method: 'PATCH',
      cookie,
      headers: { 'Content-Type': 'application/merge-patch+json' },
      body: JSON.stringify({ enabled: false }),
    })
    expect(patched.status).toBe(200)
  })
})
