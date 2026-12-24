import { env } from 'cloudflare:test'
import { app } from '@server/app'
import { createDb } from '@server/db/client'
import { holdMetadataCooldown, metadataCooldownUntil } from '@server/modules/metadata'
import { plainSealer } from '@server/modules/platform/testing'
import { createSiteSettings } from '@server/modules/platform/usecases/site-settings'
import { createSiteSettingsRepo } from '@server/modules/platform/wiring'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { seedProLicense } from './pro-license'
import { sessionCookie, sessionInsert } from './sessions'

const AIRMETA = 'https://metadata-busy.app.test'

afterEach(() => vi.unstubAllGlobals())

function request(path: string, cookie: string, init?: RequestInit) {
  const headers = new Headers(init?.headers)
  headers.set('Cookie', cookie)
  return app.fetch(new Request(`https://app.test${path}`, { ...init, headers }), {
    ...env,
    AIRMETA_ORIGIN: AIRMETA,
    AIRMETA_LISTING_CACHE: 'off',
  })
}

async function signInMember(role: 'admin' | 'user' = 'user'): Promise<string> {
  const token = crypto.randomUUID()
  const now = Date.now()
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO users
        (id, name, email, role, disabled, created_at, updated_at)
       VALUES ('busy-member', 'Member', 'member@app.test', ?, 0, ?, ?)`,
    ).bind(role, now, now),
    sessionInsert(env.DB, 'busy-member', token),
  ])
  return await sessionCookie(token)
}

describe('a busy metadata service', () => {
  it('applies the AirMeta cooldown when an edition request is rate limited', async () => {
    const cookie = await signInMember()
    const fetch = vi.fn(async (input: string | URL) => {
      const url = new URL(input.toString())
      expect(url.origin).toBe(AIRMETA)
      expect(url.pathname).toBe('/api/book/editions/OL7353617M')
      return new Response(null, { status: 429, headers: { 'Retry-After': '30' } })
    })
    vi.stubGlobal('fetch', fetch)

    const response = await request('/api/catalog/book-editions/openlibrary%3Aedition%3AOL7353617M', cookie)
    expect(response.status).toBe(503)
    expect(response.headers.get('Retry-After')).toBe('30')
    expect(await env.DB.prepare("SELECT 1 FROM site_settings WHERE key = 'metadata_busy_until'").first()).not.toBeNull()
  })

  it('reports a personal OMDb quota error without starting an AirMeta cooldown', async () => {
    await seedProLicense()
    const cookie = await signInMember('admin')
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL) => {
        const url = new URL(input.toString())
        if (url.origin === AIRMETA) return Response.json({ items: [] })
        expect(url.origin).toBe('https://www.omdbapi.com')
        expect(url.searchParams.get('apikey')).toBe('personal-key')
        return new Response(null, { status: 429 })
      }),
    )
    const edited = await request('/api/metadata-addons/omdb', cookie, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/merge-patch+json' },
      body: JSON.stringify({ enabled: true, apiKey: 'personal-key' }),
    })
    expect(edited.status).toBe(200)
    const response = await request('/api/metadata-samples/omdb', cookie)
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ ok: false, provider: 'omdb', message: 'OMDb request failed: 429' })
    expect(await env.DB.prepare("SELECT 1 FROM site_settings WHERE key = 'metadata_busy_until'").first()).toBeNull()
  })

  it('never shortens the cooldown in D1', async () => {
    const deps = { siteSettings: createSiteSettings(createSiteSettingsRepo(createDb(env)), plainSealer) }
    const now = 1_000_000
    await Promise.all([holdMetadataCooldown(deps, 120, now), holdMetadataCooldown(deps, 30, now)])
    await holdMetadataCooldown(deps, 10, now + 60_000)
    expect(await metadataCooldownUntil(deps, now)).toBe(now + 120_000)
    await holdMetadataCooldown(deps, 120, now + 60_000)
    expect(await metadataCooldownUntil(deps, now)).toBe(now + 180_000)
  })

  it.each([
    { path: 'songs-country/entries?country=us', provider: 'applemusic' },
    { path: 'songs-top/entries', provider: 'deezer' },
    { path: 'songs-spotify/entries?country=us', provider: 'kworb' },
  ])('backs off when AirMeta refuses a $provider chart read', async ({ path, provider }) => {
    const cookie = await signInMember()
    const fetch = vi.fn(async (input: string | URL) => {
      const url = new URL(input.toString())
      if (url.pathname === '/api/mirrors/providers') return Response.json({ items: [{ id: provider }] })
      const chart = provider === 'kworb' ? 'spotify-songs' : `${provider}-tracks`
      expect(url.pathname).toBe(`/api/music/charts/${chart}`)
      return new Response(null, { status: 429, headers: { 'Retry-After': '35' } })
    })
    vi.stubGlobal('fetch', fetch)

    const response = await request(`/api/charts/${path}`, cookie)
    expect(response.status).toBe(503)
    expect(response.headers.get('Retry-After')).toBe('35')
    expect(fetch.mock.calls.filter(([input]) => new URL(input).pathname.startsWith('/api/music/charts/'))).toHaveLength(
      1,
    )
  })

  it('returns metadata-busy and records the cooldown for an admin chart sample', async () => {
    const cookie = await signInMember('admin')
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL) => {
        const url = new URL(input.toString())
        if (url.pathname === '/api/mirrors/providers') return Response.json({ items: [{ id: 'musicbrainz' }] })
        expect(url.pathname).toBe('/api/music/charts/deezer-albums')
        return new Response(null, { status: 429, headers: { 'Retry-After': '35' } })
      }),
    )
    const response = await request('/api/metadata-samples/airmeta', cookie)
    expect(response.status).toBe(503)
    expect(response.headers.get('Retry-After')).toBe('35')
    expect(await response.json()).toMatchObject({ type: 'https://app.test/problems/metadata-busy' })
    const deps = { siteSettings: createSiteSettings(createSiteSettingsRepo(createDb(env)), plainSealer) }
    expect(await metadataCooldownUntil(deps, Date.now())).toBeGreaterThan(Date.now())
  })

  it('tells the member metadata is busy, with when to try again, after asking AirMeta once', async () => {
    const cookie = await signInMember()
    const reads: string[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL) => {
        const url = new URL(input.toString())
        if (url.pathname === '/api/mirrors/providers') {
          return Response.json({ items: [{ id: 'tmdb', name: 'TMDB', basePath: '/api/mirrors/tmdb' }] })
        }
        if (url.origin === AIRMETA) reads.push(url.pathname)
        return Response.json(
          { type: 'about:blank', title: 'Too Many Requests', status: 429 },
          { status: 429, headers: { 'Retry-After': '999999' } },
        )
      }),
    )

    const response = await request('/api/catalog/movies/603', cookie)

    expect(response.status).toBe(503)
    expect(response.headers.get('Retry-After')).toBe('900')
    expect(response.headers.get('Content-Type')).toBe('application/problem+json')
    expect(await response.json()).toMatchObject({
      type: 'https://app.test/problems/metadata-busy',
      status: 503,
      detail: 'Metadata is busy right now; try again shortly.',
      retryAfter: 900,
    })
    expect(reads).toEqual(['/api/mirrors/tmdb/movie/603'])
    const until = await env.DB.prepare(`SELECT value FROM site_settings WHERE key = 'metadata_busy_until'`).first<{
      value: string
    }>()
    expect(Number(until?.value)).toBeGreaterThan(Date.now() + 890_000)
    expect(Number(until?.value)).toBeLessThanOrEqual(Date.now() + 900_000)
  })
})
