import { env } from 'cloudflare:test'
import { app } from '@server/app'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { seedProLicense } from './pro-license'
import { sessionCookie, sessionInsert } from './sessions'

afterEach(() => vi.unstubAllGlobals())

function request(path: string, cookie: string) {
  return app.fetch(new Request(`https://app.test${path}`, { headers: { cookie } }), {
    ...env,
    downloadResourceRefSecret: env.downloadResourceRefSecret || 'api-test-download-resource-ref-secret',
  })
}

const EVERY = ['movie', 'tv', 'album', 'song', 'ebook', 'audiobook']
const ROWS = [
  { id: 'row-yts', kind: 'yts', endpoint: 'https://yts.test', serves: ['movie'] },
  { id: 'row-csv', kind: 'torrentscsv', endpoint: 'https://csv.test', serves: EVERY },
  { id: 'row-subs', kind: 'subsplease', endpoint: 'https://subs.test', serves: ['tv'] },
  { id: 'row-knaben', kind: 'knaben', endpoint: 'https://knaben.test/v1', serves: EVERY },
] as const

async function seedRows(): Promise<string> {
  const now = Date.now()
  const token = crypto.randomUUID()
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO users (id, name, email, role, disabled, created_at, updated_at)
       VALUES ('admin-user', 'Admin', 'admin@app.test', 'admin', 0, ?, ?)`,
    ).bind(now, now),
    sessionInsert(env.DB, 'admin-user', token),
    ...ROWS.map((row) =>
      env.DB.prepare(
        `INSERT INTO indexers (id, description, kind, endpoint, credentials_encrypted, options_json, is_enabled, created_at, updated_at)
         VALUES (?, NULL, ?, ?, '{}', '{}', 1, ?, ?)`,
      ).bind(row.id, row.kind, row.endpoint, now, now),
    ),
  ])
  await seedProLicense()
  return sessionCookie(token)
}

const hash = (digit: string) => digit.repeat(40)

function site(input: string | URL, init?: RequestInit): Response {
  const url = new URL(input)
  if (url.hostname === 'yts.test') {
    return Response.json({
      status: 'ok',
      data: {
        movies: [{ title: 'Dune', year: 2021, torrents: [{ hash: hash('a'), quality: '1080p', seeds: 9 }] }],
      },
    })
  }
  if (url.hostname === 'csv.test') {
    return Response.json({ torrents: [{ name: 'Dune 2021 CSV', infohash: hash('b'), seeders: 3 }] })
  }
  if (url.hostname === 'subs.test') return Response.json([])
  if (url.hostname === 'knaben.test') {
    const body = JSON.parse(String(init?.body)) as { query: string }
    return Response.json({ hits: [{ title: `${body.query} Knaben`, hash: hash('c'), seeders: 4, tracker: 'Site' }] })
  }
  return new Response(null, { status: 404 })
}

describe('indexers of the public sites that became built-in addons [spec: indexing/anynab/built-in-addons]', () => {
  it('keep their settings, pass their checks and search as before', async () => {
    const cookie = await seedRows()
    vi.stubGlobal('fetch', vi.fn(site))

    const listed = (await (await request('/api/indexers', cookie)).json()) as {
      items: { id: string; kind: string; endpoint: string; serves: string[] | null }[]
    }
    for (const row of ROWS) {
      expect(listed.items).toContainEqual(
        expect.objectContaining({ id: row.id, kind: row.kind, endpoint: row.endpoint, serves: row.serves }),
      )
      expect(await (await request(`/api/indexers/${row.id}`, cookie)).json()).toMatchObject({
        kind: row.kind,
        endpoint: row.endpoint,
        credentials: {},
        options: {},
      })
      expect(await (await request(`/api/indexers/${row.id}/health`, cookie)).json()).toMatchObject({
        status: 'online',
      })
    }

    const search = await request('/api/torrents?q=Dune+2021&view=full', cookie)
    expect(search.status).toBe(200)
    const { items } = (await search.json()) as {
      items: { indexer: string; origin: unknown; title: string; sourceType: string }[]
    }
    expect(items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ indexer: 'YTS', title: 'Dune 2021 1080p YTS', sourceType: 'magnet' }),
        expect.objectContaining({ indexer: 'TorrentsCSV', title: 'Dune 2021 CSV', sourceType: 'magnet' }),
        expect.objectContaining({
          indexer: 'Knaben',
          origin: { name: 'Site', url: null },
          title: 'Dune 2021 Knaben',
          sourceType: 'magnet',
        }),
      ]),
    )
    expect(items).toHaveLength(3)
  })
})
