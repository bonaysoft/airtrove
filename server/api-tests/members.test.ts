import { createExecutionContext, env } from 'cloudflare:test'
import { app } from '@server/app'
import { hashSecret } from '@server/modules/identity'
import { encryptConnectorPayload } from '@server/modules/platform'
import worker from '@server/worker'
import type { MemberDetail, MemberSummary } from '@shared/types/views'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { seedProLicense } from './pro-license'
import { describeRequests } from './request-rows'
import { SESSION_COOKIE } from './sessions'
import { addTmdbSource } from './tmdb-source'

beforeEach(seedProLicense)

const ORIGIN = 'https://app.test'
const ADMIN = { name: 'Saltbo', email: 'admin@app.test', password: 'orbit-lamp-77' }
const MEMBER = { name: 'Mama', email: 'mama@app.test', password: 'mama-own-pass-1' }
const DAY = 24 * 60 * 60 * 1000
const STREMIO_TOKEN = 'memberStremioToken_0123456789abcdefghijklmn'
const jellyfinEnv = env

function request(path: string, init: RequestInit & { cookie?: string } = {}) {
  const headers = new Headers(init.headers)
  if (init.body && !headers.has('content-type')) headers.set('content-type', 'application/json')
  if (init.cookie) headers.set('cookie', init.cookie)
  if (init.method && init.method !== 'GET' && !headers.has('origin')) headers.set('origin', ORIGIN)
  return app.fetch(new Request(`${ORIGIN}${path}`, { ...init, headers, redirect: 'manual' }), env)
}

function post(path: string, body: unknown, cookie?: string) {
  return request(path, { method: 'POST', body: JSON.stringify(body), cookie })
}

function patchMember(userId: string, body: unknown, cookie: string) {
  return request(`/api/members/${userId}`, {
    method: 'PATCH',
    body: JSON.stringify(body),
    headers: { 'content-type': 'application/merge-patch+json' },
    cookie,
  })
}

function cookieFrom(response: Response): string {
  const cookie = response.headers.getSetCookie().find((value) => value.startsWith(`${SESSION_COOKIE}=`))
  if (!cookie) throw new Error(`No session cookie in ${response.status} response`)
  return cookie.split(';')[0] as string
}

function signIn(email: string, password: string) {
  return post('/auth/sign-in/email', { email, password })
}

function json(body: unknown) {
  return new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } })
}

async function tmdb(input: RequestInfo | URL, init?: RequestInit) {
  const url = new URL((input instanceof Request ? input : new Request(input, init)).url)
  if (url.hostname === 'api.themoviedb.org' && url.pathname.includes('/genre/')) return json({ genres: [] })
  const movie = url.hostname === 'api.themoviedb.org' && url.pathname.match(/^\/3\/movie\/(\d+)$/)
  if (movie) return json({ id: Number(movie[1]), title: `Film ${movie[1]}`, release_date: '2026-03-01' })
  return new Response(null, { status: 404 })
}

async function library() {
  const admin = cookieFrom(await post('/auth/setup', ADMIN))
  const created = await post(
    '/auth/admin/create-user',
    { name: MEMBER.name, email: MEMBER.email, password: 'initial-pass-1', role: 'user' },
    admin,
  )
  expect(created.status).toBe(200)
  const memberId = ((await created.json()) as { user: { id: string } }).user.id
  const initial = cookieFrom(await signIn(MEMBER.email, 'initial-pass-1'))
  expect((await post('/auth/password/choose', { password: MEMBER.password }, initial)).status).toBe(204)
  const member = cookieFrom(await signIn(MEMBER.email, MEMBER.password))
  return { admin, member, memberId }
}

async function requestFilm(cookie: string, tmdbId: number) {
  return post('/api/requests', { mediaKey: `tmdb:movie:${tmdbId}` }, cookie)
}

describe('members API', () => {
  beforeEach(async () => {
    vi.stubGlobal('fetch', tmdb)
    await addTmdbSource()
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it('lists members with their policy and this month, and only administrators may', async () => {
    const { admin, member, memberId } = await library()
    expect((await requestFilm(member, 9001)).status).toBe(201)
    await describeRequests()

    const listed = await request('/api/members', { cookie: admin })
    expect(listed.status).toBe(200)
    const { items } = (await listed.json()) as { items: MemberSummary[] }
    expect(items.map((item) => [item.name, item.role, item.autoApprove, item.monthRequests])).toEqual([
      ['Saltbo', 'admin', true, 0],
      ['Mama', 'user', true, 1],
    ])

    const detail = (await (await request(`/api/members/${memberId}`, { cookie: admin })).json()) as MemberDetail
    expect(detail).toMatchObject({
      email: MEMBER.email,
      monthRequests: 1,
      monthWatched: 0,
      watching: null,
      recentRequests: [{ mediaKey: 'tmdb:movie:9001', title: 'Film 9001' }],
      weeklyQuotas: { movie: null, tv: null, music: null, book: null },
    })
    expect(detail.devices).toEqual(expect.arrayContaining([expect.objectContaining({ kind: 'browser' })]))

    expect((await request('/api/members', { cookie: member })).status).toBe(403)
    expect((await patchMember(memberId, { autoApprove: true }, member)).status).toBe(403)
  })

  it('a member without auto-approval waits for an administrator', async () => {
    const { admin, member, memberId } = await library()

    expect(await (await requestFilm(member, 9001)).json()).toMatchObject({ status: 'approved' })

    const off = await patchMember(memberId, { autoApprove: false }, admin)
    expect(off.status).toBe(200)
    expect(await off.json()).toMatchObject({ autoApprove: false })
    expect(await (await requestFilm(member, 9002)).json()).toMatchObject({ status: 'pending' })
  })

  it('refuses a request beyond the weekly quota, saying why and when another fits', async () => {
    const { admin, member, memberId } = await library()
    const set = await patchMember(memberId, { weeklyQuotas: { movie: 2 } }, admin)
    expect(await set.json()).toMatchObject({ weeklyQuotas: { movie: 2, tv: null, music: null, book: null } })

    const first = Date.now()
    expect((await requestFilm(member, 9001)).status).toBe(201)
    expect((await requestFilm(member, 9002)).status).toBe(201)
    const refused = await requestFilm(member, 9003)
    expect(refused.status).toBe(429)
    const problem = (await refused.json()) as { type: string; detail: string; limit: number; retryAt: string }
    expect(problem).toMatchObject({
      type: expect.stringContaining('/problems/request-quota-exceeded'),
      kind: 'movie',
      limit: 2,
      detail: expect.stringContaining('2 movie requests for this week'),
    })
    expect(Date.parse(problem.retryAt)).toBeGreaterThanOrEqual(first + 7 * DAY)
    expect(Number(refused.headers.get('Retry-After'))).toBeGreaterThan((6 * DAY) / 1000)

    const own = (await (await request('/api/request-policy', { cookie: member })).json()) as {
      weeklyQuotas: Record<string, { limit: number; remaining: number; retryAt: string | null }>
    }
    expect(own.weeklyQuotas).toEqual({ movie: { limit: 2, remaining: 0, retryAt: problem.retryAt } })

    expect((await post('/api/requests', { mediaKey: 'tmdb:movie:9004' }, admin)).status).toBe(201)
    expect(await (await patchMember(memberId, { weeklyQuotas: { movie: null } }, admin)).json()).toMatchObject({
      weeklyQuotas: { movie: null },
    })
    expect((await requestFilm(member, 9003)).status).toBe(201)
  })

  it('makes a member an administrator and back, but not oneself', async () => {
    const { admin, member, memberId } = await library()
    const adminId = ((await (await request('/auth/session', { cookie: admin })).json()) as { user: { id: string } })
      .user.id

    expect(await (await patchMember(memberId, { role: 'admin' }, admin)).json()).toMatchObject({
      role: 'admin',
      autoApprove: true,
    })
    expect((await request('/api/members', { cookie: member })).status).toBe(200)

    expect(await (await patchMember(memberId, { role: 'user' }, admin)).json()).toMatchObject({ role: 'user' })
    expect((await request('/api/members', { cookie: member })).status).toBe(403)

    const self = await patchMember(adminId, { role: 'user' }, admin)
    expect(self.status).toBe(409)
    expect((await request(`/api/members/${adminId}`, { method: 'DELETE', cookie: admin })).status).toBe(409)
  })

  it('a removed member cannot sign in, and their data is kept 30 days', async () => {
    const { admin, member, memberId } = await library()
    expect((await requestFilm(member, 9001)).status).toBe(201)
    const appPassword = (await (await post('/api/app-passwords', { name: 'Living room TV' }, member)).json()) as {
      password: string
    }
    await env.DB.prepare(
      `INSERT INTO app_passwords (id, user_id, kind, name, secret_hash, created_at, updated_at)
       VALUES ('token-1', ?, 'stremio', 'Stremio', ?, ?, ?)`,
    )
      .bind(memberId, await hashSecret(STREMIO_TOKEN), Date.now(), Date.now())
      .run()
    expect((await jellyfinSignIn(MEMBER.name, appPassword.password)).status).toBe(200)
    expect((await stremioManifest()).status).toBe(200)

    expect((await request(`/api/members/${memberId}`, { method: 'DELETE', cookie: admin })).status).toBe(204)

    expect((await request('/api/library/states', { cookie: member })).status).toBe(401)
    const refused = await signIn(MEMBER.email, MEMBER.password)
    expect(refused.status).toBe(403)
    expect(await refused.json()).toMatchObject({ code: 'BANNED_USER' })
    expect((await jellyfinSignIn(MEMBER.name, appPassword.password)).status).toBe(401)
    expect((await stremioManifest()).status).not.toBe(200)
    const { items } = (await (await request('/api/members', { cookie: admin })).json()) as { items: MemberSummary[] }
    expect(items.map((item) => item.name)).toEqual(['Saltbo'])
    expect((await request(`/api/members/${memberId}`, { cookie: admin })).status).toBe(404)

    const kept = () =>
      env.DB.prepare('SELECT count(*) AS n FROM requests WHERE requested_by_user_id = ?').bind(memberId).first('n')
    await runSixHourly(Date.now() + 29 * DAY)
    expect(await kept()).toBe(1)
    await runSixHourly(Date.now() + 31 * DAY)
    expect(await kept()).toBe(0)
    expect(await env.DB.prepare('SELECT id FROM users WHERE id = ?').bind(memberId).first()).toBeNull()
  })

  it('a purged member leaves no shelf rows and no download fetched for them', async () => {
    const { admin, member, memberId } = await library()
    const adminId = ((await (await request('/auth/session', { cookie: admin })).json()) as { user: { id: string } })
      .user.id
    const save = (cookie: string) =>
      request(`/api/library/items/${encodeURIComponent('tmdb:movie:9001')}`, {
        method: 'PUT',
        body: JSON.stringify({ status: 'saved' }),
        cookie,
      })
    expect((await save(member)).status).toBe(200)
    expect((await save(admin)).status).toBe(200)
    expect((await post('/api/playlists', { name: 'Road trip', titles: [] }, member)).status).toBe(201)
    const itemId = await env.DB.prepare('SELECT item_id FROM jf_user_playback WHERE user_id = ?')
      .bind(memberId)
      .first<string>('item_id')
    const now = Date.now()
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO jf_playback_history (id, user_id, item_id, item_title, item_type, stopped_at, created_at, updated_at)
         VALUES ('history-1', ?, ?, 'Film 9001', 'Movie', ?, ?, ?)`,
      ).bind(memberId, itemId, now, now, now),
      env.DB.prepare(
        `INSERT INTO jf_user_preferences (user_id, pref_key, data_json, created_at, updated_at)
         VALUES (?, 'display', '{}', ?, ?)`,
      ).bind(memberId, now, now),
      env.DB.prepare(
        `INSERT INTO downloaders (id, kind, endpoint, credentials_encrypted, created_at, updated_at)
         VALUES ('downloader-1', 'agent', 'agent://one', ?, ?, ?)`,
      ).bind(await encryptConnectorPayload(env.connectorCredentialsSecret, {}), now, now),
      env.DB.prepare(
        `INSERT INTO downloads (id, user_id, idempotency_key, request_hash, resource_ref, resource_kind, resource_key,
           downloader_id, spec_json, status, for_user_id, created_at, updated_at)
         VALUES ('download-1', ?, 'key-1', 'hash-1', 'ref-1', 'release', 'tmdb:movie:9001', 'downloader-1', '{}',
           'completed', ?, ?, ?)`,
      ).bind(adminId, memberId, now, now),
    ])
    const rows = async (userId: string) => ({
      marks: await env.DB.prepare('SELECT count(*) AS n FROM jf_user_playback WHERE user_id = ?')
        .bind(userId)
        .first('n'),
      history: await env.DB.prepare('SELECT count(*) AS n FROM jf_playback_history WHERE user_id = ?')
        .bind(userId)
        .first('n'),
      preferences: await env.DB.prepare('SELECT count(*) AS n FROM jf_user_preferences WHERE user_id = ?')
        .bind(userId)
        .first('n'),
      lists: await env.DB.prepare('SELECT count(*) AS n FROM jf_custom_lists WHERE owner_user_id = ?')
        .bind(userId)
        .first('n'),
    })
    expect(await rows(memberId)).toEqual({ marks: 1, history: 1, preferences: 1, lists: 1 })

    expect((await request(`/api/members/${memberId}`, { method: 'DELETE', cookie: admin })).status).toBe(204)
    await runSixHourly(Date.now() + 31 * DAY)

    expect(await rows(memberId)).toEqual({ marks: 0, history: 0, preferences: 0, lists: 0 })
    expect(await rows(adminId)).toMatchObject({ marks: 1 })
    expect(
      await env.DB.prepare('SELECT user_id, for_user_id FROM downloads WHERE id = ?').bind('download-1').first(),
    ).toEqual({ user_id: adminId, for_user_id: null })
  })

  it('removing a member withdraws their open requests so another member can request immediately [spec: requests/withdraw-on-member-removed]', async () => {
    const { admin, member: carol, memberId: carolId } = await library()
    const createdBob = await post(
      '/auth/admin/create-user',
      { name: 'Bob', email: 'bob@app.test', password: 'bob-initial-pass-1', role: 'user' },
      admin,
    )
    expect(createdBob.status).toBe(200)
    const bobInitial = cookieFrom(await signIn('bob@app.test', 'bob-initial-pass-1'))
    expect((await post('/auth/password/choose', { password: 'bob-own-pass-1' }, bobInitial)).status).toBe(204)
    const bob = cookieFrom(await signIn('bob@app.test', 'bob-own-pass-1'))

    expect((await requestFilm(carol, 9010)).status).toBe(201)
    expect((await requestFilm(bob, 9010)).status).toBe(409)

    expect((await request(`/api/members/${carolId}`, { method: 'DELETE', cookie: admin })).status).toBe(204)

    const retry = await requestFilm(bob, 9010)
    expect(retry.status).toBe(201)
    await describeRequests()
    const adminList = (await (await request('/api/requests', { cookie: admin })).json()) as {
      items: Array<{ requester: { name: string }; mediaKey: string }>
    }
    expect(adminList.items.map((item) => [item.requester.name, item.mediaKey])).toEqual([['Bob', 'tmdb:movie:9010']])
  })
})

function jellyfinSignIn(username: string, password: string) {
  return worker.fetch(
    new Request(`${ORIGIN}/jellyfin/Users/AuthenticateByName`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'X-Emby-Authorization': 'MediaBrowser Client="Infuse", Device="tv", DeviceId="tv", Version="8.0"',
      },
      body: JSON.stringify({ Username: username, Pw: password }),
    }),
    jellyfinEnv,
    createExecutionContext(),
  )
}

function stremioManifest() {
  return app.fetch(new Request(`${ORIGIN}/stremio/${STREMIO_TOKEN}/manifest.json`), env)
}

async function runSixHourly(at: number) {
  vi.useFakeTimers({ now: at, toFake: ['Date'] })
  try {
    const waits: Promise<unknown>[] = []
    await worker.scheduled({ cron: '0 */6 * * *', scheduledTime: at, noRetry() {} } as ScheduledController, env, {
      waitUntil: (promise: Promise<unknown>) => waits.push(promise),
      passThroughOnException() {},
    } as never)
    await Promise.allSettled(waits)
  } finally {
    vi.useRealTimers()
  }
}
