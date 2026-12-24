import type {
  MemberNotificationSettings,
  NotificationChannel,
  NotificationEvent,
  NotificationRoutes,
} from '@shared/types/notifications'
import { fireEvent, screen, waitFor, within } from '@testing-library/react'
import { HttpResponse, http } from 'msw'
import { describe, expect, it } from 'vitest'
import { server } from '@/test/msw'
import { pageOf } from '@/test/pages'
import { renderApp } from '@/test/render-app'

const telegram: NotificationChannel = {
  id: 'ch-tg',
  kind: 'telegram',
  label: 'Airtrove admins',
  config: { botToken: '••••wxyz', chatId: '-1001' },
  language: 'en',
  sentToday: 4,
  lastSentAt: '2026-12-02T10:00:00.000Z',
  lastError: null,
  createdAt: '2026-12-01T00:00:00.000Z',
}

const webhook: NotificationChannel = {
  id: 'ch-hook',
  kind: 'webhook',
  label: 'Webhook',
  config: { url: 'https://hooks.example/app', secret: '••••9f3a' },
  language: 'en',
  sentToday: 0,
  lastSentAt: null,
  lastError: 'The webhook answered HTTP 500.',
  createdAt: '2026-12-01T00:00:00.000Z',
}

function useNotificationsApi() {
  const channels = [telegram, webhook]
  let routes: NotificationRoutes = {
    routes: [
      { event: 'request-pending', targets: ['ch-tg', 'ch-hook'] },
      { event: 'request-completed', targets: ['requester'] },
      { event: 'request-rejected', targets: ['requester'] },
      { event: 'new-episode', targets: ['requester'] },
      { event: 'fulfilment-failed', targets: ['ch-tg'] },
      { event: 'download-failed', targets: ['ch-tg'] },
      { event: 'health', targets: ['ch-tg', 'ch-hook'] },
      { event: 'storage-scan-finished', targets: ['ch-hook'] },
    ],
  }
  const calls: unknown[] = []
  server.use(
    http.get('/api/notification-channels', () => HttpResponse.json({ items: channels })),
    http.get('/api/notification-routes', () => HttpResponse.json(routes)),
    http.put('/api/notification-routes/:event/:target', async ({ params, request }) => {
      const { enabled } = (await request.json()) as { enabled: boolean }
      calls.push({ route: `${params.event}/${params.target}`, enabled })
      routes = {
        routes: routes.routes.map((route) =>
          route.event === (params.event as NotificationEvent)
            ? {
                ...route,
                targets: enabled
                  ? [...route.targets, String(params.target)]
                  : route.targets.filter((target) => target !== params.target),
              }
            : route,
        ),
      }
      return HttpResponse.json(routes)
    }),
    http.post('/api/notification-channels/:id/tests', ({ params }) => {
      calls.push({ test: params.id })
      return HttpResponse.json(
        { id: crypto.randomUUID(), ok: true, error: null, sentAt: new Date().toISOString() },
        { status: 201 },
      )
    }),
    http.get('/api/notification-channels/:id/webhook-secret', ({ params }) => {
      calls.push({ revealed: params.id })
      return HttpResponse.json({ secret: 'whsec_0123456789f3a' })
    }),
    http.patch('/api/notification-channels/:id', async ({ params, request }) => {
      const body = (await request.json()) as Record<string, unknown>
      calls.push({ updated: params.id, body })
      return HttpResponse.json({ ...telegram, ...body, config: telegram.config })
    }),
    http.post('/api/notification-channels', async ({ request }) => {
      const body = (await request.json()) as Record<string, unknown>
      calls.push({ created: body })
      return HttpResponse.json({ ...telegram, ...body, id: 'ch-new' }, { status: 201 })
    }),
  )
  return { calls }
}

describe('AdminNotificationsPage', () => {
  it('shows the channels and the event × channel matrix, and saves a toggled cell [spec: notifications/admin-page]', async () => {
    const { calls } = useNotificationsApi()
    renderApp('/admin/notifications')

    expect(await screen.findByRole('heading', { name: 'Notifications', level: 1 })).toBeInTheDocument()
    expect((await screen.findAllByText('Airtrove admins')).length).toBeGreaterThan(0)
    expect(screen.getByText('Telegram · -1001')).toBeInTheDocument()
    expect(screen.getByText('Working · 4 sent today')).toBeInTheDocument()
    expect(screen.getByText('Webhook · hooks.example/app · signed')).toBeInTheDocument()
    expect(screen.getByText('Failing: The webhook answered HTTP 500.')).toBeInTheDocument()

    const table = screen.getByRole('table')
    expect(
      within(table)
        .getAllByRole('columnheader')
        .map((cell) => cell.textContent),
    ).toEqual(['Event', 'Airtrove admins', 'Webhook', 'The requester'])
    const cell = await within(table).findByRole('checkbox', { name: 'New request → Airtrove admins' })
    expect(cell).toBeChecked()
    expect(within(table).queryByRole('checkbox', { name: /New request → The requester/ })).toBeNull()
    expect(within(table).getByRole('checkbox', { name: 'Request ready → The requester' })).toBeChecked()

    fireEvent.click(cell)
    await waitFor(() => expect(cell).not.toBeChecked())
    expect(calls).toContainEqual({ route: 'request-pending/ch-tg', enabled: false })

    fireEvent.click(screen.getAllByRole('button', { name: 'Send a test' })[0] as HTMLElement)
    expect(await screen.findByText('Test sent. Check the channel.')).toBeInTheDocument()
    expect(calls).toContainEqual({ test: 'ch-tg' })
  })

  it('adds a channel by kind, and shows a webhook secret on request with how to verify it', async () => {
    const { calls } = useNotificationsApi()
    renderApp('/admin/notifications')

    fireEvent.click((await screen.findAllByRole('button', { name: /Add channel/ }))[0] as HTMLElement)
    const dialog = await screen.findByRole('dialog')
    fireEvent.click(within(dialog).getByRole('button', { name: 'ntfy' }))
    const add = within(dialog).getByRole('button', { name: 'Add channel' })
    expect(add).toBeDisabled()
    fireEvent.change(within(dialog).getByLabelText('Topic'), { target: { value: 'alerts' } })
    fireEvent.click(add)
    await waitFor(() =>
      expect(calls).toContainEqual({
        created: { kind: 'ntfy', label: 'ntfy', config: { topic: 'alerts' }, language: 'en' },
      }),
    )

    fireEvent.click(screen.getAllByRole('button', { name: 'Edit' })[1] as HTMLElement)
    const edit = await screen.findByRole('dialog')
    expect(within(edit).getByText('••••9f3a')).toBeInTheDocument()
    expect(within(edit).getByText(/HMAC_SHA256\(secret, X-Webhook-Timestamp/)).toBeInTheDocument()
    fireEvent.click(within(edit).getByRole('button', { name: 'Show' }))
    expect(await within(edit).findByText('whsec_0123456789f3a')).toBeInTheDocument()
    expect(calls).toContainEqual({ revealed: 'ch-hook' })
    expect(within(edit).getByRole('button', { name: 'Copy' })).toBeInTheDocument()
  })

  it('edits a channel without retyping its saved credential', async () => {
    const { calls } = useNotificationsApi()
    renderApp('/admin/notifications')

    fireEvent.click((await screen.findAllByRole('button', { name: 'Edit' }))[0] as HTMLElement)
    const edit = await screen.findByRole('dialog')
    const token = within(edit).getByLabelText('Bot token') as HTMLInputElement
    expect(token.value).toBe('')
    expect(token.placeholder).toBe('••••wxyz')
    expect(within(edit).getByText(/Leave empty to keep it/)).toBeInTheDocument()
    fireEvent.change(within(edit).getByLabelText('Chat ID'), { target: { value: '-1002' } })
    const save = within(edit).getByRole('button', { name: 'Save' })
    expect(save).toBeEnabled()
    fireEvent.click(save)
    await waitFor(() =>
      expect(calls).toContainEqual({
        updated: 'ch-tg',
        body: { label: 'Airtrove admins', config: { chatId: '-1002' } },
      }),
    )
  })
})

describe('Settings › Notifications', () => {
  it('binds a channel and chooses what it tells the member [spec: notifications/member-settings]', async () => {
    let mine: MemberNotificationSettings = {
      channel: null,
      events: ['request-completed', 'request-rejected', 'new-episode', 'download-failed'],
    }
    const saved: unknown[] = []
    server.use(
      http.get('/api/connectors', () => HttpResponse.json({ items: [] })),
      http.get('/api/stremio-addon', () => HttpResponse.json({ url: null, manifestUrl: null })),
      http.get('/api/app-passwords', () => HttpResponse.json(pageOf([]))),
      http.get('/auth/passkey/list-user-passkeys', () => HttpResponse.json([])),
      http.get('/auth/list-sessions', () => HttpResponse.json([])),
      http.get('/api/account/notification-channel', () => HttpResponse.json(mine)),
      http.put('/api/account/notification-channel', async ({ request }) => {
        const body = (await request.json()) as {
          kind: NotificationChannel['kind']
          config: NotificationChannel['config']
          events: MemberNotificationSettings['events']
        }
        saved.push(body)
        mine = {
          channel: {
            ...telegram,
            id: 'mine',
            kind: body.kind,
            label: body.kind,
            config: Object.keys(body.config).length ? body.config : (mine.channel?.config ?? {}),
            sentToday: 0,
            lastSentAt: null,
          },
          events: body.events,
        }
        return HttpResponse.json(mine)
      }),
      http.post('/api/account/notification-channel/tests', () =>
        HttpResponse.json(
          { id: crypto.randomUUID(), ok: true, error: null, sentAt: new Date().toISOString() },
          { status: 201 },
        ),
      ),
      http.delete('/api/account/notification-channel', () => {
        mine = { ...mine, channel: null }
        return new HttpResponse(null, { status: 204 })
      }),
    )
    renderApp('/settings', { role: 'user' })

    const card = (await screen.findByText('No channel bound')).closest('#notify') as HTMLElement
    fireEvent.click(within(card).getByRole('button', { name: 'Bind' }))
    let dialog = await screen.findByRole('dialog')
    fireEvent.click(within(dialog).getByRole('button', { name: 'Bark' }))
    fireEvent.change(within(dialog).getByLabelText('Device key'), { target: { value: 'my-key' } })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Bind' }))
    expect(await within(card).findByText('Bound to api.day.app')).toBeInTheDocument()
    expect(saved[0]).toEqual({
      kind: 'bark',
      config: { deviceKey: 'my-key' },
      language: 'en',
      events: ['request-completed', 'request-rejected', 'new-episode', 'download-failed'],
    })

    fireEvent.click(within(card).getByRole('button', { name: 'Choose' }))
    dialog = await screen.findByRole('dialog')
    fireEvent.click(within(dialog).getByRole('checkbox', { name: 'Download failed' }))
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }))
    expect(
      await within(card).findByText('Request ready · Request declined · New episodes of a followed series'),
    ).toBeInTheDocument()

    fireEvent.click(within(card).getByRole('button', { name: 'Send a test' }))
    expect(await screen.findByText('Test sent. Check the channel.')).toBeInTheDocument()
    fireEvent.click(within(card).getByRole('button', { name: 'Unbind' }))
    expect(await within(card).findByText('No channel bound')).toBeInTheDocument()
  })
})
