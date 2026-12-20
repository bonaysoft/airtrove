import { problem } from '@server/kernel/http'
import { credentialsSecret, respondWithStream, streamError } from '@server/modules/acquisition'
import { InvalidStremioTicketError, playTicketSecret, verifyStremioTicket } from '@server/modules/library'
import type { HlsLink } from '@server/modules/storage'
import type { StremioAddonInstall } from '@shared/types/views'
import type { Context, Hono, MiddlewareHandler } from 'hono'
import { stremioManifest } from '../domain/stremio'
import {
  authenticateStremioToken,
  getStremioToken,
  LiveStreamLimitError,
  listStremioStreams,
  openCachedFile,
  openLiveStream,
  readStremioToken,
  resetStremioToken,
  StreamQueuedError,
  StremioFileNotFoundError,
} from '../usecases/stremio'
import type { ViewsEnv } from './env'

const ADDON_VERSION = '1.0.0'

export const stremioCorsMiddleware: MiddlewareHandler<ViewsEnv> = async (c, next) => {
  if (c.req.method === 'OPTIONS') {
    return new Response(null, {
      status: 204,
      headers: {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
        'Access-Control-Allow-Headers': '*',
        'Access-Control-Max-Age': '86400',
      },
    })
  }
  await next()
  c.res.headers.set('Access-Control-Allow-Origin', '*')
  c.res.headers.set('Access-Control-Expose-Headers', 'Content-Length, Content-Range, Accept-Ranges, Content-Type')
}

export function registerStremioAddonRoutes(routes: Hono<ViewsEnv>) {
  routes.get('/:userToken/manifest.json', async (c) => {
    const userId = await authenticateStremioToken(c.get('deps'), c.req.param('userToken'))
    if (!userId) return rejected(c)
    c.header('Cache-Control', 'private, max-age=3600')
    return c.json(stremioManifest(ADDON_VERSION))
  })

  routes.get('/:userToken/stream/:type/:id{.+\\.json}', async (c) => {
    const token = c.req.param('userToken')
    const userId = await authenticateStremioToken(c.get('deps'), token)
    if (!userId) return rejected(c)
    const base = `${new URL(c.req.url).origin}/stremio/${token}`
    const streams = await listStremioStreams(c.get('deps'), ticketSecret(c), {
      userId,
      type: c.req.param('type'),
      id: decodeURIComponent(c.req.param('id').replace(/\.json$/, '')),
      links: { play: `${base}/play`, live: `${base}/live` },
    })
    c.header('Cache-Control', 'private, no-store')
    return c.json({ streams })
  })

  routes.get('/:userToken/play/:ticket', (c) => play(c))
  routes.get('/:userToken/play/:ticket/hls/:part', async (c) => {
    const path = hlsPath(c.req.param('part'))
    return path ? play(c, path) : problem(c, 404, 'not-found', 'Stream not found')
  })

  routes.get('/:userToken/live/:ticket', async (c) => {
    const userId = await authenticateStremioToken(c.get('deps'), c.req.param('userToken'))
    if (!userId) return rejected(c)
    const ticket = await readTicket(c, userId, 'live')
    if (ticket instanceof Response) return ticket
    try {
      const stream = await openLiveStream(c.get('deps'), c.env, credentialsSecret(c), {
        ticket,
        range: c.req.header('Range'),
        method: c.req.method === 'HEAD' ? 'HEAD' : 'GET',
        limit: c.env.settings.stremioLiveStreamLimit,
      })
      return respondWithStream(c, stream)
    } catch (error) {
      if (error instanceof LiveStreamLimitError) {
        return problem(c, 429, 'stream-limit-reached', 'Too many streams are downloading', error.message)
      }
      if (error instanceof StreamQueuedError) {
        c.header('Retry-After', String(error.retryAfterSeconds))
        return problem(c, 503, 'stream-queued', 'The stream waits for a downloader', error.message, {
          retryAfterSeconds: error.retryAfterSeconds,
        })
      }
      if (error instanceof StremioFileNotFoundError) return problem(c, 404, 'not-found', error.message)
      return streamError(c, error)
    }
  })
}

export function registerStremioSettingsRoutes(routes: Hono<ViewsEnv>) {
  routes.get('/stremio-addon', async (c) => {
    const token = await getStremioToken(c.get('deps'), credentialsSecret(c), c.get('principal').userId)
    c.header('Cache-Control', 'private, no-store')
    return c.json(install(c, token))
  })

  routes.post('/stremio-addon/tokens', async (c) => {
    const { id, token } = await resetStremioToken(c.get('deps'), credentialsSecret(c), c.get('principal').userId)
    c.header('Cache-Control', 'private, no-store')
    c.header('Location', new URL(`/api/stremio-addon/tokens/${id}`, c.req.url).toString())
    return c.json(install(c, token), 201)
  })

  routes.get('/stremio-addon/tokens/:tokenId', async (c) => {
    const token = await readStremioToken(
      c.get('deps'),
      credentialsSecret(c),
      c.get('principal').userId,
      c.req.param('tokenId'),
    )
    if (!token) return problem(c, 404, 'not-found', 'This Stremio token is not the current one')
    c.header('Cache-Control', 'private, no-store')
    return c.json(install(c, token))
  })
}

function install(c: Context<ViewsEnv>, token: string): StremioAddonInstall {
  const url = new URL(`/stremio/${token}/manifest.json`, c.req.url)
  return { manifestUrl: url.toString(), installUrl: `stremio://${url.host}${url.pathname}` }
}

async function play(c: Context<ViewsEnv>, path?: readonly number[]): Promise<Response> {
  const token = c.req.param('userToken') ?? ''
  const userId = await authenticateStremioToken(c.get('deps'), token)
  if (!userId) return rejected(c)
  const ticket = await readTicket(c, userId, 'play')
  if (ticket instanceof Response) return ticket
  try {
    const base = `${new URL(c.req.url).origin}/stremio/${token}`
    const stream = await openCachedFile(c.get('deps'), credentialsSecret(c), ticket, {
      range: c.req.header('Range'),
      method: c.req.method === 'HEAD' ? 'HEAD' : 'GET',
      hls: hlsLink(`${base}/play/${c.req.param('ticket')}`),
      path,
    })
    return respondWithStream(c, stream)
  } catch (error) {
    return streamError(c, error)
  }
}

function hlsLink(base: string): HlsLink {
  return (path) => `${base}/hls/${path.join('.')}`
}

function hlsPath(part: string): number[] | null {
  return /^\d{1,6}(?:\.\d{1,6}){0,3}$/.test(part) ? part.split('.').map(Number) : null
}

async function readTicket<K extends 'play' | 'live'>(c: Context<ViewsEnv>, userId: string, kind: K) {
  try {
    const ticket = await verifyStremioTicket(ticketSecret(c), c.req.param('ticket') ?? '')
    if (ticket.kind !== kind || ticket.userId !== userId) throw new InvalidStremioTicketError()
    return ticket as Extract<typeof ticket, { kind: K }>
  } catch (error) {
    if (error instanceof InvalidStremioTicketError) return problem(c, 404, 'not-found', error.message)
    throw error
  }
}

function rejected(c: Context<ViewsEnv>): Response {
  return problem(c, 401, 'invalid-stremio-token', 'The Stremio link is invalid or has been reset')
}

function ticketSecret(c: Context<ViewsEnv>): string {
  return playTicketSecret(c)
}
