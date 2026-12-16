import { env } from 'cloudflare:test'
import { app } from '@server/app'
import type { Env } from '@server/env'
import worker from '@server/worker'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { type FakeMusicIndex, fakeMusicIndex } from './music-index-fake'
import { onePage } from './pagination'
import { sessionCookie, sessionInsert } from './sessions'

type Session = { userId: string; cookie: string }

const sent: Array<Record<string, unknown>> = []
const testEnv = {
  ...env,
  MUSIC_INDEX_URL: 'https://index.test',
  MUSIC_INDEX_KEY: 'test-key',
  JOBS: {
    send: async (message: Record<string, unknown>) => {
      sent.push(message)
    },
  },
} as unknown as Env

function api(path: string, session: Session, init: RequestInit = {}) {
  const headers = new Headers(init.headers)
  headers.set('cookie', session.cookie)
  if (init.body && !headers.has('content-type')) headers.set('content-type', 'application/json')
  return app.fetch(new Request(`https://app.test${path}`, { ...init, headers }), testEnv)
}

async function signIn(name: string): Promise<Session> {
  const userId = crypto.randomUUID()
  const token = crypto.randomUUID()
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO users (id, name, role, disabled, created_at, updated_at) VALUES (?, ?, 'user', 0, ?, ?)`,
    ).bind(userId, name, Date.now(), Date.now()),
    sessionInsert(env.DB, userId, token),
  ])
  return { userId, cookie: await sessionCookie(token) }
}

async function drainSyncs() {
  const messages = sent.filter((message) => message.type === 'job')
  sent.length = 0
  for (const body of messages) {
    await worker.queue(
      { messages: [{ body, ack: vi.fn(), retry: vi.fn() }] } as unknown as MessageBatch<never>,
      testEnv as never,
    )
  }
  return messages.length
}

const find = (session: Session, q: string, platform = 'netease') =>
  api(`/api/music-profiles?${new URLSearchParams({ platform, q })}`, session)

describe('music profile links', () => {
  let member: Session
  let netease: FakeMusicIndex

  beforeEach(async () => {
    sent.length = 0
    netease = fakeMusicIndex()
    vi.stubGlobal('fetch', netease.fetch)
    member = await signIn('Member')
  })

  afterEach(() => vi.unstubAllGlobals())

  it('links a NetEase profile by link, id or nickname with no sign-in, and syncs its public playlists [spec: music/index/import]', async () => {
    const providers = (await (await api('/api/connectors/providers', member)).json()) as {
      items: Array<{ kind: string; authModes: string[] }>
    }
    expect(providers.items.find((item) => item.kind === 'netease')).toMatchObject({ authModes: ['profile'] })

    const me = {
      platform: 'netease',
      profileId: '32953014',
      displayName: 'Listener',
      avatarUrl: 'https://p1.music.126.net/listener.jpg',
    }
    for (const q of [
      'https://music.163.com/#/user/home?id=32953014',
      'https://y.music.163.com/m/user?id=32953014',
      '32953014',
    ]) {
      const response = await find(member, q)
      expect(response.status, q).toBe(200)
      expect(await response.json()).toEqual({ items: [me], pagination: onePage(1) })
    }
    const searched = (await (await find(member, 'Listener')).json()) as { items: Array<{ profileId: string }> }
    expect(searched.items.map((item) => item.profileId)).toEqual(['32953014', '2'])
    expect(netease.cookies.every((cookie) => !cookie)).toBe(true)

    expect((await find(member, 'x', 'qq')).status).toBe(422)
    expect((await api('/api/music-profiles?platform=netease', member)).status).toBe(422)

    const missing = await api('/api/connectors', member, {
      method: 'POST',
      body: JSON.stringify({ kind: 'netease', profileId: '404' }),
    })
    expect(missing.status).toBe(422)
    expect(((await missing.json()) as { type: string }).type).toMatch(/\/problems\/music-profile-not-found$/)

    const linked = await api('/api/connectors', member, {
      method: 'POST',
      body: JSON.stringify({ kind: 'netease', profileId: '32953014' }),
    })
    expect(linked.status).toBe(201)
    const connector = (await linked.json()) as { id: string }
    expect(linked.headers.get('location')).toBe(`https://app.test/api/connectors/${connector.id}`)
    const read = await api(`/api/connectors/${connector.id}`, member)
    expect(read.status).toBe(200)
    expect(await read.json()).toEqual(connector)
    expect(connector).toMatchObject({
      kind: 'netease',
      externalAccountId: '32953014',
      displayName: 'Listener',
      avatarUrl: 'https://p1.music.126.net/listener.jpg',
      authModes: ['profile'],
      status: 'connected',
    })
    const row = await env.DB.prepare('SELECT credentials_encrypted FROM connectors WHERE id = ?')
      .bind(connector.id)
      .first<{ credentials_encrypted: string | null }>()
    expect(row?.credentials_encrypted).toBeNull()

    expect(await drainSyncs()).toBe(1)
    const playlists = (await (await api(`/api/connectors/${connector.id}/playlists`, member)).json()) as {
      items: Array<{ id: string; title: string; libraryAddedAt: string | null }>
    }
    expect(playlists.items.map((item) => item.title).sort()).toEqual(['Evening', 'Morning'])
    const morning = playlists.items.find((item) => item.title === 'Morning')
    if (!morning) throw new Error('Morning was not synced.')

    const selected = await api(`/api/connectors/${connector.id}/playlist-selection`, member, {
      method: 'PUT',
      body: JSON.stringify({ selectedPlaylistIds: [morning.id] }),
    })
    expect(selected.status).toBe(200)
    expect(await drainSyncs()).toBe(1)
    const after = (await (await api('/api/connectors', member)).json()) as {
      items: Array<{ id: string; status: string; lastError: string | null; lastResult: unknown }>
    }
    expect(after.items.find((item) => item.id === connector.id)).toMatchObject({
      status: 'connected',
      lastError: null,
      lastResult: { capability: 'music.playlists.read', playlists: 2, selectedPlaylists: 1, tracks: 1 },
    })

    netease.deleteProfile()
    await api('/api/connector-sync-jobs', member, {
      method: 'POST',
      headers: { 'Idempotency-Key': crypto.randomUUID() },
      body: JSON.stringify({ connectorId: connector.id }),
    })
    expect(await drainSyncs()).toBe(1)
    const gone = (await (await api('/api/connectors', member)).json()) as {
      items: Array<{ id: string; status: string; lastError: string | null }>
    }
    expect(gone.items.find((item) => item.id === connector.id)).toMatchObject({
      status: 'error',
      lastError: 'This profile no longer exists. Link your profile again.',
    })
  })

  it('no longer lets a member sign in to a music service', async () => {
    const started = await api('/api/connector-login-attempts', member, {
      method: 'POST',
      body: JSON.stringify({ kind: 'netease', method: 'qr', input: {} }),
    })
    expect(started.status).toBe(404)
    expect((await api(`/api/connector-login-attempts/${crypto.randomUUID()}`, member)).status).toBe(404)
  })
})
