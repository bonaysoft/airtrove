import { env } from 'cloudflare:test'
import { app } from '@server/app'
import { createDeps } from '@server/composition'
import { describe, expect, it } from 'vitest'
import { sessionCookie, sessionInsert } from './sessions'

const ORIGIN = 'https://app.test'
const SESSION_REVOKED = { code: 4401, reason: 'Session revoked' }

function request(path: string, init: RequestInit & { cookie?: string } = {}) {
  const headers = new Headers(init.headers)
  if (init.body && !headers.has('content-type')) headers.set('content-type', 'application/json')
  if (init.cookie) headers.set('cookie', init.cookie)
  if (init.method && init.method !== 'GET' && !headers.has('origin')) headers.set('origin', ORIGIN)
  return app.fetch(new Request(`${ORIGIN}${path}`, { ...init, headers, redirect: 'manual' }), { ...env })
}

async function createUser(label: string, role: 'admin' | 'user' = 'user') {
  const userId = crypto.randomUUID()
  const token = crypto.randomUUID()
  const now = Date.now()
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO users (id, name, email, role, disabled, created_at, updated_at)
       VALUES (?, ?, ?, ?, 0, ?, ?)`,
    ).bind(userId, `User ${label}`, `${crypto.randomUUID()}@app.test`, role, now, now),
    sessionInsert(env.DB, userId, token),
  ])
  const sessionId = await env.DB.prepare('SELECT id FROM sessions WHERE token = ?').bind(token).first<string>('id')
  if (!sessionId) throw new Error('The session was not created.')
  return { userId, sessionId, cookie: await sessionCookie(token) }
}

async function addSession(userId: string) {
  const token = crypto.randomUUID()
  await sessionInsert(env.DB, userId, token).run()
  const sessionId = await env.DB.prepare('SELECT id FROM sessions WHERE token = ?').bind(token).first<string>('id')
  if (!sessionId) throw new Error('The session was not created.')
  return { sessionId, cookie: await sessionCookie(token) }
}

async function openLive(cookie: string) {
  const response = await request('/api/live', { cookie, headers: { Upgrade: 'websocket' } })
  expect(response.status).toBe(101)
  const socket = response.webSocket as WebSocket
  socket.accept()
  const frames: string[] = []
  const closed = new Promise<{ code: number; reason: string }>((resolve) => {
    socket.addEventListener('close', (event) => resolve({ code: event.code, reason: event.reason }), { once: true })
  })
  socket.addEventListener('message', (event) => frames.push(String(event.data)))
  return { socket, frames, closed }
}

async function closedWithin<T>(promise: Promise<T>, timeoutMs = 2_000): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Timed out waiting for the live socket to close')), timeoutMs)
    promise.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (error) => {
        clearTimeout(timer)
        reject(error)
      },
    )
  })
}

async function expectPong(connection: Awaited<ReturnType<typeof openLive>>) {
  connection.socket.send('ping')
  await expect.poll(() => connection.frames.includes('pong')).toBe(true)
}

describe('live connections tied to sessions', () => {
  it('closes the revoked session’s socket with an auth signal when another device revokes it, leaving the current session and another member open [spec: downloads/tasks/progress/live-closed-when-revoked]', async () => {
    const alice = await createUser('alice')
    const current = await addSession(alice.userId)
    const bob = await createUser('bob')
    const revoked = await openLive(alice.cookie)
    const kept = await openLive(current.cookie)
    const otherMember = await openLive(bob.cookie)

    const response = await request('/auth/revoke-other-sessions', {
      method: 'POST',
      cookie: current.cookie,
      body: JSON.stringify({}),
    })

    expect(response.status).toBe(200)
    expect(await closedWithin(revoked.closed)).toEqual(SESSION_REVOKED)
    const revokedSession = await request('/auth/session', { cookie: alice.cookie })
    expect(revokedSession.status).toBe(200)
    expect(await revokedSession.json()).toMatchObject({ user: null })
    await expectPong(kept)
    await expectPong(otherMember)
    kept.socket.close(1000, 'done')
    otherMember.socket.close(1000, 'done')
  })

  it('closes every live socket of a member an administrator removes while another member stays connected [spec: downloads/tasks/progress/live-closed-when-revoked]', async () => {
    const admin = await createUser('admin', 'admin')
    const removed = await createUser('removed')
    const removedSecond = await addSession(removed.userId)
    const other = await createUser('other')
    const first = await openLive(removed.cookie)
    const second = await openLive(removedSecond.cookie)
    const kept = await openLive(other.cookie)

    const response = await request(`/api/members/${removed.userId}`, { method: 'DELETE', cookie: admin.cookie })

    expect(response.status).toBe(204)
    expect(await closedWithin(first.closed)).toEqual(SESSION_REVOKED)
    expect(await closedWithin(second.closed)).toEqual(SESSION_REVOKED)
    await expectPong(kept)
    kept.socket.close(1000, 'done')
  })

  it('closes a stale socket whose session expired before revocation and still succeeds when the socket is already gone [spec: downloads/tasks/progress/live-closed-when-revoked]', async () => {
    const member = await createUser('stale')
    const current = await addSession(member.userId)
    const gone = await addSession(member.userId)
    const stale = await openLive(member.cookie)
    const alreadyGone = await openLive(gone.cookie)
    alreadyGone.socket.close(1000, 'closed')
    await closedWithin(alreadyGone.closed)
    const past = Date.now() - 60_000
    await env.DB.batch([
      env.DB.prepare('UPDATE sessions SET expires_at = ? WHERE id = ?').bind(past, member.sessionId),
      env.DB.prepare('UPDATE sessions SET expires_at = ? WHERE id = ?').bind(past, gone.sessionId),
    ])

    const response = await request('/auth/revoke-sessions', {
      method: 'POST',
      cookie: current.cookie,
      body: JSON.stringify({}),
    })

    expect(response.status).toBe(200)
    expect(await closedWithin(stale.closed)).toEqual(SESSION_REVOKED)
  })

  it('targets closes only at the named session and keeps member and administrator event delivery intact [spec: downloads/tasks/progress/live-closed-when-revoked]', async () => {
    const admin = await createUser('admin', 'admin')
    const alice = await createUser('alice')
    const bob = await createUser('bob')
    const aliceConnection = await openLive(alice.cookie)
    const bobConnection = await openLive(bob.cookie)
    const adminConnection = await openLive(admin.cookie)

    const response = await request('/auth/revoke-sessions', {
      method: 'POST',
      cookie: bob.cookie,
      body: JSON.stringify({}),
    })

    expect(response.status).toBe(200)
    expect(await closedWithin(bobConnection.closed)).toEqual(SESSION_REVOKED)
    await expectPong(aliceConnection)
    await expectPong(adminConnection)

    const deps = createDeps({ ...env })
    await deps.liveEvents?.publish({ type: 'request.changed' }, 'members')
    await expect.poll(() => aliceConnection.frames.includes(JSON.stringify({ type: 'request.changed' }))).toBe(true)
    await expect.poll(() => adminConnection.frames.includes(JSON.stringify({ type: 'request.changed' }))).toBe(true)

    await deps.liveEvents?.publish({ type: 'storage-scan.changed', id: 'scan-1' }, 'admins')
    const scan = JSON.stringify({ type: 'storage-scan.changed', id: 'scan-1' })
    await expect.poll(() => adminConnection.frames.includes(scan)).toBe(true)
    expect(aliceConnection.frames).not.toContain(scan)

    await deps.liveEvents?.publish({ type: 'inbox.changed' }, { members: [alice.userId] })
    const inbox = JSON.stringify({ type: 'inbox.changed' })
    await expect.poll(() => aliceConnection.frames.includes(inbox)).toBe(true)
    expect(adminConnection.frames).not.toContain(inbox)

    aliceConnection.socket.close(1000, 'done')
    adminConnection.socket.close(1000, 'done')
  })
})
