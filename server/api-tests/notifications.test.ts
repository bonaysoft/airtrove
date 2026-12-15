import { env } from 'cloudflare:test'
import { app } from '@server/app'
import { createDeps } from '@server/composition'
import { deliverNotification } from '@server/modules/notifications'
import {
  MEMBER_NOTIFICATION_EVENTS,
  type MemberNotificationSettings,
  type NotificationChannel,
  type NotificationRoutes,
} from '@shared/types/notifications'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { seedProLicense } from './pro-license'
import { insertRequest, requestedItemId } from './request-rows'
import { sessionCookie, sessionInsert } from './sessions'

beforeEach(seedProLicense)

afterEach(() => vi.unstubAllGlobals())

const testEnv = { ...env, connectorCredentialsSecret: '0123456789abcdef0123456789abcdef' }

type Session = { userId: string; cookie: string }

function api(path: string, session: Session, init: RequestInit & { contentType?: string } = {}) {
  const headers = new Headers(init.headers)
  headers.set('cookie', session.cookie)
  if (init.body) headers.set('content-type', init.contentType ?? 'application/json')
  return app.fetch(new Request(`https://app.test${path}`, { ...init, headers }), testEnv)
}

function locationPath(response: Response) {
  return new URL(response.headers.get('Location') as string).pathname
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

function captureFetch(answer: (url: string) => Response = () => Response.json({ ok: true })) {
  const calls: Array<{ url: string; body: unknown }> = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input)
      calls.push({ url, body: init?.body ? JSON.parse(String(init.body)) : null })
      return answer(url)
    }),
  )
  return calls
}

describe('Admin › Notifications', () => {
  it('sends a test through a configured Telegram channel', async () => {
    const admin = await signIn('Admin', 'admin')
    const created = await api('/api/notifications/channels', admin, {
      method: 'POST',
      body: JSON.stringify({
        kind: 'telegram',
        label: 'Airtrove 管理群',
        config: { botToken: '1:abc', chatId: '-1001' },
        language: 'zh',
      }),
    })
    expect(created.status).toBe(201)
    const channel = (await created.json()) as NotificationChannel
    expect(created.headers.get('location')).toBe(`https://app.test/api/notifications/channels/${channel.id}`)
    const read = await api(locationPath(created), admin)
    expect(read.status).toBe(200)
    expect(await read.json()).toEqual(channel)

    const calls = captureFetch()
    const tested = await api(`/api/notifications/channels/${channel.id}/tests`, admin, { method: 'POST' })
    expect(tested.status).toBe(201)
    const test = (await tested.json()) as { id: string }
    expect(test).toEqual({ id: expect.any(String), ok: true, error: null, sentAt: expect.any(String) })
    expect(locationPath(tested)).toBe(`/api/notifications/channels/${channel.id}/tests/${test.id}`)
    const readTest = await api(locationPath(tested), admin)
    expect(readTest.status).toBe(200)
    expect(await readTest.json()).toEqual(test)
    expect(calls).toEqual([
      {
        url: 'https://api.telegram.org/bot1:abc/sendMessage',
        body: { chat_id: '-1001', text: 'Airtrove 测试通知\n这条渠道可以正常收到 Airtrove 的通知。' },
      },
    ])
    const listed = (await (await api('/api/notifications/channels', admin)).json()) as { items: NotificationChannel[] }
    expect(listed.items.find((item) => item.id === channel.id)).toMatchObject({ lastError: null })
    expect(listed.items.find((item) => item.id === channel.id)?.lastSentAt).not.toBeNull()

    captureFetch(() => Response.json({ ok: false, description: 'Unauthorized' }, { status: 401 }))
    const refused = await api(`/api/notifications/channels/${channel.id}/tests`, admin, { method: 'POST' })
    expect(await refused.json()).toMatchObject({ ok: false, error: 'Telegram answered HTTP 401: Unauthorized' })
    expect(await (await api(locationPath(refused), admin)).json()).toMatchObject({ ok: false })

    const incomplete = await api('/api/notifications/channels', admin, {
      method: 'POST',
      body: JSON.stringify({ kind: 'telegram', label: 'x', config: { botToken: '1:abc' }, language: 'zh' }),
    })
    expect(incomplete.status).toBe(400)

    const renamed = await api(`/api/notifications/channels/${channel.id}`, admin, {
      method: 'PATCH',
      contentType: 'application/merge-patch+json',
      body: JSON.stringify({ label: '管理群' }),
    })
    expect(await renamed.json()).toMatchObject({
      label: '管理群',
      lastError: 'Telegram answered HTTP 401: Unauthorized',
    })
    expect((await api(`/api/notifications/channels/${channel.id}`, admin, { method: 'DELETE' })).status).toBe(204)
    expect((await api(`/api/notifications/channels/${channel.id}/tests`, admin, { method: 'POST' })).status).toBe(404)
  })

  it('keeps the matrix, and stops an unchecked event', async () => {
    const admin = await signIn('Admin', 'admin')
    const created = await api('/api/notifications/channels', admin, {
      method: 'POST',
      body: JSON.stringify({
        kind: 'discord',
        label: 'Discord',
        config: { url: 'https://discord.test/x' },
        language: 'en',
      }),
    })
    const channel = (await created.json()) as NotificationChannel
    const routes = (await (await api('/api/notifications/routes', admin)).json()) as NotificationRoutes
    const pending = routes.routes.find((route) => route.event === 'request-pending')
    expect(pending?.targets).toContain(channel.id)

    const unchecked = await api(`/api/notifications/routes/request-pending/${channel.id}`, admin, {
      method: 'PUT',
      body: JSON.stringify({ enabled: false }),
    })
    expect(unchecked.status).toBe(200)
    const saved = (await (await api('/api/notifications/routes', admin)).json()) as NotificationRoutes
    expect(saved.routes.find((route) => route.event === 'request-pending')?.targets).not.toContain(channel.id)

    const refused = await api('/api/notifications/routes/health/requester', admin, {
      method: 'PUT',
      body: JSON.stringify({ enabled: true }),
    })
    expect(refused.status).toBe(409)
    await api(`/api/notifications/channels/${channel.id}`, admin, { method: 'DELETE' })
  })

  it('stores credentials encrypted and returns them masked', async () => {
    const admin = await signIn('Admin', 'admin')
    const created = await api('/api/notifications/channels', admin, {
      method: 'POST',
      body: JSON.stringify({
        kind: 'webhook',
        label: 'Hook',
        config: { url: 'https://hooks.test/app' },
        language: 'en',
      }),
    })
    const hook = (await created.json()) as NotificationChannel
    expect(hook.config.secret).toMatch(/^••••[0-9a-f]{4}$/)
    const shown = await api(`/api/notifications/channels/${hook.id}/webhook-secret`, admin)
    expect(shown.headers.get('cache-control')).toContain('no-store')
    const { secret } = (await shown.json()) as { secret: string }
    expect(secret).toMatch(/^whsec_[0-9a-f]{48}$/)

    const bot = (await (
      await api('/api/notifications/channels', admin, {
        method: 'POST',
        body: JSON.stringify({
          kind: 'telegram',
          label: 'Bot',
          config: { botToken: '123456:SECRET-token-wxyz', chatId: '-1001' },
          language: 'en',
        }),
      })
    ).json()) as NotificationChannel
    expect(bot.config).toEqual({ botToken: '••••wxyz', chatId: '-1001' })
    const rows = await env.DB.prepare(
      'SELECT config, secrets_encrypted, secret_hints FROM notification_channels WHERE id IN (?, ?)',
    )
      .bind(hook.id, bot.id)
      .all<{ config: string; secrets_encrypted: string; secret_hints: string }>()
    const raw = JSON.stringify(rows.results)
    expect(raw).not.toContain('SECRET-token')
    expect(raw).not.toContain(secret)
    for (const row of rows.results) expect(row.secrets_encrypted).toMatch(/^v1\./)

    const kept = await api(`/api/notifications/channels/${bot.id}`, admin, {
      method: 'PATCH',
      contentType: 'application/merge-patch+json',
      body: JSON.stringify({ config: { botToken: '', chatId: '-1002' } }),
    })
    expect(((await kept.json()) as NotificationChannel).config).toEqual({ botToken: '••••wxyz', chatId: '-1002' })
    const calls = captureFetch()
    await api(`/api/notifications/channels/${bot.id}/tests`, admin, { method: 'POST' })
    expect(calls[0]?.url).toBe('https://api.telegram.org/bot123456:SECRET-token-wxyz/sendMessage')

    const listed = (await (await api('/api/notifications/channels', admin)).json()) as { items: NotificationChannel[] }
    expect(JSON.stringify(listed)).not.toContain('SECRET-token')
    expect((await api(`/api/notifications/channels/${bot.id}/webhook-secret`, admin)).status).toBe(404)
    const member = await signIn('Mallory', 'user')
    expect((await api(`/api/notifications/channels/${hook.id}/webhook-secret`, member)).status).toBe(403)
    expect((await api('/api/account/notification-channel/webhook-secret', member)).status).toBe(404)
    for (const id of [hook.id, bot.id]) await api(`/api/notifications/channels/${id}`, admin, { method: 'DELETE' })
  })

  it('is for administrators only, while members keep their own channel [spec: auth/admin-only]', async () => {
    const member = await signIn('Bob', 'user')
    expect((await api('/api/notifications/channels', member)).status).toBe(403)
    expect((await api('/api/notifications/routes', member)).status).toBe(403)
    const own = await api('/api/account/notification-channel', member)
    expect(await own.json()).toEqual({
      channel: null,
      events: [...MEMBER_NOTIFICATION_EVENTS],
    })
  })
})

describe('Settings › Notifications', () => {
  it("sends a declined request, with the reason, to the requester's channel [spec: notifications/requester-declined]", async () => {
    const admin = await signIn('Admin', 'admin')
    const alice = await signIn('Alice', 'user')
    const bound = await api('/api/account/notification-channel', alice, {
      method: 'PUT',
      body: JSON.stringify({
        kind: 'ntfy',
        config: { topic: 'alice-alerts' },
        language: 'zh',
        events: ['request-rejected', 'request-completed'],
      }),
    })
    const settings = (await bound.json()) as MemberNotificationSettings
    expect(settings).toMatchObject({ channel: { kind: 'ntfy' }, events: ['request-completed', 'request-rejected'] })

    const requestId = crypto.randomUUID()
    const itemId = await requestedItemId('tmdb:movie:45745', 'Sintel')
    await insertRequest({ id: requestId, userId: alice.userId, itemId, status: 'pending', at: 1 }).run()
    const rejected = await api(`/api/requests/${requestId}/rejection`, admin, {
      method: 'PUT',
      body: JSON.stringify({ reason: '画质不够好' }),
    })
    expect(rejected.status).toBe(200)

    const delivery = await env.DB.prepare(
      `SELECT id, event, status FROM notification_channel_deliveries WHERE channel_id = ?`,
    )
      .bind(settings.channel?.id)
      .first<{ id: string; event: string; status: string }>()
    expect(delivery).toMatchObject({ event: 'request-rejected', status: 'pending' })

    const calls = captureFetch()
    await deliverNotification(createDeps(testEnv), delivery?.id as string)
    expect(calls).toEqual([
      {
        url: 'https://ntfy.sh/',
        body: { topic: 'alice-alerts', title: '请求被拒绝', message: '《Sintel》的请求被拒绝了：画质不够好' },
      },
    ])
    const after = (await (await api('/api/account/notification-channel', alice)).json()) as MemberNotificationSettings
    expect(after.channel?.sentToday).toBe(1)

    captureFetch()
    const tested = await api('/api/account/notification-channel/tests', alice, { method: 'POST' })
    expect(tested.status).toBe(201)
    const test = (await tested.json()) as { id: string }
    expect(test).toMatchObject({ ok: true, error: null })
    expect(locationPath(tested)).toBe(`/api/account/notification-channel/tests/${test.id}`)
    const readTest = await api(locationPath(tested), alice)
    expect(readTest.status).toBe(200)
    expect(await readTest.json()).toEqual(test)
    expect((await api(locationPath(tested), admin)).status).toBe(404)
    const invalid = await api('/api/account/notification-channel', alice, {
      method: 'PUT',
      body: JSON.stringify({ kind: 'email', config: { email: 'nope' }, language: 'zh', events: [] }),
    })
    expect(invalid.status).toBe(400)
    expect((await api('/api/account/notification-channel', alice, { method: 'DELETE' })).status).toBe(204)
    expect(
      ((await (await api('/api/account/notification-channel', alice)).json()) as MemberNotificationSettings).channel,
    ).toBe(null)
  })
})
