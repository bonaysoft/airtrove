import { env } from 'cloudflare:test'
import { app } from '@server/app'
import type { Env } from '@server/env'
import worker from '@server/worker'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { seedProLicense } from './pro-license'
import { sessionCookie, sessionInsert } from './sessions'
import { addTmdbSource } from './tmdb-source'

beforeEach(seedProLicense)

type Session = { userId: string; cookie: string }

const sent: Array<Record<string, unknown>> = []
const testEnv = {
  ...env,
  JOBS: {
    send: async (message: Record<string, unknown>) => {
      sent.push(message)
    },
  },
} as unknown as Env

function api(path: string, session: Session, init: RequestInit = {}, runEnv: Env = testEnv) {
  const headers = new Headers(init.headers)
  headers.set('cookie', session.cookie)
  if (init.body && !headers.has('content-type')) headers.set('content-type', 'application/json')
  return app.fetch(new Request(`https://app.test${path}`, { ...init, headers }), runEnv)
}

async function signIn(name: string, role: 'user' | 'admin'): Promise<Session> {
  const userId = crypto.randomUUID()
  const token = crypto.randomUUID()
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO users (id, name, role, disabled, created_at, updated_at)
       VALUES (?, ?, ?, 0, ?, ?)`,
    ).bind(userId, name, role, Date.now(), Date.now()),
    sessionInsert(env.DB, userId, token),
  ])
  return { userId, cookie: await sessionCookie(token) }
}

async function drain(kind: string) {
  const ofKind = async (message: (typeof sent)[number]) =>
    message.type === 'job' &&
    (await env.DB.prepare('SELECT kind FROM jobs WHERE id = ?').bind(message.jobId).first('kind')) === kind
  const matches = await Promise.all(sent.map(ofKind))
  const messages = sent.filter((_, index) => matches[index])
  sent.splice(0, sent.length, ...sent.filter((_, index) => !matches[index]))
  for (const body of messages) {
    await worker.queue(
      { messages: [{ body, ack: vi.fn(), retry: vi.fn() }] } as unknown as MessageBatch<never>,
      testEnv as never,
    )
  }
  return messages.length
}

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}

function upstream(matches: string[][]) {
  return async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(input, init)
    const url = new URL(request.url)
    if (url.hostname === 'movie.douban.com') {
      const items =
        url.pathname.endsWith('/wish') && url.searchParams.get('start') === '0'
          ? [
              '<div class="item comment-item"><a title="Wrong Film" href="https://movie.douban.com/subject/9401/" class="nbg"></a><span class="date">2026-11-01</span></div>',
            ]
          : []
      return new Response(`<div class="grid-view">${items.join('')}</div></div><div class="aside">`)
    }
    if (url.hostname === 'airmeta.app.test') {
      if (url.pathname === '/api/mirrors/providers') {
        return json({ items: [{ id: 'tmdb', name: 'TMDB', basePath: '/api/mirrors/tmdb' }] })
      }
      if (url.pathname.includes('/genre/')) return json({ genres: [] })
      if (url.pathname === '/api/lookup/batch-reads') {
        const { requests } = JSON.parse(String(init?.body)) as { requests: Array<{ path: string }> }
        const subjects = requests.map(
          ({ path }) => /^\/api\/lookup\/id-mappings\/douban\/film\/(\d+)$/.exec(path)?.[1] ?? path,
        )
        matches.push(subjects)
        return json(
          {
            responses: subjects.map((subject) => ({
              status: 200,
              body: { tmdb: { kind: 'movie', id: subject === '9401' ? 9501 : Number(subject) } },
            })),
          },
          201,
        )
      }
      const film = /^\/api\/mirrors\/tmdb\/movie\/(\d+)$/.exec(url.pathname)
      if (film) {
        const id = Number(film[1])
        if (id === 9501) return json({ id, title: 'Wrong Film', release_date: '2020-01-01' })
        if (id === 9502) return json({ id, title: 'Right Film', release_date: '2021-01-01' })
        return new Response(null, { status: 404 })
      }
    }
    return new Response(null, { status: 404 })
  }
}

async function libraryStates(session: Session) {
  const response = await api('/api/library/states', session)
  const body = (await response.json()) as {
    items: Array<{ mediaKey: string; savedAt: string | null; watchedAt: string | null }>
  }
  return new Map(body.items.map((item) => [item.mediaKey, item]))
}

async function availability(session: Session, mediaKeys: string) {
  const response = await api(`/api/availability?mediaKeys=${encodeURIComponent(mediaKeys)}`, session)
  expect(response.status).toBe(200)
  const body = (await response.json()) as {
    items: Array<{ mediaKey: string; filmMatches?: Array<{ source: string; sourceId: string }> }>
  }
  return body.items
}

async function liveSubscriptionItemTmdbIds(session: Session): Promise<string[]> {
  const rows = await env.DB.prepare(
    `SELECT e.external_id AS external_id
     FROM subscription_items si
     JOIN subscriptions s ON s.id = si.subscription_id
     JOIN jf_media_item_external_ids e ON e.item_id = si.item_id
     WHERE s.user_id = ? AND si.deleted_at IS NULL AND s.deleted_at IS NULL
       AND e.deleted_at IS NULL AND e.provider = 'tmdb-movie'`,
  )
    .bind(session.userId)
    .all<{ external_id: string }>()
  return rows.results.map((row) => row.external_id).sort()
}

async function syncDouban(member: Session, key: string) {
  const created = await api('/api/connectors', member, {
    method: 'POST',
    body: JSON.stringify({ kind: 'douban', profileId: 'douban-test' }),
  })
  expect(created.status).toBe(201)
  const { id: connectorId } = (await created.json()) as { id: string }
  const queued = await api('/api/connector-sync-jobs', member, {
    method: 'POST',
    headers: { 'Idempotency-Key': key },
    body: JSON.stringify({ connectorId }),
  })
  expect(queued.status).toBe(201)
  expect(await drain('subscription_check')).toBe(1)
  return connectorId
}

async function syncAgain(member: Session, connectorId: string, key: string) {
  const queued = await api('/api/connector-sync-jobs', member, {
    method: 'POST',
    headers: { 'Idempotency-Key': key },
    body: JSON.stringify({ connectorId }),
  })
  expect(queued.status).toBe(201)
  expect(await drain('subscription_check')).toBe(1)
}

describe('film matches', () => {
  let admin: Session
  let member: Session

  beforeEach(async () => {
    sent.length = 0
    await addTmdbSource()
    await env.DB.prepare(`UPDATE metadata_sources SET connection = 'proxy' WHERE provider = 'tmdb'`).run()
    admin = await signIn('Admin', 'admin')
    member = await signIn('Member', 'user')
  })

  afterEach(() => vi.unstubAllGlobals())

  it('corrects a Douban entry, moves its mark and keeps the choice on the next sync [spec: imports/correct-match]', async () => {
    const matches: string[][] = []
    vi.stubGlobal('fetch', upstream(matches))
    const connectorId = await syncDouban(member, 'douban-sync-1')
    expect(matches).toEqual([['9401']])
    const before = await libraryStates(member)
    expect(before.get('tmdb:movie:9501')).toMatchObject({
      savedAt: '2026-11-01T00:00:00.000Z',
      watchedAt: null,
    })

    const corrected = await api('/api/film-matches/douban/9401', member, {
      method: 'PUT',
      body: JSON.stringify({ mediaKey: 'tmdb:movie:9502' }),
    })
    expect(corrected.status).toBe(200)
    expect(await corrected.json()).toEqual({ source: 'douban', sourceId: '9401', mediaKey: 'tmdb:movie:9502' })
    const after = await libraryStates(member)
    expect(after.get('tmdb:movie:9502')).toMatchObject({
      savedAt: '2026-11-01T00:00:00.000Z',
      watchedAt: null,
    })
    expect(after.has('tmdb:movie:9501')).toBe(false)
    expect(await liveSubscriptionItemTmdbIds(member)).toEqual(['9502'])

    await syncAgain(member, connectorId, 'douban-sync-2')
    expect(matches).toEqual([['9401']])
    const later = await libraryStates(member)
    expect(later.get('tmdb:movie:9502')).toMatchObject({
      savedAt: '2026-11-01T00:00:00.000Z',
      watchedAt: null,
    })
    expect(later.has('tmdb:movie:9501')).toBe(false)

    const right = await availability(member, 'tmdb:movie:9502')
    expect(right[0]?.filmMatches).toEqual([{ source: 'douban', sourceId: '9401' }])
    const wrong = await availability(member, 'tmdb:movie:9501')
    expect(wrong[0]).not.toHaveProperty('filmMatches')

    const cleared = await api('/api/film-matches/douban/9401', member, {
      method: 'PUT',
      body: JSON.stringify({ mediaKey: null }),
    })
    expect(cleared.status).toBe(200)
    expect(await cleared.json()).toEqual({ source: 'douban', sourceId: '9401', mediaKey: null })
    expect(await liveSubscriptionItemTmdbIds(member)).toEqual([])
  })

  it('lets only an administrator or a member who imported the title correct it [spec: imports/correct-match-who]', async () => {
    const matches: string[][] = []
    vi.stubGlobal('fetch', upstream(matches))
    await syncDouban(member, 'douban-sync-1')
    const other = await signIn('Other', 'user')

    const refused = await api('/api/film-matches/douban/9401', other, {
      method: 'PUT',
      body: JSON.stringify({ mediaKey: 'tmdb:movie:9502' }),
    })
    expect(refused.status).toBe(403)
    expect(await refused.json()).toMatchObject({ type: expect.stringMatching(/\/problems\/forbidden$/) })
    expect((await libraryStates(member)).has('tmdb:movie:9501')).toBe(true)
    expect((await libraryStates(other)).size).toBe(0)
    expect((await availability(other, 'tmdb:movie:9501'))[0]).not.toHaveProperty('filmMatches')
    expect((await availability(admin, 'tmdb:movie:9501'))[0]?.filmMatches).toEqual([
      { source: 'douban', sourceId: '9401' },
    ])

    const accepted = await api('/api/film-matches/douban/9401', admin, {
      method: 'PUT',
      body: JSON.stringify({ mediaKey: 'tmdb:movie:9502' }),
    })
    expect(accepted.status).toBe(200)
    expect((await availability(admin, 'tmdb:movie:9502'))[0]?.filmMatches).toEqual([
      { source: 'douban', sourceId: '9401' },
    ])
    expect((await libraryStates(member)).has('tmdb:movie:9502')).toBe(true)

    const unknown = await api('/api/film-matches/douban/999999', admin, {
      method: 'PUT',
      body: JSON.stringify({ mediaKey: 'tmdb:movie:9502' }),
    })
    expect(unknown.status).toBe(404)

    const missing = await api('/api/film-matches/douban/9401', admin, {
      method: 'PUT',
      body: JSON.stringify({ mediaKey: 'tmdb:movie:999999' }),
    })
    expect(missing.status).toBe(422)
    expect((await libraryStates(member)).get('tmdb:movie:9502')).toMatchObject({
      savedAt: '2026-11-01T00:00:00.000Z',
    })
    expect((await availability(admin, 'tmdb:movie:9502'))[0]?.filmMatches).toEqual([
      { source: 'douban', sourceId: '9401' },
    ])

    const invalid = await api('/api/film-matches/douban/9401', admin, {
      method: 'PUT',
      body: JSON.stringify({ mediaKey: 'airmeta:book:x' }),
    })
    expect(invalid.status).toBe(422)
  })
})
