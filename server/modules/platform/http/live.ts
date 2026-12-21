import { isAdministrator, problem } from '@server/kernel/http'
import type { Hono } from 'hono'
import { LIVE_HUB_NAME } from '../ports'
import type { PlatformEnv } from './env'

export function registerLiveRoutes(routes: Hono<PlatformEnv>) {
  routes.get('/live', async (c) => {
    if (c.req.header('Upgrade')?.toLowerCase() !== 'websocket') {
      return problem(c, 426, 'upgrade-required', 'WebSocket upgrade is required')
    }
    if (!c.env.LIVE_HUB) return problem(c, 503, 'resource-unavailable', 'LiveHub Durable Object is not configured')

    const headers = new Headers(c.req.raw.headers)
    headers.delete('Cookie')
    headers.delete('Authorization')
    headers.set('X-Live-Audience', isAdministrator(c) ? 'admins' : 'members')
    headers.set('X-Live-Member', c.get('principal').userId)
    headers.set('X-Live-Session', c.get('sessionId'))
    const stub = c.env.LIVE_HUB.get(c.env.LIVE_HUB.idFromName(LIVE_HUB_NAME))
    return stub.fetch(new Request('https://live-hub.internal/connect', { method: 'GET', headers }))
  })
}
