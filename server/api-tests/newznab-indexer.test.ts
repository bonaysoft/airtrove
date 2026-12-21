import { env } from 'cloudflare:test'
import { app } from '@server/app'
import type { IndexerHealth, ReleaseFull } from '@shared/types/acquisition'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { sessionCookie, sessionInsert } from './sessions'

const NZB = 'https://newznab-indexer.test'
const TORRENTS = 'https://torznab-beside-newznab.test'
const KEY = 'newznab-key'

type Session = { cookie: string }

function api(path: string, session: Session, init: RequestInit = {}) {
  const headers = new Headers(init.headers)
  headers.set('cookie', session.cookie)
  if (init.body) headers.set('content-type', 'application/json')
  return app.fetch(new Request(`https://app.test${path}`, { ...init, headers }), env)
}

async function signIn(): Promise<Session> {
  const userId = crypto.randomUUID()
  const token = crypto.randomUUID()
  await env.DB.batch([
    env.DB.prepare(
      "INSERT INTO users (id, name, role, disabled, created_at, updated_at) VALUES (?, 'Admin', 'admin', 0, ?, ?)",
    ).bind(userId, Date.now(), Date.now()),
    sessionInsert(env.DB, userId, token),
  ])
  return { cookie: await sessionCookie(token) }
}

const caps = `<caps><server title="Usenet Index"/><searching><search available="yes" supportedParams="q"/>
  <movie-search available="yes" supportedParams="q,imdbid"/></searching>
  <categories><category id="2000" name="Movies"/></categories></caps>`

const nzbFeed = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:newznab="http://www.newznab.com/DTD/2010/feeds/attributes/"><channel>
  <item>
    <title>Arrival.2016.1080p.BluRay.DTS.x264-GRP</title>
    <guid>https://newznab-indexer.test/details/1</guid>
    <pubDate>Sun, 03 Mar 2024 10:00:00 +0000</pubDate>
    <enclosure url="${NZB}/getnzb/1.nzb?apikey=${KEY}" length="8000000000" type="application/x-nzb" />
    <newznab:attr name="category" value="2000" />
    <newznab:attr name="size" value="8000000000" />
    <newznab:attr name="grabs" value="312" />
    <newznab:attr name="group" value="alt.binaries.hdtv" />
    <newznab:attr name="poster" value="poster@example.com" />
    <newznab:attr name="usenetdate" value="Sat, 02 Mar 2024 08:00:00 +0000" />
  </item>
</channel></rss>`

const torrentFeed = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:torznab="http://torznab.com/schemas/2015/feed"><channel>
  <item>
    <title>Arrival.2016.720p.BluRay.x264-OTHER</title>
    <guid>torrent-1</guid>
    <link>magnet:?xt=urn:btih:${'a'.repeat(40)}</link>
    <torznab:attr name="seeders" value="50" />
    <torznab:attr name="size" value="4000000000" />
  </item>
</channel></rss>`

function upstream(asked: URL[]) {
  return async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL((input instanceof Request ? input : new Request(input, init)).url)
    asked.push(url)
    if (url.origin === NZB && url.pathname === '/api') {
      if (url.searchParams.get('apikey') !== KEY)
        return new Response('<error code="100" description="Incorrect user credentials"/>')
      return new Response(url.searchParams.get('t') === 'caps' ? caps : nzbFeed)
    }
    if (url.origin === TORRENTS && url.pathname === '/api') {
      return new Response(url.searchParams.get('t') === 'caps' ? caps : torrentFeed)
    }
    return new Response(null, { status: 404 })
  }
}

async function addIndexer(admin: Session, kind: 'newznab' | 'torznab', endpoint: string, apiKey: string) {
  const response = await api('/api/indexers', admin, {
    method: 'POST',
    body: JSON.stringify({ kind, endpoint, enabled: true, credentials: { apiKey }, options: {} }),
  })
  expect(response.status).toBe(201)
  return ((await response.json()) as { id: string }).id
}

describe('Newznab indexers', () => {
  const asked: URL[] = []
  let admin: Session

  beforeEach(async () => {
    asked.length = 0
    vi.stubGlobal('fetch', upstream(asked))
    admin = await signIn()
  })

  afterEach(async () => {
    vi.unstubAllGlobals()
    await env.DB.prepare('DELETE FROM indexers').run()
  })

  it('is added with its address and key, and its connection test passes [spec: indexing/indexers/newznab]', async () => {
    const id = await addIndexer(admin, 'newznab', NZB, KEY)
    const health = (await (await api(`/api/indexers/${id}/health`, admin)).json()) as IndexerHealth
    expect(health.status).toBe('online')
    expect(asked.some((url) => url.searchParams.get('t') === 'caps')).toBe(true)

    const wrong = await addIndexer(admin, 'newznab', `${NZB}/`, 'wrong')
    const failed = (await (await api(`/api/indexers/${wrong}/health`, admin)).json()) as IndexerHealth
    expect(failed).toMatchObject({ status: 'offline', message: expect.stringContaining('Incorrect user credentials') })
  })

  it('lists Usenet releases in a manual search, marked and without a download [spec: indexing/indexers/usenet-releases-shown]', async () => {
    await addIndexer(admin, 'newznab', NZB, KEY)
    await addIndexer(admin, 'torznab', TORRENTS, 'torrent-key')
    const response = await api('/api/torrents?q=Arrival&view=full', admin)
    expect(response.status).toBe(200)
    const { items } = (await response.json()) as { items: ReleaseFull[] }
    const usenet = items.find((item) => item.sourceType === 'usenet')
    expect(usenet).toMatchObject({
      title: 'Arrival.2016.1080p.BluRay.DTS.x264-GRP',
      size: 8000000000,
      publishDate: '2024-03-02T08:00:00.000Z',
      grabs: 312,
      group: 'alt.binaries.hdtv',
      poster: 'poster@example.com',
    })
    expect(usenet).not.toHaveProperty('resourceRef')
    expect(JSON.stringify(items)).not.toContain(KEY)
    expect(items.some((item) => item.sourceType === 'magnet')).toBe(true)
    const search = asked.find((url) => url.origin === NZB && url.searchParams.get('t') === 'search')
    expect(search?.searchParams.get('extended')).toBe('1')

    const detail = await api(`/api/torrents/${encodeURIComponent(usenet!.id)}`, admin)
    expect(detail.status).toBe(200)
    expect(await detail.json()).not.toHaveProperty('resourceRef')
  })
})
