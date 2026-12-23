import { env } from 'cloudflare:test'
import { app } from '@server/app'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createFakeCloud } from '../../scripts/fake-cloud/cloud'
import { sessionCookie, sessionInsert } from './sessions'

const ORIGIN = 'https://app.test'
const CLOUD = 'https://cloud.test'

afterEach(() => {
  vi.unstubAllGlobals()
})

function withCloud() {
  const cloud = createFakeCloud({ origin: CLOUD })
  const originalFetch = globalThis.fetch
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init)
    if (new URL(request.url).origin !== CLOUD) return originalFetch(input, init)
    return cloud.handle(request)
  })
  return { cloud, env: { ...env, CLOUD_ORIGIN: CLOUD } }
}

function apiFetch(testEnv: Cloudflare.Env, path: string, init?: RequestInit & { cookie?: string }) {
  const headers = new Headers(init?.headers)
  if (init?.body && !headers.has('content-type')) headers.set('content-type', 'application/json')
  if (init?.cookie) headers.set('cookie', init.cookie)
  return app.fetch(new Request(`${ORIGIN}${path}`, { ...init, headers }), testEnv)
}

async function createUser(role: 'admin' | 'user') {
  const userId = crypto.randomUUID()
  const sessionToken = crypto.randomUUID()
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO users (id, name, email, role, disabled, created_at, updated_at)
       VALUES (?, ?, ?, ?, 0, ?, ?)`,
    ).bind(userId, `User ${userId.slice(0, 4)}`, `${userId}@app.test`, role, Date.now(), Date.now()),
    sessionInsert(env.DB, userId, sessionToken),
  ])
  return { cookie: await sessionCookie(sessionToken), userId }
}

describe('GET /api/onboarding', () => {
  it('requires onboarding until an indexer and a storage are active, and only reports the downloader [spec: instance/onboarding-status]', async () => {
    const h = withCloud()
    const { cookie } = await createUser('admin')

    const initial = await apiFetch(h.env, '/api/onboarding', { cookie })
    expect(initial.status).toBe(200)
    expect(await initial.json()).toMatchObject({
      required: true,
      steps: {
        downloader: { done: false, hosted: false, selfHostedCount: 0 },
        indexer: { done: false, count: 0 },
      },
    })

    const addedIndexer = await apiFetch(h.env, '/api/indexers', {
      method: 'POST',
      cookie,
      body: JSON.stringify({
        kind: 'knaben',
        endpoint: 'https://api.knaben.org/v1',
        enabled: true,
        credentials: {},
        options: {},
      }),
    })
    expect(addedIndexer.status).toBe(201)

    const afterIndexer = await apiFetch(h.env, '/api/onboarding', { cookie })
    expect(await afterIndexer.json()).toMatchObject({
      required: true,
      steps: {
        downloader: { done: false },
        indexer: { done: true, count: 1 },
      },
    })

    const addedStorage = await apiFetch(h.env, '/api/storages', {
      method: 'POST',
      cookie,
      body: JSON.stringify({
        name: 'Primary S3',
        kind: 's3',
        endpoint: 'https://s3.example.test',
        bucket: 'media',
        region: 'us-east-1',
        prefix: 'library',
        forcePathStyle: true,
        isDefault: true,
        isEnabled: true,
        credentials: { accessKeyId: 'ak', secretAccessKey: 'sk' },
      }),
    })
    expect(addedStorage.status).toBe(201)

    const withoutDownloader = await apiFetch(h.env, '/api/onboarding', { cookie })
    expect(await withoutDownloader.json()).toMatchObject({
      required: false,
      steps: { downloader: { done: false }, indexer: { done: true }, storage: { done: true, count: 1 } },
    })

    const claim = await apiFetch(h.env, '/api/license/claims', { method: 'POST', cookie })
    expect(claim.status).toBe(201)
    const { userCode } = (await claim.json()) as { userCode: string }
    h.cloud.approveClaim(userCode, { id: 'acc_1', name: 'Saltbo' })
    const synced = await apiFetch(h.env, '/api/license/syncs', { method: 'POST', cookie })
    expect(synced.status).toBe(201)

    const ready = await apiFetch(h.env, '/api/onboarding', { cookie })
    expect(await ready.json()).toMatchObject({
      required: false,
      steps: {
        downloader: { done: true, hosted: true, selfHostedCount: 0 },
        indexer: { done: true, count: 1 },
        storage: { done: true, count: 1 },
      },
    })
  })
})
