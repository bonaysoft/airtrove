import { env } from 'cloudflare:test'
import { app } from '@server/app'
import { createDeps } from '@server/composition'
import { encryptConnectorPayload } from '@server/modules/platform'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { sessionCookie, sessionInsert } from './sessions'

const origin = 'https://index.test'
const runEnv = { ...env, MUSIC_INDEX_URL: origin, MUSIC_INDEX_KEY: 'test-key' }
const song = { source: 'netease', id: '501', title: 'Sunrise', artists: ['Band'], album: 'Morning', durationMs: 200000 }
const selection = { q: 'Sunrise', source: song.source, id: song.id }
const profile = { externalAccountId: '42', displayName: 'Listener', avatarUrl: null }
const grant = '/api/music-index-downloads'
const requests = '/api/music-index-requests'
const matches = '/api/music-index-tracks?q=Sunrise'
const audio = vi.fn(() => new Response('audio'))
let admin: string
async function signIn(role: 'admin' | 'user') {
  const token = crypto.randomUUID()
  await env.DB.batch([
    env.DB.prepare(
      'INSERT INTO users (id, name, role, disabled, created_at, updated_at) VALUES (?, ?, ?, 0, ?, ?)',
    ).bind(role, role, role, Date.now(), Date.now()),
    sessionInsert(env.DB, role, token),
  ])
  return sessionCookie(token)
}
function call(path: string, body?: unknown, cookie = admin) {
  return app.fetch(
    new Request(new URL(path, 'https://app.test'), {
      headers: { cookie, 'content-type': 'application/json' },
      ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}),
    }),
    runEnv,
  )
}

beforeEach(async () => {
  admin = await signIn('admin')
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input, init)
    const url = new URL(req.url)
    expect(url.origin).toBe(origin)
    expect(req.redirect).toBe('manual')
    if (url.pathname === '/dl/ticket') {
      expect(req.headers.has('authorization')).toBe(false)
      return audio()
    }
    expect(req.headers.get('authorization')).toBe('Bearer test-key')
    if (url.pathname === '/v1/search' && url.searchParams.get('q') === 'Sunrise')
      return Response.json({ items: [{ ...song, url: `${origin}/dl/private` }] })
    if (url.pathname === '/v1/sources')
      return Response.json({ sources: [{ id: 'netease', connected: true, name: 'Service', profile }] })
    if (url.pathname === '/v1/netease/account') return Response.json(profile)
    if (url.pathname === '/v1/netease/resolve') {
      expect(await req.json()).toEqual({ trackId: song.id, quality: 'hires', durationMs: song.durationMs })
      return Response.json({
        url: `${origin}/dl/ticket`,
        headers: {},
        contentType: 'audio/flac',
        extension: 'flac',
        quality: 'hires',
        contentLength: 5,
      })
    }
    return new Response(null, { status: 404 })
  })
})
afterEach(() => {
  vi.unstubAllGlobals()
  audio.mockClear()
})
it('only lets an administrator select a current result and never returns the original ticket', async () => {
  const member = await signIn('user')
  expect((await call(matches, undefined, member)).status).toBe(403)
  for (const path of [requests, grant]) {
    expect((await call(path, selection, member)).status).toBe(403)
    expect((await call(path, { ...selection, id: 'absent' })).status).toBe(404)
    expect((await call(path, { ...selection, url: 'https://other.test' })).status).toBe(422)
    expect((await call(path, selection)).status).toBe(409)
  }
  const list = await call(matches)
  expect(list.status).toBe(200)
  expect(((await list.json()) as { items: unknown[] }).items).toEqual([song])
  expect(audio).not.toHaveBeenCalled()
})
it('creates a normal deduplicated request without a playlist or a catalog lookup', async () => {
  expect((await call('/api/music-index/connections', { platform: song.source })).status).toBe(201)
  const response = await call(requests, selection)
  expect(response.status).toBe(201)
  const body = (await response.json()) as { id: string }
  expect(body).toMatchObject({ status: 'approved', kind: 'music', mediaKey: 'netease:track:501' })
  expect(response.headers.get('Location')).toBe(`https://app.test/api/requests/${body.id}`)
  expect((await call(requests, selection)).status).toBe(409)
})
it('delivers a local file without a node, provider headers or cross-origin redirects [spec: music/index/local]', async () => {
  expect((await call('/api/music-index/connections', { platform: song.source })).status).toBe(201)
  const created = await call(grant, selection)
  expect(created.status).toBe(201)
  const info = (await created.json()) as { href: string }
  expect(info).toMatchObject({ kind: 'file', filename: 'Band - Sunrise.flac', mediaType: 'audio/flac' })
  expect(info.href.startsWith('https://app.test/api/downloads/')).toBe(true)
  expect(JSON.stringify(info)).not.toContain(origin)
  const file = await call(info.href)
  expect(file.status).toBe(200)
  expect(file.headers.get('Content-Disposition')).toContain('Band%20-%20Sunrise.flac')
  expect(new Uint8Array(await file.arrayBuffer())).toEqual(new TextEncoder().encode('audio'))
  expect(await (await call('/api/requests')).json()).toMatchObject({ items: [] })
  expect(await (await call('/api/downloads')).json()).toMatchObject({ items: [] })
  audio.mockImplementationOnce(() => Response.redirect('https://other.test'))
  expect((await call(info.href)).status).toBe(502)
  expect(audio).toHaveBeenCalledTimes(2)
})

it('transfers the original account in the Worker once and retains a rollback copy in D1', async () => {
  const deps = createDeps(runEnv)
  const credentialsEncrypted = await encryptConnectorPayload(runEnv.connectorCredentialsSecret, ['fixture-session'])
  const source = await deps.musicSourcesRepo.save({
    id: crypto.randomUUID(),
    platform: song.source,
    ...profile,
    credentialsEncrypted,
    now: Date.now(),
  })
  let imports = 0
  let connected = false
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input, init)
    const url = new URL(req.url)
    expect(url.origin).toBe(origin)
    expect(req.redirect).toBe('manual')
    expect(req.headers.get('authorization')).toBe('Bearer test-key')
    if (url.pathname === '/v1/sources')
      return Response.json({
        sources: [{ id: song.source, name: 'Music', connected, profile: connected ? profile : null }],
      })
    if (url.pathname === '/v1/netease/import') {
      expect(await req.json()).toEqual({ account: ['fixture-session'] })
      imports++
      connected = true
      return Response.json({ account: profile })
    }
    if (url.pathname === '/v1/netease/account') return Response.json(profile)
    return new Response(null, { status: 404 })
  })
  for (let attempt = 0; attempt < 2; attempt++) {
    const response = await call('/api/music-index/connections', { platform: song.source })
    expect(response.status).toBe(201)
    const body = await response.text()
    expect(body).not.toContain('fixture-session')
    expect(body).not.toContain(credentialsEncrypted)
    expect(JSON.parse(body)).toMatchObject({
      id: source.id,
      externalAccountId: profile.externalAccountId,
      status: 'connected',
    })
    expect(await deps.musicSourcesRepo.get(source.id)).toMatchObject({ indexOrigin: origin, credentialsEncrypted })
  }
  expect(imports).toBe(1)
})
