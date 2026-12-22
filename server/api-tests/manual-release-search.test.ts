import { env } from 'cloudflare:test'
import { app } from '@server/app'
import { createDeps } from '@server/composition'
import { fulfilDueRequests } from '@server/modules/requests'
import { bookWork } from '@server/test-support/composed-books'
import {
  DEFAULT_FULFILMENT_RULES,
  type FulfilmentTarget,
  judgeRelease,
  type ReleaseSearchEvent,
} from '@shared/fulfilment-rules'
import type { IndexerSearchItem, ReleaseFull } from '@shared/types/acquisition'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { songAnswer } from './airmeta-answers'
import { insertRequest, requestedItemId } from './request-rows'
import { sessionCookie, sessionInsert } from './sessions'
import { readStreamedSearch, STREAMED } from './streamed-search'

const AIRMETA = 'https://airmeta-manual-search.app.test'
const INDEX = 'https://airindex-manual-search.test'
const BOOK_ID = '01a27b62-3357-7afc-a8f4-40381b5ded59'
const BOOK_KEY = `airmeta:book:${BOOK_ID}`
const HLM_ID = '01a27d5f-3afe-7a2c-bd26-801342ebf47a'
const HLM_KEY = `airmeta:book:${HLM_ID}`
const SONG_ID = '01a27d59-546a-7c3d-96a7-fd9f43c16cc0'
const SONG_KEY = `airmeta:song:${SONG_ID}`
const ALBUM_ID = '01a27d59-546a-7c3d-96a7-fd9f43c16cc1'
const SONG_TITLE = '龍葵 — 千年等待'
const runEnv = { ...env, AIRMETA_ORIGIN: AIRMETA, AIRMETA_LISTING_CACHE: 'off' }

type Session = { userId: string; cookie: string }
type Asked = { t: string | null; q: string | null }
type Searched = { items: ReleaseFull[]; search: { queries: string[]; target: FulfilmentTarget } }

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

function feed(titles: string[]): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:torznab="http://torznab.com/schemas/2015/feed">
  <channel>
${titles
  .map(
    (title, index) => `    <item>
      <title>${title}</title>
      <guid>manual-${index}</guid>
      <link>magnet:?xt=urn:btih:${String(index).padStart(40, '0')}</link>
      <torznab:attr name="size" value="15000000" />
    </item>`,
  )
  .join('\n')}
  </channel>
</rss>`
}

function upstream(asked: Asked[], releases: { titles: string[] }) {
  return async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(input, init)
    const url = new URL(request.url)
    if (url.origin === AIRMETA && url.pathname === `/api/book/works/${BOOK_ID}`) {
      return Response.json(
        bookWork({
          requestedId: BOOK_ID,
          airmetaId: BOOK_ID,
          title: '1984',
          authors: [{ airmetaId: 'author-orwell', id: 'OL-orwell', name: '[英] 乔治·奥威尔' }],
          firstPublishYear: 2010,
        }),
      )
    }
    if (url.origin === AIRMETA && url.pathname === `/api/book/works/${HLM_ID}`) {
      return Response.json(
        bookWork({
          requestedId: HLM_ID,
          airmetaId: HLM_ID,
          title: 'Hong lou meng',
          originalTitle: 'Hong lou meng',
          authors: [
            {
              airmetaId: 'author-cao',
              id: 'OL-cao',
              name: 'Tsʻao, Hsüeh-chʻin.',
              names: [{ value: 'Cao Xueqin', locale: null, primary: true }],
            },
          ],
          firstPublishYear: 1900,
          editions: [
            ...Array.from({ length: 5 }, (_, index) => ({
              key: `hlm-zh-${index}`,
              title: '紅樓夢',
              year: null,
              isbn13: null,
              language: 'chi',
            })),
            ...Array.from({ length: 40 }, (_, index) => ({
              key: `hlm-main-${index}`,
              title: 'Hong lou meng',
              year: null,
              isbn13: null,
              language: 'chi',
            })),
            ...Array.from({ length: 2 }, (_, index) => ({
              key: `hlm-en-${index}`,
              title: 'Dream of the red chamber',
              year: null,
              isbn13: null,
              language: 'eng',
            })),
            ...Array.from({ length: 2 }, (_, index) => ({
              key: `hlm-en-the-${index}`,
              title: 'The dream of the red chamber',
              year: null,
              isbn13: null,
              language: 'eng',
            })),
          ],
        }),
      )
    }
    if (url.origin === AIRMETA && url.pathname === `/api/music/recordings/${SONG_ID}`) {
      return Response.json(
        songAnswer({
          id: SONG_ID,
          title: SONG_TITLE,
          artist: { id: '01a27d59-546a-7c3d-96a7-fd9f43c16cc2', name: '[unknown]' },
          album: { id: ALBUM_ID, title: '仙劍奇俠傳三 電視原聲帶' },
        }),
      )
    }
    if (url.origin === INDEX && url.pathname === '/api') {
      if (url.searchParams.get('t') === 'caps')
        return new Response(`<caps><searching>
  <search available="yes" supportedParams="q" />
  <book-search available="yes" supportedParams="q" />
  <music-search available="yes" supportedParams="q" />
  <audio-search available="yes" supportedParams="q" />
</searching></caps>`)
      asked.push({ t: url.searchParams.get('t'), q: url.searchParams.get('q') })
      return new Response(feed(releases.titles), { headers: { 'content-type': 'application/rss+xml' } })
    }
    return new Response(null, { status: 404 })
  }
}

async function automaticAsks(asked: Asked[], member: Session, mediaKey: string, title: string): Promise<Asked[]> {
  const itemId = await requestedItemId(mediaKey, title)
  const now = Date.now()
  await insertRequest({
    id: crypto.randomUUID(),
    userId: member.userId,
    itemId,
    status: 'approved',
    nextSearchAt: now - 1,
  }).run()
  asked.length = 0
  await fulfilDueRequests(createDeps(runEnv), runEnv, now)
  return [...asked]
}

async function manualSearch(asked: Asked[], admin: Session, path: string): Promise<{ asks: Asked[]; body: Searched }> {
  asked.length = 0
  const response = await api(path, admin, { headers: STREAMED })
  expect(response.status).toBe(200)
  const read = await readStreamedSearch(response)
  expect(read.last?.type).toBe('done')
  return { asks: [...asked], body: { items: read.items, search: read.search as Searched['search'] } }
}

function judgeable(item: ReleaseFull): IndexerSearchItem {
  return {
    ...item,
    protocol: 'http',
    downloadUrl: `${INDEX}/dl/0`,
    magnetUrl: null,
    infoHash: null,
  } as IndexerSearchItem
}

const sorted = (asks: Asked[]) => [...asks].map((ask) => `${ask.t} ${ask.q}`).sort()

describe('a manual release search [spec: requests/manual-search-same-plan]', () => {
  const asked: Asked[] = []
  const releases = { titles: [] as string[] }
  let admin: Session
  let member: Session

  beforeEach(async () => {
    asked.length = 0
    releases.titles = []
    vi.stubGlobal('fetch', upstream(asked, releases))
    admin = await signIn('Admin', 'admin')
    member = await signIn('Member', 'user')
    const indexer = await api('/api/indexers', admin, {
      method: 'POST',
      body: JSON.stringify({
        description: 'AirIndex',
        kind: 'torznab',
        endpoint: INDEX,
        enabled: true,
        credentials: { apiKey: 'manual-search-key' },
        options: {},
      }),
    })
    expect(indexer.status).toBe(201)
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('asks for a book by its author without the nationality mark, as the automatic search does', async () => {
    const automatic = await automaticAsks(asked, member, BOOK_KEY, '1984')
    const manual = await manualSearch(
      asked,
      admin,
      `/api/torrents?mediaKey=${encodeURIComponent(BOOK_KEY)}&target=ebook&view=full`,
    )

    expect(automatic.length).toBeGreaterThan(0)
    expect(sorted(manual.asks)).toEqual(sorted(automatic))
    expect(manual.asks.map((ask) => ask.q)).toContain('1984 乔治·奥威尔')
    expect(manual.asks.some((ask) => ask.q?.includes('[英]'))).toBe(false)
    expect(manual.body.search.queries).toContain('1984 乔治·奥威尔')
    expect(manual.body.search.target).toMatchObject({
      kind: 'book',
      bookFormat: 'ebook',
      subject: { titles: expect.arrayContaining(['1984']), creators: expect.arrayContaining(['乔治·奥威尔']) },
    })

    releases.titles = ['1984 - 乔治·奥威尔 epub', 'Animal Farm - 乔治·奥威尔 epub']
    const found = await manualSearch(
      asked,
      admin,
      `/api/torrents?mediaKey=${encodeURIComponent(BOOK_KEY)}&target=ebook&view=full`,
    )
    const verdict = (title: string) =>
      judgeRelease(
        DEFAULT_FULFILMENT_RULES,
        found.body.search.target,
        judgeable(found.body.items.find((item) => item.title === title) as ReleaseFull),
        { downloadable: true },
      )
    expect(verdict('1984 - 乔治·奥威尔 epub').reason).not.toBe('wrong-title')
    expect(verdict('Animal Farm - 乔治·奥威尔 epub').reason).toBe('wrong-title')
  })

  it('asks for a book catalogued under a romanized title by its real titles, as the automatic search does', async () => {
    const automatic = await automaticAsks(asked, member, HLM_KEY, 'Hong lou meng')
    const manual = await manualSearch(
      asked,
      admin,
      `/api/torrents?mediaKey=${encodeURIComponent(HLM_KEY)}&target=ebook&view=full`,
    )

    expect(automatic.length).toBeGreaterThan(0)
    expect(sorted(manual.asks)).toEqual(sorted(automatic))
    expect(manual.body.search.queries).toEqual([
      'Hong lou meng Tsʻao, Hsüeh-chʻin.',
      '红楼梦',
      'Dream of the red chamber',
      '紅樓夢',
    ])
    expect(manual.body.search.target).toMatchObject({
      kind: 'book',
      bookFormat: 'ebook',
      subject: {
        titles: expect.arrayContaining(['紅樓夢', '红楼梦', 'The dream of the red chamber']),
      },
    })

    releases.titles = ['Cao Xueqin - The Dream of the Red Chamber', 'Cao Xueqin - Monkey']
    const found = await manualSearch(
      asked,
      admin,
      `/api/torrents?mediaKey=${encodeURIComponent(HLM_KEY)}&target=ebook&view=full`,
    )
    const verdict = (title: string) =>
      judgeRelease(
        DEFAULT_FULFILMENT_RULES,
        found.body.search.target,
        judgeable(found.body.items.find((item) => item.title === title) as ReleaseFull),
        { downloadable: true },
      )
    expect(verdict('Cao Xueqin - The Dream of the Red Chamber').reason).not.toBe('wrong-title')
    expect(verdict('Cao Xueqin - Monkey').reason).toBe('wrong-title')
  })

  it('asks for a song credited to [unknown] by its title, as the automatic search does', async () => {
    const automatic = await automaticAsks(asked, member, SONG_KEY, SONG_TITLE)
    const manual = await manualSearch(
      asked,
      admin,
      `/api/torrents?mediaKey=${encodeURIComponent(SONG_KEY)}&target=music&view=full`,
    )

    expect(automatic.length).toBeGreaterThan(0)
    expect(sorted(manual.asks)).toEqual(sorted(automatic))
    expect(manual.asks.map((ask) => ask.q)).toContain(SONG_TITLE)
    expect(manual.asks.some((ask) => ask.q?.includes('[unknown]'))).toBe(false)
    expect(manual.body.search.target).toMatchObject({
      kind: 'music',
      musicUnit: 'song',
      subject: { titles: expect.arrayContaining([SONG_TITLE]), creators: [] },
    })

    releases.titles = [`胡歌 - ${SONG_TITLE} [FLAC]`]
    const found = await manualSearch(
      asked,
      admin,
      `/api/torrents?mediaKey=${encodeURIComponent(SONG_KEY)}&target=music&view=full`,
    )
    const verdict = judgeRelease(
      DEFAULT_FULFILMENT_RULES,
      found.body.search.target,
      judgeable(found.body.items[0] as ReleaseFull),
      { downloadable: true },
    )
    expect(verdict.reason).not.toBe('wrong-title')
  })

  it('keeps free text for a search that names no work, and refuses free text beside a work', async () => {
    const free = await api('/api/torrents?q=anything&target=ebook&view=full', admin)
    expect(free.status).toBe(200)
    expect(((await free.json()) as { search?: unknown }).search).toBeUndefined()
    const both = await api(
      `/api/torrents?mediaKey=${encodeURIComponent(BOOK_KEY)}&target=ebook&q=${encodeURIComponent('1984 [英] 乔治·奥威尔 2010 ebook')}`,
      admin,
    )
    expect(both.status).toBe(422)
  })
})

describe('a manual release search streamed as it runs', () => {
  const SLOW = 'https://slow-manual-search.test'
  let admin: Session
  let releaseSlow!: () => void

  beforeEach(async () => {
    const slowAnswered = new Promise<void>((resolve) => {
      releaseSlow = resolve
    })
    const fast = upstream([], { titles: ['1984 - 乔治·奥威尔 epub'] })
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = input instanceof Request ? input : new Request(input, init)
      const url = new URL(request.url)
      if (url.origin !== SLOW) return fast(input, init)
      if (url.searchParams.get('t') === 'caps') return fast(`${INDEX}/api?t=caps`)
      await slowAnswered
      return fast(`${INDEX}/api?t=search&q=1984`)
    })
    admin = await signIn('Admin', 'admin')
    for (const [description, endpoint] of [
      ['AirIndex', INDEX],
      ['Slow', SLOW],
    ]) {
      const created = await api('/api/indexers', admin, {
        method: 'POST',
        body: JSON.stringify({
          description,
          kind: 'torznab',
          endpoint,
          enabled: true,
          credentials: { apiKey: 'key' },
          options: {},
        }),
      })
      expect(created.status).toBe(201)
    }
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('sends the fast indexer releases, ready to take, before the slow one answers', async () => {
    const response = await api(`/api/torrents?mediaKey=${encodeURIComponent(BOOK_KEY)}&target=ebook&view=full`, admin, {
      headers: STREAMED,
    })
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toContain('application/x-ndjson')
    const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader()
    let text = ''
    const lines = () =>
      text
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line) as ReleaseSearchEvent)
    while (!lines().some((line) => line.type === 'progress' && line.items.length)) {
      const { value, done } = await reader.read()
      expect(done).toBe(false)
      text += value
    }
    const first = lines().find((line) => line.type === 'progress' && line.items.length)
    expect(first).toMatchObject({ type: 'progress', total: 2 })
    expect(first?.type === 'progress' && first.completed).toBeLessThan(2)
    const shown = first?.type === 'progress' ? first.items[0] : undefined
    expect(shown?.indexer).toBe('AirIndex')
    const taken = await api(
      `/api/torrents/${encodeURIComponent(shown?.id ?? '')}?mediaKey=${encodeURIComponent(BOOK_KEY)}&target=ebook`,
      admin,
    )
    expect(taken.status).toBe(200)

    releaseSlow()
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      text += value
    }
    expect(lines().at(-1)).toMatchObject({
      type: 'done',
      search: { queries: expect.arrayContaining(['1984 乔治·奥威尔']) },
    })
    expect(
      lines()
        .filter((line) => line.type === 'progress')
        .at(-1),
    ).toMatchObject({ completed: 2, total: 2 })
  })
})
