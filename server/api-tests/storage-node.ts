import { env } from 'cloudflare:test'
import { app } from '@server/app'
import { issueTorrentResourceRef } from '@server/modules/acquisition'
import { sessionCookie, sessionInsert } from './sessions'

export const RESOURCE_REF_SECRET = env.downloadResourceRefSecret
export function testEnv() {
  return { ...env }
}

export function apiFetch(path: string, init?: RequestInit & { cookie?: string }) {
  const headers = new Headers(init?.headers)
  if (init?.body && !headers.has('content-type')) headers.set('content-type', 'application/json')
  if (init?.cookie) headers.set('cookie', init.cookie)
  return app.fetch(new Request(`https://app.test${path}`, { ...init, headers }), testEnv())
}

export async function createAuthedUser(label: string, role: 'admin' | 'user') {
  const userId = crypto.randomUUID()
  const sessionToken = crypto.randomUUID()
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO users
        (id, name, email, role, disabled, created_at, updated_at)
       VALUES (?, ?, ?, ?, 0, ?, ?)`,
    ).bind(userId, `User ${label}`, `${label}@app.test`, role, Date.now(), Date.now()),
    sessionInsert(env.DB, userId, sessionToken),
  ])
  return { userId, cookie: await sessionCookie(sessionToken) }
}

export function nextWsMessage(ws: WebSocket, timeoutMs = 5_000): Promise<string> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Timed out waiting for WebSocket message')), timeoutMs)
    ws.addEventListener(
      'message',
      (event) => {
        clearTimeout(timer)
        resolve(typeof event.data === 'string' ? event.data : new TextDecoder().decode(event.data as ArrayBuffer))
      },
      { once: true },
    )
  })
}

export function torrentRef(userId: string) {
  return issueTorrentResourceRef(RESOURCE_REF_SECRET, userId, 'tmdb:movie:550', {
    id: 'indexer-item-shared',
    downloadTarget: null,
    title: 'Fight Club 1080p',
    fileName: 'fight-club.mkv',
    indexer: 'mock',
    size: 12,
    seeders: 10,
    leechers: 1,
    files: 1,
    protocol: 'torrent',
    publishDate: '2026-11-30T00:00:00.000Z',
    downloadUrl: null,
    magnetUrl: 'magnet:?xt=urn:btih:0123456789abcdef0123456789abcdef01234567',
    infoUrl: null,
    infoHash: '0123456789abcdef0123456789abcdef01234567',
    categories: ['Movies/HD'],
    categoryIds: [2040],
    indexerFlags: [],
    imdbId: null,
    tmdbId: 550,
    tvdbId: null,
  })
}
