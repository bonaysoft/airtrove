import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, render, screen, waitFor } from '@testing-library/react'
import { HttpResponse, http } from 'msw'
import { MemoryRouter, Route, Routes } from 'react-router'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { isLiveConnected } from '@/shared/lib/live'
import { server } from '@/test/msw'
import { AuthGate } from './auth-gate'

function stubWebSocket() {
  const sockets: FakeSocket[] = []
  class FakeSocket extends EventTarget {
    static readonly OPEN = 1
    static readonly CLOSED = 3
    readyState = 0
    constructor(readonly url: string) {
      super()
      sockets.push(this)
    }
    send() {}
    close() {
      this.readyState = 3
    }
    open() {
      this.readyState = 1
      this.dispatchEvent(new Event('open'))
    }
    revoke() {
      this.readyState = 3
      this.dispatchEvent(new CloseEvent('close', { code: 4401, reason: 'Session revoked' }))
    }
    refuse() {
      this.readyState = 3
      this.dispatchEvent(new Event('error'))
      this.dispatchEvent(new CloseEvent('close', { code: 1006, reason: '' }))
    }
  }
  vi.stubGlobal('WebSocket', FakeSocket)
  return sockets
}

describe('live connection authentication loss', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.useRealTimers()
  })

  it('stops reconnecting and shows sign-in when a revoked session’s reconnect is refused [spec: downloads/tasks/progress/live-auth-loss-signed-out]', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const sockets = stubWebSocket()
    let sessionRequests = 0
    let revoked = false
    server.use(
      http.get('/api/library-states', () =>
        HttpResponse.json({ items: [], pagination: { page: 1, pageSize: 20, totalItems: 0, totalPages: 0 } }),
      ),
      http.get('/auth/session', () => {
        sessionRequests += 1
        if (revoked) return HttpResponse.json({ user: null, setupRequired: false, passwordReset: 'administrator' })
        return HttpResponse.json({
          user: {
            id: 'user-1',
            name: 'Mama',
            email: 'mama@app.test',
            image: null,
            role: 'user',
            mustChangePassword: false,
            interfaceLanguage: null,
          },
          expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
          passwordReset: 'administrator',
        })
      }),
    )
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })

    render(
      <QueryClientProvider client={queryClient}>
        <MemoryRouter initialEntries={['/']}>
          <Routes>
            <Route element={<AuthGate />}>
              <Route index element={<p>Authenticated content</p>} />
            </Route>
            <Route path="/login" element={<p>Login route</p>} />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    )

    expect(await screen.findByText('Authenticated content')).toBeInTheDocument()
    await waitFor(() => expect(sockets).toHaveLength(1))
    await act(async () => sockets[0]!.open())
    await waitFor(() => expect(isLiveConnected()).toBe(true))

    revoked = true
    await act(async () => sockets[0]!.revoke())
    await waitFor(() => expect(isLiveConnected()).toBe(false))
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_000)
    })
    await waitFor(() => expect(sockets).toHaveLength(2))
    await act(async () => sockets[1]!.refuse())

    expect(await screen.findByText('Login route')).toBeInTheDocument()
    expect(sessionRequests).toBe(2)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000)
    })
    expect(sockets).toHaveLength(2)
  })
})
