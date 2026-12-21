import type { LiveAudience } from '@server/modules/platform'
import type { LiveEvent } from '@shared/types/platform'
import { closeUnlessClosed, sendUnlessGone } from './sockets'

const MEMBERS = 'members'
const ADMINS = 'admins'
const memberTag = (userId: string) => `member:${userId}`
const sessionTag = (sessionId: string) => `session:${sessionId}`
const SESSION_REVOKED_CODE = 4401
const SESSION_REVOKED_REASON = 'Session revoked'

export class LiveHub {
  constructor(private readonly ctx: DurableObjectState) {
    this.ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'))
  }

  async fetch(request: Request): Promise<Response> {
    const url = URL.parse(request.url)
    if (!url) return new Response('Bad request', { status: 400 })

    if (request.method === 'GET' && url.pathname === '/connect') {
      if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') {
        return new Response('Expected WebSocket upgrade', { status: 426 })
      }
      const pair = new WebSocketPair()
      const [client, server] = Object.values(pair)
      const admin = request.headers.get('X-Live-Audience') === ADMINS
      const member = request.headers.get('X-Live-Member')
      const session = request.headers.get('X-Live-Session')
      const tags = [
        MEMBERS,
        ...(admin ? [ADMINS] : []),
        ...(member ? [memberTag(member)] : []),
        ...(session ? [sessionTag(session)] : []),
      ]
      this.ctx.acceptWebSocket(server, tags)
      return new Response(null, { status: 101, webSocket: client })
    }

    if (request.method === 'POST' && url.pathname === '/publish') {
      const { event, audience } = (await request.json()) as { event: LiveEvent; audience: LiveAudience }
      const sockets =
        typeof audience === 'object'
          ? audience.members.flatMap((userId) => this.ctx.getWebSockets(memberTag(userId)))
          : this.ctx.getWebSockets(audience === ADMINS ? ADMINS : MEMBERS)
      const frame = JSON.stringify(event)
      let listeners = 0
      for (const ws of sockets) {
        if (sendUnlessGone(ws, frame)) listeners += 1
      }
      return Response.json({ listeners })
    }

    if (request.method === 'POST' && url.pathname === '/close') {
      const target = (await request.json()) as { sessionId?: string; userId?: string }
      const sockets = target.sessionId
        ? this.ctx.getWebSockets(sessionTag(target.sessionId))
        : target.userId
          ? this.ctx.getWebSockets(memberTag(target.userId))
          : []
      for (const ws of sockets) closeUnlessClosed(ws, SESSION_REVOKED_CODE, SESSION_REVOKED_REASON)
      return Response.json({ closed: sockets.length })
    }

    return new Response('Not found', { status: 404 })
  }

  async webSocketMessage(): Promise<void> {}

  async webSocketClose(ws: WebSocket, code: number, reason: string): Promise<void> {
    closeUnlessClosed(ws, code, reason)
  }

  async webSocketError(ws: WebSocket): Promise<void> {
    closeUnlessClosed(ws, 1011, 'WebSocket error')
  }
}
