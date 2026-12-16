import type { MusicSourceSummary } from '@shared/types/acquisition'
import { fireEvent, screen, waitFor, within } from '@testing-library/react'
import { HttpResponse, http } from 'msw'
import { describe, expect, it } from 'vitest'
import { server } from '@/test/msw'
import { renderApp } from '@/test/render-app'

const netease: MusicSourceSummary = {
  id: '0190a5e0-0000-7000-8000-000000000001',
  platform: 'netease',
  externalAccountId: '7',
  displayName: 'Household VIP',
  avatarUrl: null,
  status: 'connected',
  enabled: true,
  priority: 1,
  healthMessage: null,
  healthCheckedAt: new Date(Date.now() - 5 * 60_000).toISOString(),
  createdAt: '2026-12-04T00:00:00.000Z',
  updatedAt: '2026-12-04T00:00:00.000Z',
}

function serveSources(initial: MusicSourceSummary[]) {
  let items = [...initial]
  const patches: unknown[] = []
  const signIns: unknown[] = []
  server.use(
    http.get('/api/indexers', () => HttpResponse.json({ items: [] })),
    http.get('/api/indexer-activity', () => HttpResponse.json({ items: [] })),
    http.get('/api/music-sources', () => HttpResponse.json({ items })),
    http.get('/api/music-source-platforms', () =>
      HttpResponse.json({ items: [{ platform: 'netease', authModes: ['qr', 'sms'] }] }),
    ),
    http.patch('/api/music-sources/:id', async ({ params, request }) => {
      const patch = (await request.json()) as Partial<MusicSourceSummary>
      patches.push(patch)
      items = items.map((item) => (item.id === params.id ? { ...item, ...patch } : item))
      return HttpResponse.json(items.find((item) => item.id === params.id))
    }),
    http.delete('/api/music-sources/:id', ({ params }) => {
      items = items.filter((item) => item.id !== params.id)
      return new HttpResponse(null, { status: 204 })
    }),
    http.post('/api/music-source-sign-ins', async ({ request }) => {
      signIns.push(await request.json())
      return HttpResponse.json(
        {
          id: '0190a5e0-0000-7000-8000-0000000000aa',
          kind: 'netease',
          method: 'qr',
          status: 'pending',
          challenge: {
            type: 'qr',
            url: 'https://music.163.com/login?codekey=abc',
            purpose: 'login',
            progress: 'waiting_scan',
            expiresAt: '2099-01-01T00:00:00.000Z',
          },
          expiresAt: '2099-01-01T00:00:00.000Z',
          source: null,
          links: {},
        },
        { status: 201 },
      )
    }),
    http.get('/api/music-source-sign-ins/:id', () => {
      items = [netease]
      return HttpResponse.json({
        id: '0190a5e0-0000-7000-8000-0000000000aa',
        kind: 'netease',
        method: 'qr',
        status: 'connected',
        challenge: null,
        expiresAt: '2099-01-01T00:00:00.000Z',
        source: netease,
        links: {},
      })
    }),
  )
  return { patches, signIns }
}

describe('Music sources [spec: music/get/sources-set-up]', () => {
  it('signs NetEase in as the instance music source next to the indexers', async () => {
    const served = serveSources([])
    renderApp('/admin/indexers?tab=sources')

    expect(await screen.findByText('No music sources yet')).toBeVisible()
    expect(screen.queryByText(/One paid account signed in here/)).not.toBeInTheDocument()
    expect(screen.queryByText(/Add a music service's paid account/)).not.toBeInTheDocument()

    fireEvent.click(screen.getAllByRole('button', { name: 'Add music source' })[0] as HTMLElement)
    const dialog = await screen.findByRole('dialog')
    fireEvent.click(await within(dialog).findByRole('button', { name: /Netease Cloud Music/ }))
    fireEvent.click(await within(dialog).findByRole('button', { name: 'Generate login QR code' }))

    await waitFor(() => expect(served.signIns).toEqual([{ platform: 'netease', method: 'qr', input: {} }]))
    const row = await screen.findByRole('region', { name: 'Netease Cloud Music' }, { timeout: 5_000 })
    expect(within(row).getByText('Household VIP')).toBeVisible()
    expect(within(row).getByText('Working')).toBeVisible()
    expect(within(row).getByLabelText('Priority')).toHaveValue(1)
    expect(within(row).getByRole('switch', { name: 'Use Netease Cloud Music' })).toBeChecked()
  })

  it.each([
    'pending',
    'failed',
  ] as const)('shows the %s QQ Music sign-in result [spec: music/get/qq-music-source-failure]', async (status) => {
    const served = serveSources([])
    const imageUrl = 'https://open.weixin.qq.com/connect/qrcode/fake-qq-qr'
    const expiresAt = '2099-01-01T00:00:00.000Z'
    const attempt = {
      id: '0190a5e0-0000-7000-8000-0000000000ab',
      kind: 'qqmusic',
      method: 'qr',
      status: 'pending',
      challenge: {
        type: 'qr',
        format: 'image',
        url: imageUrl,
        purpose: 'login',
        progress: 'waiting_scan',
        expiresAt,
      },
      expiresAt,
      source: null,
      links: {},
    }
    server.use(
      http.get('/api/music-source-platforms', () =>
        HttpResponse.json({ items: [{ platform: 'qqmusic', authModes: ['qr'] }] }),
      ),
      http.post('/api/music-source-sign-ins', async ({ request }) => {
        served.signIns.push(await request.json())
        return HttpResponse.json(attempt, { status: 201 })
      }),
      http.get('/api/music-source-sign-ins/:id', () =>
        HttpResponse.json(status === 'failed' ? { ...attempt, status, challenge: null } : attempt),
      ),
    )
    renderApp('/admin/indexers?tab=sources')
    fireEvent.click((await screen.findAllByRole('button', { name: 'Add music source' }))[0] as HTMLElement)
    const dialog = await screen.findByRole('dialog')
    fireEvent.click(await within(dialog).findByRole('button', { name: /QQ Music/ }))
    fireEvent.click(await within(dialog).findByRole('button', { name: 'Generate login QR code' }))

    if (status === 'failed') {
      expect(await within(dialog).findByRole('alert')).toHaveTextContent('The scan was confirmed')
      expect(within(dialog).getByRole('button', { name: 'Try again' })).toBeVisible()
      expect(within(dialog).queryByText('The QR code expired.')).not.toBeInTheDocument()
    } else {
      expect(await within(dialog).findByRole('img')).toHaveAttribute('src', imageUrl)
    }
    expect(served.signIns).toEqual([{ platform: 'qqmusic', method: 'qr', input: {} }])
  })

  it('turns a source off, reorders it, shows one that must be signed in again, and removes it', async () => {
    const served = serveSources([
      { ...netease, status: 'reauth_required', healthMessage: 'The sign-in no longer works.' },
    ])
    renderApp('/admin/indexers?tab=sources')

    const row = await screen.findByRole('region', { name: 'Netease Cloud Music' })
    expect(within(row).getByText('Sign in again', { selector: 'span' })).toBeVisible()
    expect(within(row).getByText(/The sign-in expired/)).toBeVisible()
    expect(within(row).getByRole('button', { name: 'Sign in again' })).toBeVisible()

    fireEvent.click(within(row).getByRole('switch', { name: 'Use Netease Cloud Music' }))
    await waitFor(() => expect(served.patches).toContainEqual({ enabled: false }))
    const priority = within(row).getByLabelText('Priority')
    fireEvent.change(priority, { target: { value: '3' } })
    fireEvent.blur(priority)
    await waitFor(() => expect(served.patches).toContainEqual({ priority: 3 }))

    fireEvent.click(within(row).getByRole('button', { name: 'Remove' }))
    const confirm = await screen.findByRole('dialog')
    fireEvent.click(within(confirm).getByRole('button', { name: 'Remove' }))
    expect(await screen.findByText('No music sources yet')).toBeVisible()
  })

  it('is not offered to a member who is not an administrator', async () => {
    serveSources([netease])
    renderApp('/admin/indexers?tab=sources', { role: 'user' })
    await waitFor(() => expect(screen.queryByText('Household VIP')).not.toBeInTheDocument())
    expect(screen.queryByText('Music sources')).not.toBeInTheDocument()
  })
})

describe('Music source proxy', () => {
  it('sends QQ Music through a proxy in mainland China and back to a direct connection', async () => {
    const qq: MusicSourceSummary = { ...netease, id: '0190a5e0-0000-7000-8000-000000000002', platform: 'qqmusic' }
    serveSources([netease, qq])
    const sent: unknown[] = []
    let current = { supported: true, url: null as string | null, authenticated: false }
    server.use(
      http.get('/api/music-sources/:id/proxy', () => HttpResponse.json(current)),
      http.put('/api/music-sources/:id/proxy', async ({ request }) => {
        sent.push(await request.json())
        current = { supported: true, url: 'socks5://203.0.113.9:1080', authenticated: true }
        return HttpResponse.json(current)
      }),
      http.delete('/api/music-sources/:id/proxy', () => {
        sent.push(null)
        current = { supported: true, url: null, authenticated: false }
        return new HttpResponse(null, { status: 204 })
      }),
    )
    renderApp('/admin/indexers?tab=sources')

    const row = await screen.findByRole('region', { name: 'QQ Music' })
    expect(
      within(await screen.findByRole('region', { name: 'Netease Cloud Music' })).queryByRole('button', {
        name: 'Proxy',
      }),
    ).not.toBeInTheDocument()
    fireEvent.click(within(row).getByRole('button', { name: 'Proxy' }))
    const dialog = await screen.findByRole('dialog', { name: 'Proxy for QQ Music' })
    expect(await within(dialog).findByText('Requests go directly now')).toBeVisible()
    const address = within(dialog).getByLabelText('Proxy address')
    fireEvent.change(address, { target: { value: 'https://203.0.113.9' } })
    expect(within(dialog).getByText('Enter an address starting with http:// or socks5://')).toBeVisible()
    expect(within(dialog).getByRole('button', { name: 'Save' })).toBeDisabled()
    fireEvent.change(address, { target: { value: 'socks5://listener:secret@203.0.113.9:1080' } })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(sent).toEqual([{ url: 'socks5://listener:secret@203.0.113.9:1080' }]))
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())

    fireEvent.click(within(row).getByRole('button', { name: 'Proxy' }))
    const reopened = await screen.findByRole('dialog', { name: 'Proxy for QQ Music' })
    expect(
      await within(reopened).findByText('Now through socks5://203.0.113.9:1080, with a user name and password'),
    ).toBeVisible()
    expect(within(reopened).getByLabelText('Proxy address')).toHaveValue('')
    fireEvent.click(within(reopened).getByRole('button', { name: 'Connect directly' }))
    await waitFor(() => expect(sent).toEqual([{ url: 'socks5://listener:secret@203.0.113.9:1080' }, null]))
  })
})
