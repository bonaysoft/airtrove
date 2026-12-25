import { env } from 'cloudflare:test'
import { app } from '@server/app'
import { resetReleaseCache } from '@server/modules/platform/wiring'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { sessionCookie, sessionInsert } from './sessions'

const ORIGIN = 'https://app.test'
const UPSTREAM_URL = 'https://upstream.test/repos/bonaysoft/airtrove'

afterEach(() => {
  vi.unstubAllGlobals()
  resetReleaseCache()
})

function apiFetch(testEnv: Cloudflare.Env, path: string, init?: RequestInit & { cookie?: string }) {
  const headers = new Headers(init?.headers)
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

describe('GET /api/version', () => {
  it('returns the running version and cached newer release for admins, and refuses non-admins [spec: instance/version-and-update-check]', async () => {
    const admin = await createUser('admin')
    const member = await createUser('user')

    let upstreamCalls = 0
    const originalFetch = globalThis.fetch
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init)
      if (request.url !== `${UPSTREAM_URL}/releases/latest`) return originalFetch(input, init)
      upstreamCalls += 1
      return new Response(
        JSON.stringify({
          tag_name: 'v1.2.0',
          html_url: 'https://github.com/bonaysoft/airtrove/releases/tag/v1.2.0',
          body: '- Guided onboarding\n- Version update notices',
          published_at: '2026-12-08T00:00:00Z',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      )
    })

    const testEnv = { ...env, UPSTREAM_API_URL: UPSTREAM_URL, APP_VERSION: '1.0.0' }

    const first = await apiFetch(testEnv, '/api/version', { cookie: admin.cookie })
    expect(first.status).toBe(200)
    expect(await first.json()).toMatchObject({
      current: '1.0.0',
      updateAvailable: true,
      latest: {
        version: '1.2.0',
        tagName: 'v1.2.0',
        url: 'https://github.com/bonaysoft/airtrove/releases/tag/v1.2.0',
        notes: '- Guided onboarding\n- Version update notices',
      },
    })

    const second = await apiFetch(testEnv, '/api/version', { cookie: admin.cookie })
    expect(second.status).toBe(200)
    expect(upstreamCalls).toBe(1)

    const refused = await apiFetch(testEnv, '/api/version', { cookie: member.cookie })
    expect(refused.status).toBe(403)
  })
})
