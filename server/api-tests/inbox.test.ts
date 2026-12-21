import { env } from 'cloudflare:test'
import { app } from '@server/app'
import { createDeps } from '@server/composition'
import { generateUuidV7 } from '@server/kernel/domain/uuidv7'
import { notify, purgeInbox } from '@server/modules/notifications'
import type { InboxPage } from '@shared/types/notifications'
import { describe, expect, it } from 'vitest'
import { insertRequest, requestedItemId } from './request-rows'
import { sessionCookie, sessionInsert } from './sessions'

const testEnv = { ...env, connectorCredentialsSecret: '0123456789abcdef0123456789abcdef' }

type Session = { userId: string; cookie: string }

function api(path: string, session: Session, init: RequestInit & { contentType?: string } = {}) {
  const headers = new Headers(init.headers)
  headers.set('cookie', session.cookie)
  if (init.body) headers.set('content-type', init.contentType ?? 'application/json')
  return app.fetch(new Request(`https://app.test${path}`, { ...init, headers }), testEnv)
}

async function signIn(name: string, role: 'user' | 'admin', userId = crypto.randomUUID()): Promise<Session> {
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

async function inbox(session: Session, language = 'en'): Promise<InboxPage> {
  const response = await api(`/api/account/inbox/messages?language=${language}`, session)
  expect(response.status).toBe(200)
  return (await response.json()) as InboxPage
}

describe('The inbox', () => {
  it('gets every notification of whom it concerns, with no channel bound', async () => {
    const first = await signIn('First admin', 'admin')
    const second = await signIn('Second admin', 'admin')
    const alice = await signIn('Alice', 'user')

    const requestId = crypto.randomUUID()
    const itemId = await requestedItemId('tmdb:movie:45745', 'Sintel')
    await insertRequest({ id: requestId, userId: alice.userId, itemId, status: 'pending', at: 1 }).run()
    const rejected = await api(`/api/requests/${requestId}/rejection`, first, {
      method: 'PUT',
      body: JSON.stringify({ reason: 'Too blurry' }),
    })
    expect(rejected.status).toBe(200)
    await notify(createDeps(testEnv), { event: 'health', payload: { subject: { kind: 'node', name: 'Living room' } } })

    const hers = await inbox(alice)
    expect(hers.unreadCount).toBe(1)
    expect(hers.items).toEqual([
      expect.objectContaining({
        event: 'request-rejected',
        title: 'Request declined',
        text: 'Your request for Sintel was declined: Too blurry',
        link: '/requests',
        read: false,
      }),
    ])
    expect((await inbox(alice, 'zh')).items[0]).toMatchObject({ title: '请求被拒绝' })
    for (const admin of [first, second]) {
      const theirs = await inbox(admin)
      expect(theirs.items.map((message) => [message.event, message.link])).toEqual([['health', '/admin/downloaders']])
      expect(theirs.items[0]?.title).toBe('Node offline')
    }
  })

  it('tells a member their request was approved [spec: notifications/request-approved]', async () => {
    const admin = await signIn('Admin', 'admin')
    const alice = await signIn('Alice', 'user')
    const requestId = crypto.randomUUID()
    const itemId = await requestedItemId('tmdb:movie:45746', 'Big Buck Bunny')
    await insertRequest({ id: requestId, userId: alice.userId, itemId, status: 'pending', at: 1 }).run()

    expect((await api(`/api/requests/${requestId}/approval`, admin, { method: 'PUT' })).status).toBe(200)

    expect((await inbox(alice)).items).toEqual([
      expect.objectContaining({
        event: 'request-approved',
        title: 'Request approved',
        text: 'Your request for Big Buck Bunny was approved; Airtrove is getting it now.',
        link: '/requests',
      }),
    ])
    expect((await inbox(admin)).items).toEqual([])
  })

  it('tells only the open pages of whom a message was put in front of', async () => {
    const admin = await signIn('Admin', 'admin')
    const alice = await signIn('Alice', 'user')
    const bob = await signIn('Bob', 'user')
    const listen = async (session: Session) => {
      const opened = await api('/api/live', session, { headers: { Upgrade: 'websocket' } })
      expect(opened.status).toBe(101)
      const socket = opened.webSocket as WebSocket
      socket.accept()
      const frames: string[] = []
      socket.addEventListener('message', (event) => frames.push(String(event.data)))
      return { socket, frames }
    }
    const hers = await listen(alice)
    const his = await listen(bob)

    const requestId = crypto.randomUUID()
    const itemId = await requestedItemId('tmdb:movie:45747', 'Tears of Steel')
    await insertRequest({ id: requestId, userId: alice.userId, itemId, status: 'pending', at: 1 }).run()
    expect((await api(`/api/requests/${requestId}/approval`, admin, { method: 'PUT' })).status).toBe(200)

    await expect.poll(() => hers.frames.includes(JSON.stringify({ type: 'inbox.changed' }))).toBe(true)
    await expect.poll(() => his.frames.includes(JSON.stringify({ type: 'request.changed' }))).toBe(true)
    expect(his.frames).not.toContain(JSON.stringify({ type: 'inbox.changed' }))
    hers.socket.close(1000, 'done')
    his.socket.close(1000, 'done')
  })

  it('keeps an unrevoked live connection receiving pong and events, and refuses an anonymous one', async () => {
    const admin = await signIn('Admin', 'admin')
    const alice = await signIn('Alice', 'user')
    const anonymous = await app.fetch(
      new Request('https://app.test/api/live', { headers: { Upgrade: 'websocket' } }),
      testEnv,
    )
    expect(anonymous.status).toBe(401)
    const opened = await api('/api/live', alice, { headers: { Upgrade: 'websocket' } })
    expect(opened.status).toBe(101)
    const socket = opened.webSocket as WebSocket
    socket.accept()
    const frames: string[] = []
    socket.addEventListener('message', (event) => frames.push(String(event.data)))
    socket.send('ping')
    await expect.poll(() => frames.includes('pong')).toBe(true)

    const requestId = crypto.randomUUID()
    const itemId = await requestedItemId('tmdb:movie:45748', 'Sintel')
    await insertRequest({ id: requestId, userId: alice.userId, itemId, status: 'pending', at: 1 }).run()
    expect((await api(`/api/requests/${requestId}/approval`, admin, { method: 'PUT' })).status).toBe(200)
    await expect.poll(() => frames.includes(JSON.stringify({ type: 'inbox.changed' }))).toBe(true)
    socket.close(1000, 'done')
  })

  it('lets a member read and mark only their own messages', async () => {
    const alice = await signIn('Alice', 'user')
    const bob = await signIn('Bob', 'user')
    const deps = createDeps(testEnv)
    for (const title of ['Dune', 'Alien']) {
      await notify(deps, { event: 'request-completed', requesterId: alice.userId, payload: { title } })
    }
    const page = await inbox(alice)
    expect(page.items.map((message) => message.text)).toEqual([
      'Alien is in the library and ready to watch.',
      'Dune is in the library and ready to watch.',
    ])
    const [newest] = page.items
    expect((await inbox(bob)).items).toEqual([])

    const read = (session: Session) =>
      api(`/api/account/inbox/messages/${newest?.id}`, session, {
        method: 'PATCH',
        body: JSON.stringify({ read: true }),
        contentType: 'application/merge-patch+json',
      })
    expect((await read(bob)).status).toBe(404)
    expect((await inbox(alice)).unreadCount).toBe(2)
    expect((await read(alice)).status).toBe(204)
    expect((await inbox(alice)).unreadCount).toBe(1)
    expect((await api('/api/account/inbox/read-marker', bob, { method: 'PUT' })).status).toBe(204)
    expect((await inbox(alice)).unreadCount).toBe(1)
    expect((await api('/api/account/inbox/read-marker', alice, { method: 'PUT' })).status).toBe(204)
    expect((await inbox(alice)).items.every((message) => message.read)).toBe(true)
  })

  it('pages the inbox, newest first', async () => {
    const alice = await signIn('Alice', 'user', '00000000-0000-7000-8000-000000000001')
    const deps = createDeps(testEnv)
    const start = Date.now() - 1000
    for (let index = 0; index < 25; index += 1) {
      await notify(
        deps,
        {
          event: 'request-completed',
          requesterId: alice.userId,
          payload: { title: `T${index}` },
          onceKey: index === 0 ? 'oldest' : undefined,
        },
        start + index,
      )
    }
    const first = await inbox(alice)
    expect(first.items).toHaveLength(20)
    expect(first.unreadCount).toBe(25)
    expect(first.pagination).toEqual({ page: 1, pageSize: 20, totalItems: 25, totalPages: 2 })
    const next = await api('/api/account/inbox/messages?language=en&page=2&pageSize=20', alice)
    expect(next.headers.get('Link')).toContain('page=1&pageSize=20>; rel="prev"')
    expect(next.headers.get('Link')).not.toContain('rel="next"')
    const second = (await next.json()) as InboxPage
    expect(second.items.map((message) => message.text.split(' ')[0])).toEqual(['T4', 'T3', 'T2', 'T1', 'T0'])
    expect(second.pagination).toEqual({ page: 2, pageSize: 20, totalItems: 25, totalPages: 2 })
  })

  it('keeps 90 days and at most 500 messages', async () => {
    const alice = await signIn('Alice', 'user')
    const bob = await signIn('Bob', 'user')
    const now = Date.now()
    const day = 24 * 60 * 60 * 1000
    const rows: Array<[string, string, number]> = []
    for (let index = 0; index < 3; index += 1) rows.push([alice.userId, 'old', now - 91 * day + index])
    for (let index = 0; index < 505; index += 1) rows.push([alice.userId, `new${index}`, now - 10 * day + index])
    for (let index = 0; index < 4; index += 1) rows.push([bob.userId, `bob${index}`, now - 10 * day + index])
    const insert = env.DB.prepare(
      `INSERT INTO inbox_messages (id, user_id, event, payload, link, group_key, read_at, created_at, updated_at)
       VALUES (?, ?, 'request-completed', ?, '/requests', NULL, NULL, ?, ?)`,
    )
    await env.DB.batch(
      rows.map(([userId, title, at]) =>
        insert.bind(
          title === 'new0' ? 'ffffffff-ffff-8000-8000-000000000001' : generateUuidV7(at),
          userId,
          JSON.stringify({ title }),
          at,
          at,
        ),
      ),
    )

    await purgeInbox(createDeps(testEnv), now)

    const kept = await env.DB.prepare(
      `SELECT json_extract(payload, '$.title') AS title FROM inbox_messages WHERE user_id = ? ORDER BY created_at DESC, id DESC`,
    )
      .bind(alice.userId)
      .all<{ title: string }>()
    expect(kept.results).toHaveLength(500)
    expect(kept.results[0]?.title).toBe('new504')
    expect(kept.results.at(-1)?.title).toBe('new5')
    const bobs = await env.DB.prepare(`SELECT count(*) AS n FROM inbox_messages WHERE user_id = ?`)
      .bind(bob.userId)
      .first<{ n: number }>()
    expect(bobs?.n).toBe(4)
  })
})
