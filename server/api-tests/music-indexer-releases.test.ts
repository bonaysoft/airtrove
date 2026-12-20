import { env } from 'cloudflare:test'
import { app } from '@server/app'
import { createDeps } from '@server/composition'
import { fulfilDueRequests } from '@server/modules/requests'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { songAnswer } from './airmeta-answers'
import { connectNode } from './node-session'
import { insertRequest, requestedItemId } from './request-rows'
import { sessionCookie, sessionInsert } from './sessions'
import { authorizeZpanStorage, createMockZpanOAuth } from './zpan-oauth'

const AIRMETA = 'https://airmeta-songs.app.test'
const INDEX = 'https://airindex-songs.test'
const SONG_ID = '019ff41a-7da6-708f-8b05-44d4d0373691'
const ALBUM_ID = '019ff41a-7da6-708f-8b05-44d4d0373692'
const SONG_KEY = `airmeta:song:${SONG_ID}`
const ALBUM_KEY = `airmeta:album:${ALBUM_ID}`
const runEnv = { ...env, AIRMETA_ORIGIN: AIRMETA, AIRMETA_LISTING_CACHE: 'off' }
const zpan = createMockZpanOAuth('https://zpan.test')

type Session = { userId: string; cookie: string }

function api(path: string, session: Session, init: RequestInit = {}) {
  const headers = new Headers(init.headers)
  headers.set('cookie', session.cookie)
  if (init.body) headers.set('content-type', 'application/json')
  return app.fetch(new Request(`https://app.test${path}`, { ...init, headers }), runEnv)
}

async function signIn(name: string, role: 'user' | 'admin'): Promise<Session> {
  const userId = crypto.randomUUID()
  const token = crypto.randomUUID()
  await env.DB.batch([
    env.DB.prepare(
      'INSERT INTO users (id, name, role, disabled, created_at, updated_at) VALUES (?, ?, ?, 0, ?, ?)',
    ).bind(userId, name, role, Date.now(), Date.now()),
    sessionInsert(env.DB, userId, token),
  ])
  return { userId, cookie: await sessionCookie(token) }
}

const feed = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:torznab="http://torznab.com/schemas/2015/feed">
  <channel>
    <item>
      <title>Radiohead - Paranoid Android [MP3 320]</title>
      <guid>airindex-song-1-mp3</guid>
      <enclosure url="${INDEX}/dl/mp3-token" length="15000000" type="audio/mpeg" />
      <torznab:attr name="protocol" value="http" />
      <torznab:attr name="category" value="3000" />
      <torznab:attr name="artist" value="Radiohead" />
      <torznab:attr name="album" value="OK Computer" />
    </item>
    <item>
      <title>Radiohead - Paranoid Android [FLAC]</title>
      <guid>airindex-song-1-flac</guid>
      <enclosure url="${INDEX}/dl/flac-token" length="45000000" type="audio/flac" />
      <torznab:attr name="protocol" value="http" />
      <torznab:attr name="category" value="3000" />
      <torznab:attr name="artist" value="Radiohead" />
      <torznab:attr name="album" value="OK Computer" />
    </item>
  </channel>
</rss>`

function upstream(searches: URL[]) {
  return async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(input, init)
    const url = new URL(request.url)
    const oauth = await zpan.handle(request)
    if (oauth) return oauth
    if (url.origin === AIRMETA && url.pathname === `/api/music/recordings/${SONG_ID}`) {
      return Response.json(
        songAnswer({
          id: SONG_ID,
          title: 'Paranoid Android',
          artist: { id: '019ff41a-7da6-708f-8b05-44d4d0373693', name: 'Radiohead' },
          album: { id: ALBUM_ID, title: 'OK Computer' },
        }),
      )
    }
    if (url.origin === INDEX && url.pathname === '/api') {
      if (url.searchParams.get('t') === 'caps')
        return new Response(
          '<caps><searching><music-search available="yes" supportedParams="q,artist,track" /></searching></caps>',
        )
      searches.push(url)
      return new Response(feed, { headers: { 'content-type': 'application/rss+xml' } })
    }
    return new Response(null, { status: 404 })
  }
}

describe('songs from an index of file downloads [spec: indexing/indexers/file-index-serves-songs]', () => {
  const searches: URL[] = []

  beforeEach(() => {
    searches.length = 0
    vi.stubGlobal('fetch', upstream(searches))
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('starts a song request as a download of the file the index links to, on a download node', async () => {
    const admin = await signIn('Admin', 'admin')
    const member = await signIn('Member', 'user')
    const indexer = await api('/api/indexers', admin, {
      method: 'POST',
      body: JSON.stringify({
        description: 'AirIndex',
        kind: 'torznab',
        endpoint: INDEX,
        enabled: true,
        credentials: { apiKey: 'index-key' },
        options: {},
      }),
    })
    expect(indexer.status).toBe(201)
    const storage = await api('/api/storages', admin, {
      method: 'POST',
      body: JSON.stringify({
        name: 'ZPan',
        kind: 'zpan',
        endpoint: 'https://zpan.test',
        isDefault: true,
        credentials: {
          authorization: await authorizeZpanStorage(
            (path, init) => api(path, { ...admin, cookie: init?.cookie ?? admin.cookie }, init),
            zpan,
            admin.cookie,
            'https://zpan.test',
          ),
        },
      }),
    })
    expect(storage.status).toBe(201)
    const downloader = await api('/api/downloaders', admin, {
      method: 'POST',
      body: JSON.stringify({ description: 'Agent', kind: 'agent', credentials: {}, options: {}, enabled: true }),
    })
    const { id: downloaderId } = (await downloader.json()) as { id: string }
    const session = await connectNode((path, init) => api(path, admin, init), admin.cookie, downloaderId)
    const node = session.webSocket as WebSocket
    node.accept()
    const messages: string[] = []
    const next = () =>
      new Promise<string>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('Timed out waiting for the node')), 5_000)
        node.addEventListener(
          'message',
          (event) => {
            clearTimeout(timer)
            messages.push(String(event.data))
            resolve(String(event.data))
          },
          { once: true },
        )
      })
    const welcome = next()
    node.send(JSON.stringify({ type: 'worker.hello', agentVersion: '1.0.0' }))
    await welcome

    const requestId = crypto.randomUUID()
    const now = Date.now()
    const itemId = await requestedItemId(SONG_KEY, 'Paranoid Android')
    await insertRequest({
      id: requestId,
      userId: member.userId,
      itemId,
      status: 'approved',
      nextSearchAt: now - 1,
    }).run()
    const assigned = next()
    await fulfilDueRequests(createDeps(runEnv), runEnv, now)

    expect(JSON.parse(await assigned)).toMatchObject({
      type: 'task.assign',
      resource: { sourceType: 'http', uri: `${INDEX}/dl/flac-token`, title: 'Radiohead - Paranoid Android [FLAC]' },
    })
    expect(searches[0]?.searchParams.get('t')).toBe('music')
    expect(searches[0]?.searchParams.get('q')).toBe('Radiohead Paranoid Android')
    const asked = (await (await api(`/api/requests/${requestId}?include=download`, member)).json()) as {
      download: { id: string; status: string }
    }
    expect(asked.download.status).toBe('submitted')
    const download = (await (await api(`/api/downloads/${asked.download.id}`, member)).json()) as {
      resourceKey: string
      sourceType: string
    }
    expect(download).toMatchObject({ resourceKey: ALBUM_KEY, sourceType: 'http' })
    node.close(1000, 'done')
  })
})
