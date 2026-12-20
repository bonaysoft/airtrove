import type { openapiDocument } from '@server/openapi/openapi'
import { describe, expect, it } from 'vitest'
import { app } from './app'
import type { Env } from './env'
import { ResourceUpstreamError } from './kernel/errors'

const env = {
  ASSETS: { fetch: async () => new Response(null, { status: 404 }) },
  DB: new Proxy(
    {},
    {
      get() {
        throw new Error('Unexpected database access in http wiring test.')
      },
    },
  ),
  PUBLIC_APP_ORIGIN: 'https://app.test',
  authSecret: 'unit-test-better-auth-secret-0123456789abcdef',
  settings: { mailFrom: null, trakt: null, stremioLiveStreamLimit: 2 },
} as unknown as Env

function request(path: string, init?: RequestInit) {
  const headers = new Headers(init?.headers)
  return app.fetch(new Request(`https://app.test${path}`, { ...init, headers }), env)
}

app.get('/__test/upstream-error', () => {
  throw new ResourceUpstreamError('123 Pan refused the download: 5113: daily download traffic exceeded')
})

describe('http wiring', () => {
  it.each([
    '/api',
    '/api/health',
    '/api/openapi.json',
    '/api/docs',
  ])('serves %s without credentials or application dependencies', async (path) => {
    const publicEnv = {
      PUBLIC_APP_ORIGIN: 'https://app.test',
      get DB() {
        throw new Error('Public service metadata must not initialize the database.')
      },
    } as unknown as Env
    const response = await app.fetch(new Request(`https://app.test${path}`), publicEnv)

    expect(response.status).toBe(200)
    expect(response.headers.get('link')).toContain('<https://app.test/api/openapi.json>; rel="service-desc"')
    expect(response.headers.has('www-authenticate')).toBe(false)
    expect(response.headers.has('location')).toBe(false)
    if (path === '/api/docs') {
      expect(response.headers.get('content-type')).toContain('text/html')
      const html = await response.text()
      expect(html).toContain('<title>Airtrove API</title>')
      expect(html).toContain('/api/openapi.json')
      expect(html).toContain('createApiReference')
    } else {
      expect(response.headers.get('content-type')).toContain('application/json')
    }
    if (path === '/api/openapi.json') {
      expect(response.headers.get('etag')).toMatch(/^"[0-9a-f]{32}"$/)
      const document = (await response.json()) as ReturnType<typeof openapiDocument>
      expect(document.info.version).toBe('2.0.0')
      expect(document.paths).toHaveProperty(['/openapi.json', 'get', 'security'], [])
      expect(document.paths).toHaveProperty(['/downloads', 'post', 'security'], [{ accountSession: [] }])
    }
  })

  it('no longer serves protected resource metadata for Agent tokens [spec: auth/agent-tokens-refused]', async () => {
    const response = await request('/.well-known/oauth-protected-resource/api')
    expect(response.status).toBe(404)
  })

  it('answers the sign-in backdrops without a session, and with none when the catalog is unreachable', async () => {
    const response = await request('/auth/backdrops?language=en-US')
    expect(response.status).toBe(200)
    expect(response.headers.get('cache-control')).toBe('no-store')
    expect(await response.json()).toEqual({ items: [] })
    expect((await request('/auth/backdrops?page=2')).status).toBe(422)
  })

  it('serves the health check without authentication', async () => {
    const response = await request('/api/health')
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ ok: true, name: 'airtrove' })
  })

  it('keeps upstream refusal details in the problem response', async () => {
    const response = await request('/__test/upstream-error')
    expect(response.status).toBe(502)
    expect(await response.json()).toMatchObject({
      type: 'https://app.test/problems/upstream-unavailable',
      title: 'The upstream service is unavailable',
      detail: '123 Pan refused the download: 5113: daily download traffic exceeded',
    })
  })

  it('uses authentication rather than a protocol version header for protected routes', async () => {
    const response = await app.fetch(new Request('https://app.test/api/library'), env)
    expect(response.status).toBe(401)
    expect(await response.json()).toMatchObject({
      type: 'https://app.test/problems/authentication-required',
      status: 401,
    })
  })

  it('rejects unauthenticated requests to protected routes', async () => {
    for (const path of ['/api/library/items', '/api/downloads', '/api/catalog/items?q=dune']) {
      const response = await request(path)
      expect(response.status, path).toBe(401)
    }

    for (const path of ['/api/catalog/items?q=dune', '/api/connectors']) {
      expect((await request(path)).headers.get('www-authenticate'), path).toBe('Session realm="api"')
    }
  })

  it('rejects unauthenticated admin routes at the auth wall, not the admin wall', async () => {
    const response = await request('/api/media-sources')
    expect(response.status).toBe(401)
  })
})
