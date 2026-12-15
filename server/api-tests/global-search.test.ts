import { env } from 'cloudflare:test'
import { app } from '@server/app'
import { resetMetadataCloudListings } from '@server/modules/metadata/gateways/metadata-cloud'
import { resetTmdbGenreLists } from '@server/modules/metadata/providers/tmdb'
import { SEARCH_GROUPS, SEARCH_STREAM_TYPE, searchLineSchema } from '@shared/global-search'
import { afterEach, expect, it, vi } from 'vitest'
import { sessionCookie, sessionInsert } from './sessions'

const AIRMETA = 'https://search.app.test'

afterEach(() => {
  resetMetadataCloudListings()
  resetTmdbGenreLists()
  vi.unstubAllGlobals()
})

async function search(scope: string, options: { signal?: AbortSignal; statements?: string[] } = {}) {
  const DB = new Proxy(env.DB, {
    get(target, key) {
      if (key === 'prepare') {
        return (sql: string) => {
          options.statements?.push(sql)
          return target.prepare(sql)
        }
      }
      const value = Reflect.get(target, key, target)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
  const token = crypto.randomUUID()
  const id = crypto.randomUUID()
  const now = Date.now()
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO users (id, name, email, role, disabled, created_at, updated_at)
       VALUES (?, 'Member', ?, 'user', 0, ?, ?)`,
    ).bind(id, `${id}@app.test`, now, now),
    sessionInsert(env.DB, id, token),
  ])
  const cookie = await sessionCookie(token)
  return app.fetch(
    new Request(`https://app.test/api/search?q=dune&scope=${scope}&language=en-US`, {
      headers: { cookie },
      signal: options.signal,
    }),
    {
      ...env,
      DB,
      AIRMETA_ORIGIN: AIRMETA,
    },
  )
}

const tmdbSearch = {
  page: 1,
  total_pages: 1,
  total_results: 1,
  results: [{ media_type: 'movie', id: 1, title: 'Dune', original_title: 'Dune', genre_ids: [12] }],
}

it('contacts only the selected catalog and its dependencies [spec: search/scope-only]', async () => {
  const { reads } = stubCatalogs()
  const availabilityStatements: string[] = []
  const response = await search('media', { statements: availabilityStatements })
  expect(response.status).toBe(200)
  expect(response.headers.get('content-type')).toBe(SEARCH_STREAM_TYPE)
  expect(await readGroups(response)).toMatchObject([
    { group: 'media', count: 1, items: [{ title: 'Dune', genres: ['Adventure'], held: false }] },
  ])
  expect(availabilityStatements.some((sql) => sql.includes('"jf_media_item'))).toBe(true)
  expect(reads.splice(0).sort()).toEqual([
    '/api/mirrors/providers',
    '/api/mirrors/tmdb/genre/movie/list',
    '/api/mirrors/tmdb/genre/tv/list',
    '/api/mirrors/tmdb/search/multi',
  ])

  for (const [scope, upstream] of [
    ['people', ['/api/mirrors/providers', '/api/mirrors/tmdb/search/person']],
    ['music', ['/api/music/albums']],
    ['books', ['/api/book/works']],
  ] as const) {
    resetMetadataCloudListings()
    expect(await readGroups(await search(scope))).toMatchObject([{ group: scope, items: expect.any(Array) }])
    expect(reads.splice(0).sort()).toEqual([...upstream].sort())
  }

  resetMetadataCloudListings()
  const statements: string[] = []
  const groups = await readGroups(await search('pick', { statements }))
  expect(groups.map((line) => line.group).sort()).toEqual(['books', 'media', 'music', 'songs'])
  expect(groups.every((line) => 'items' in line)).toBe(true)
  expect(groups.find((line) => line.group === 'media')).toMatchObject({ items: [{ title: 'Dune' }] })
  const media = groups.find((line) => line.group === 'media')
  expect(media && 'items' in media && media.items[0]).not.toHaveProperty('held')
  expect(statements.some((sql) => sql.includes('"jf_media_item'))).toBe(false)
  expect(reads.sort()).toEqual(['/api/mirrors/providers', '/api/mirrors/tmdb/search/multi', '/api/search/multi'])
})

it('searches every group with shared reference reads and one aggregated AirMeta search read', async () => {
  const { reads } = stubCatalogs(undefined, 20)
  const groups = await readGroups(await search('all'))
  expect(groups.map((line) => line.group).sort()).toEqual([...SEARCH_GROUPS].sort())
  expect(groups.every((line) => 'items' in line)).toBe(true)
  for (const group of ['music', 'artists', 'songs']) {
    expect(groups.find((line) => line.group === group)).toMatchObject({
      count: 20,
      degraded: true,
      items: Array(20).fill(expect.any(Object)),
    })
  }
  expect(reads.filter((path) => path === '/api/search/multi')).toHaveLength(1)
  expect(reads.filter((path) => path.startsWith('/api/music/') || path.startsWith('/api/book/'))).toEqual([])
  expect(reads).not.toContain('/api/lookup/batch-reads')
  expect(reads.filter((path) => path === '/api/mirrors/providers')).toHaveLength(1)
  for (const kind of ['movie', 'tv']) {
    expect(reads.filter((path) => path === `/api/mirrors/tmdb/genre/${kind}/list`)).toHaveLength(1)
  }
})

it.each(['request', 'stream'])('cancels outstanding upstream fetches on %s abort', async (abort) => {
  const reads = new Map<string, AbortSignal | null | undefined>()
  const paths = [
    '/api/mirrors/tmdb/search/multi',
    '/api/mirrors/tmdb/genre/movie/list',
    '/api/mirrors/tmdb/genre/tv/list',
  ]
  let aborted = 0
  vi.stubGlobal(
    'fetch',
    vi.fn((input: string | URL, init?: RequestInit) => {
      const path = new URL(input.toString()).pathname
      if (path === '/api/mirrors/providers') return Promise.resolve(Response.json({ items: [{ id: 'tmdb' }] }))
      reads.set(path, init?.signal)
      return new Promise<Response>((_, reject) => {
        init?.signal?.addEventListener(
          'abort',
          () => {
            aborted++
            reject(init.signal?.reason)
          },
          { once: true },
        )
      })
    }),
  )
  const controller = new AbortController()
  const response = await search('media', { signal: controller.signal })
  await vi.waitFor(() => expect([...reads.keys()].sort()).toEqual(paths.sort()))
  if (abort === 'request') controller.abort()
  else await response.body?.cancel()
  for (const signal of reads.values()) expect(signal?.aborted).toBe(true)
  expect(aborted).toBe(paths.length)
  if (abort === 'request') expect(await response.arrayBuffer()).toHaveProperty('byteLength', 0)
})

it('records the longest cooldown once when multiple catalog reads are busy', async () => {
  stubCatalogs((path) => {
    if (path === '/api/mirrors/tmdb/search/multi')
      return new Response(null, { status: 429, headers: { 'Retry-After': '90' } })
    if (path === '/api/mirrors/tmdb/search/person')
      return new Response(null, { status: 429, headers: { 'Retry-After': '120' } })
    if (path === '/api/search/multi') return new Response(null, { status: 429, headers: { 'Retry-After': '180' } })
  })
  const statements: string[] = []
  const now = Date.now()
  const groups = await readGroups(await search('all', { statements }))
  expect(groups).toEqual(
    expect.arrayContaining([
      { group: 'media', failed: true },
      { group: 'people', failed: true },
      { group: 'music', failed: true },
      { group: 'artists', failed: true },
      { group: 'songs', failed: true },
      { group: 'books', failed: true },
    ]),
  )
  expect(statements.filter((sql) => sql.startsWith('insert into "site_settings"'))).toHaveLength(1)
  const row = await env.DB.prepare("select value from site_settings where key = 'metadata_busy_until'").first<{
    value: string
  }>()
  expect(Number(row?.value)).toBeGreaterThanOrEqual(now + 180_000)
})

function stubCatalogs(override?: (path: string) => Response | undefined, rowCount = 6) {
  const reads: string[] = []
  const mbid = (id: number) => `00000000-0000-4000-8000-${String(id).padStart(12, '0')}`
  const albums = Array.from({ length: rowCount }, (_, i) => ({
    airmetaId: `mb-${mbid(i + 1)}`,
    releaseGroup: mbid(i + 1),
    title: `Album ${i}`,
    names: [],
    aliases: [],
    disambiguation: null,
    primaryType: 'album',
    secondaryTypes: [],
    firstReleaseDate: '2020',
    artists: [{ airmetaId: `mb-${mbid(999)}`, name: 'Example', mbid: mbid(999) }],
    artist: 'Example',
    imageUrl: 'https://img.test/cover.jpg',
  }))
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string | URL) => {
      const path = new URL(input.toString()).pathname
      reads.push(path)
      const response = override?.(path)
      if (response) return response
      switch (path) {
        case '/api/mirrors/providers':
          return Response.json({
            items: ['tmdb', 'musicbrainz', 'openlibrary', 'deezer'].map((id) => ({
              id,
              name: id,
              basePath: `/api/mirrors/${id}`,
            })),
          })
        case '/api/mirrors/tmdb/search/multi':
          return Response.json(tmdbSearch)
        case '/api/mirrors/tmdb/genre/movie/list':
        case '/api/mirrors/tmdb/genre/tv/list':
          return Response.json({ genres: [{ id: 12, name: 'Adventure' }] })
        case '/api/mirrors/tmdb/search/person':
          return Response.json({ results: [] })
        case '/api/music/albums':
          return Response.json({
            items: albums,
            degraded: true,
            pagination: { page: 1, total: rowCount, totalPages: 1 },
          })
        case '/api/music/artists':
          return Response.json({
            degraded: true,
            items: albums.map((album) => ({
              airmetaId: album.airmetaId,
              mbid: album.releaseGroup,
              name: album.title,
              imageUrl: album.imageUrl,
              type: null,
              country: null,
              disambiguation: null,
            })),
          })
        case '/api/music/recordings':
          return Response.json({
            degraded: true,
            items: albums.map((album) => ({
              airmetaId: album.airmetaId,
              recording: album.releaseGroup,
              title: album.title,
              artists: album.artists,
              imageUrl: album.imageUrl,
              length: null,
              disambiguation: null,
              album: { ...album, year: null },
            })),
          })
        case '/api/book/works':
          return Response.json({ items: [], pagination: { page: 1, pageSize: 20, total: 0, totalPages: 0 } })
        case '/api/search/multi':
          return Response.json({
            albums: {
              items: albums,
              degraded: true,
              pagination: { page: 1, pageSize: rowCount, total: rowCount, totalPages: 1 },
            },
            artists: {
              degraded: true,
              items: albums.map((album) => ({
                airmetaId: album.airmetaId,
                mbid: album.releaseGroup,
                name: album.title,
                imageUrl: album.imageUrl,
                thumbnailUrl: null,
                type: null,
                country: null,
                disambiguation: null,
              })),
              pagination: { page: 1, pageSize: rowCount, total: rowCount, totalPages: 1 },
            },
            recordings: {
              degraded: true,
              items: albums.map((album) => ({
                airmetaId: album.airmetaId,
                recording: album.releaseGroup,
                title: album.title,
                artists: album.artists,
                imageUrl: album.imageUrl,
                thumbnailUrl: null,
                fallbackImageUrl: null,
                length: null,
                disambiguation: null,
                album: { ...album, year: null },
              })),
              pagination: { page: 1, pageSize: rowCount, total: rowCount, totalPages: 1 },
            },
            books: { items: [], pagination: { page: 1, pageSize: 20, total: 0, totalPages: 0 }, degraded: false },
            degraded: true,
          })
        default:
          throw new Error(`Unexpected upstream request ${path}`)
      }
    }),
  )

  return { reads }
}

async function readGroups(response: Response) {
  const body = new TextDecoder().decode(await response.arrayBuffer())
  expect(body.endsWith('\n')).toBe(true)
  return body
    .trimEnd()
    .split('\n')
    .map((line) => searchLineSchema.parse(JSON.parse(line)))
}
