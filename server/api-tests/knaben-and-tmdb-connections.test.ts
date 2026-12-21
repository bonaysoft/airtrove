import { env } from 'cloudflare:test'
import { app } from '@server/app'
import { bookWork } from '@server/test-support/composed-books'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { onePage } from './pagination'
import { seedProLicense } from './pro-license'
import { sessionCookie, sessionInsert } from './sessions'

afterEach(() => vi.unstubAllGlobals())

function request(path: string, init?: RequestInit & { cookie?: string; env?: Record<string, string> }) {
  const headers = new Headers(init?.headers)
  if (init?.body && !headers.has('content-type')) headers.set('content-type', 'application/json')
  if (init?.cookie) headers.set('cookie', init.cookie)
  return app.fetch(new Request(`https://app.test${path}`, { ...init, headers }), {
    ...env,
    downloadResourceRefSecret: env.downloadResourceRefSecret || 'api-test-download-resource-ref-secret',
    ...init?.env,
  })
}

async function setupAdmin(): Promise<string> {
  const token = crypto.randomUUID()
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO users
        (id, name, email, role, disabled, created_at, updated_at)
       VALUES (?, 'Admin', ?, 'admin', 0, ?, ?)`,
    ).bind('admin-user', 'admin@app.test', Date.now(), Date.now()),
    sessionInsert(env.DB, 'admin-user', token),
  ])
  return await sessionCookie(token)
}

describe('Knaben indexer and TMDB dual-connection configuration', () => {
  it('starts with no indexers and uses Knaben once an administrator adds it [spec: indexing/indexers/none-by-default]', async () => {
    const cookie = await setupAdmin()
    const directEndpoint = 'https://knaben.mirror.test/v1'

    const listed = await request('/api/indexers', { cookie })
    expect(listed.status).toBe(200)
    expect(await listed.json()).toEqual({ items: [], pagination: onePage(0) })

    const untouched = vi.fn(async () => Response.json({ hits: [] }))
    vi.stubGlobal('fetch', untouched)
    const notConfigured = await request('/api/torrents?q=Dune+Part+Two', { cookie })
    expect(notConfigured.status).toBe(503)
    expect(await notConfigured.json()).toMatchObject({
      type: expect.stringMatching(/\/problems\/indexer-not-configured$/),
    })
    expect(untouched).not.toHaveBeenCalled()

    expect(await (await request('/api/indexers', { cookie })).json()).toEqual({ items: [], pagination: onePage(0) })

    const created = await request('/api/indexers', {
      method: 'POST',
      cookie,
      body: JSON.stringify({ kind: 'knaben', endpoint: directEndpoint, enabled: true, credentials: {}, options: {} }),
    })
    expect(created.status).toBe(201)
    const knaben = (await created.json()) as { id: string }
    expect(knaben).toMatchObject({ kind: 'knaben', enabled: true, endpoint: directEndpoint, builtIn: false })
    expect(created.headers.get('Location')).toBe(`https://app.test/api/indexers/${knaben.id}`)
    const readIndexer = await request(`/api/indexers/${knaben.id}`, { cookie })
    expect(readIndexer.status).toBe(200)
    expect(await readIndexer.json()).toMatchObject(knaben)

    const knabenFetch = vi.fn(async (input: string | URL) => {
      expect(input.toString()).toBe(directEndpoint)
      return Response.json({
        hits: [
          {
            id: 'knaben-hit-1',
            title: 'Dune.Part.Two.2024.1080p.WEB-DL',
            hash: 'abcdef1234567890abcdef1234567890abcdef12',
            bytes: 8_500_000_000,
            seeders: 88,
            peers: 12,
            tracker: '1337x',
          },
        ],
      })
    })
    vi.stubGlobal('fetch', knabenFetch)
    const knabenSearch = await request('/api/torrents?q=Dune+Part+Two&view=full', { cookie })
    expect(knabenSearch.status).toBe(200)
    expect(await knabenSearch.json()).toMatchObject({
      items: [
        expect.objectContaining({
          title: 'Dune.Part.Two.2024.1080p.WEB-DL',
          indexer: 'Knaben',
          origin: { name: '1337x', url: null },
        }),
      ],
    })
    expect(knabenFetch).toHaveBeenCalledTimes(1)

    await seedProLicense()
    const createdProwlarr = await request('/api/indexers', {
      method: 'POST',
      cookie,
      body: JSON.stringify({
        description: 'My Prowlarr',
        kind: 'prowlarr',
        endpoint: 'https://prowlarr.test',
        credentials: { apiKey: 'prowlarr-secret' },
        options: {},
        enabled: true,
      }),
    })
    expect(createdProwlarr.status).toBe(201)

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL) => {
        if (input.toString() === directEndpoint) return new Response(null, { status: 429 })
        if (new URL(input).pathname === '/api/v1/indexer')
          return Response.json([{ enable: true, protocol: 'torrent', capabilities: { categories: [{ id: 2000 }] } }])
        return Response.json([
          {
            guid: 'prowlarr-hit-2',
            title: 'Dune.2021.1080p.BluRay',
            magnetUrl: 'magnet:?xt=urn:btih:2222222222222222222222222222222222222222',
            indexer: 'PrivateTracker',
            seeders: 50,
          },
        ])
      }),
    )
    const degradedSearch = await request('/api/torrents?q=Dune+BluRay&view=full', { cookie })
    expect(degradedSearch.status).toBe(200)
    expect(await degradedSearch.json()).toMatchObject({
      items: [
        expect.objectContaining({
          title: 'Dune.2021.1080p.BluRay',
          indexer: 'My Prowlarr',
          origin: { name: 'PrivateTracker', url: null },
        }),
      ],
    })
    expect(warn).toHaveBeenCalledTimes(1)
    expect(JSON.parse(String(warn.mock.calls[0][0]))).toMatchObject({
      event: 'indexer.search.failed',
      indexerId: knaben.id,
      indexerKind: 'knaben',
      degraded: true,
    })
    warn.mockRestore()

    const deleted = await request(`/api/indexers/${knaben.id}`, { method: 'DELETE', cookie })
    expect(deleted.status).toBe(204)
    const prowlarrOnlyFetch = vi.fn(async (input: string | URL) => {
      expect(input.toString()).toContain('https://prowlarr.test/api/v1/search')
      return Response.json([])
    })
    vi.stubGlobal('fetch', prowlarrOnlyFetch)
    expect((await request('/api/torrents?q=Dune+2021', { cookie })).status).toBe(200)
    expect(prowlarrOnlyFetch).toHaveBeenCalledTimes(1)
  })

  it('returns downloadable search results and health for the three public sources [spec: indexing/indexers/public-sources]', async () => {
    const cookie = await setupAdmin()
    await seedProLicense()
    const hash = {
      yts: 'a'.repeat(40),
      torrentscsv: 'b'.repeat(40),
      subsplease: 'c'.repeat(40),
    }
    const calls: URL[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL) => {
        const url = new URL(input)
        calls.push(url)
        if (url.hostname === 'yts.test') {
          return Response.json({
            status: 'ok',
            data: {
              movies: [
                {
                  title: 'A Film',
                  year: 2025,
                  imdb_code: 'tt1234567',
                  torrents: [{ hash: hash.yts, quality: '1080p', type: 'web', seeds: 12, size_bytes: 800000 }],
                },
              ],
            },
          })
        }
        if (url.hostname === 'csv.test') {
          return Response.json({
            torrents: [{ name: 'A Film 2025', infohash: hash.torrentscsv, seeders: 3, size_bytes: 900000 }],
          })
        }
        return Response.json({
          'An Anime - 01': {
            release_date: 'Wed, 23 Sep 2026 21:23:36 +0000',
            downloads: [{ res: '1080', magnet: `magnet:?xt=urn:btih:${hash.subsplease}&xl=700000` }],
          },
        })
      }),
    )

    const configured = [
      ['yts', 'https://yts.test', '/api/v2/list_movies.json', 'query_term'],
      ['torrentscsv', 'https://csv.test', '/service/search', 'q'],
      ['subsplease', 'https://subs.test', '/api/', 's'],
    ] as const
    for (const [kind, endpoint] of configured) {
      const added = await request('/api/indexers', {
        method: 'POST',
        cookie,
        body: JSON.stringify({ kind, endpoint, enabled: true, credentials: {}, options: {} }),
      })
      expect(added.status).toBe(201)
      const item = (await added.json()) as { id: string; kind: string }
      expect(item.kind).toBe(kind)
      const health = await request(`/api/indexers/${item.id}/health`, { cookie })
      expect(await health.json()).toMatchObject({ status: 'online' })
    }
    calls.length = 0

    const result = await request('/api/torrents?q=Film%20Anime&view=full', { cookie })
    expect(result.status).toBe(200)
    const { items } = (await result.json()) as { items: Array<{ id: string; indexer: string }> }
    expect(items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ indexer: 'YTS', sourceType: 'magnet', imdbId: 1234567, seeders: 12 }),
        expect.objectContaining({ indexer: 'TorrentsCSV', sourceType: 'magnet', size: 900000 }),
        expect.objectContaining({ indexer: 'SubsPlease', sourceType: 'magnet', size: 700000, seeders: null }),
      ]),
    )
    for (const [, endpoint, path, queryParam] of configured) {
      const url = calls.find((call) => call.origin === endpoint)
      expect(url?.pathname).toBe(path)
      expect(url?.searchParams.get(queryParam)).toBe('Film Anime')
    }
    expect(items).toHaveLength(3)
    for (const item of items) {
      const release = await request(`/api/torrents/${item.id}`, { cookie })
      expect(await release.json()).toMatchObject({ resourceRef: expect.any(String) })
    }
  })

  it('reports TMDB connections in /api/config and sends direct requests to TMDB [spec: metadata/direct-reads-with-own-key]', async () => {
    const cookie = await setupAdmin()
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('unavailable', { status: 503 })),
    )

    const initialConfig = await request('/api/config', { cookie })
    expect(initialConfig.status).toBe(200)
    expect(initialConfig.headers.get('cache-control')).toBe('private, no-store, no-transform')
    expect(await initialConfig.json()).toEqual({
      tmdb: {
        connection: 'proxy',
        proxyAvailable: false,
        configured: false,
        language: 'en-US',
      },
    })

    const createdProxy = await request('/api/media-sources', {
      method: 'POST',
      cookie,
      body: JSON.stringify({
        description: 'Official Proxy TMDB',
        kind: 'tmdb',
        connection: 'proxy',
        credentials: {},
        options: { language: 'en-US' },
        enabled: true,
      }),
    })
    expect(createdProxy.status).toBe(201)
    const proxyItem = (await createdProxy.json()) as { id: string; connection: string }
    expect(proxyItem.connection).toBe('proxy')

    const proxyHealth = await request(`/api/media-sources/${proxyItem.id}/health`, { cookie })
    expect(proxyHealth.status).toBe(200)
    expect(await proxyHealth.json()).toMatchObject({ status: 'offline' })

    const switchedDirect = await request(`/api/media-sources/${proxyItem.id}`, {
      method: 'PATCH',
      cookie,
      headers: { 'Content-Type': 'application/merge-patch+json' },
      body: JSON.stringify({
        connection: 'direct',
        credentials: { apiKey: 'direct-tmdb-token' },
      }),
    })
    expect(switchedDirect.status).toBe(200)
    expect(await switchedDirect.json()).toMatchObject({ id: proxyItem.id, connection: 'direct' })

    const directConfig = await request('/api/config', { cookie })
    expect(directConfig.status).toBe(200)
    expect(await directConfig.json()).toEqual({
      tmdb: {
        connection: 'direct',
        proxyAvailable: false,
        configured: true,
        language: 'en-US',
      },
    })

    const tmdbFetch = vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = input.toString()
      expect(url.startsWith('https://api.themoviedb.org/3/')).toBe(true)
      expect((init?.headers as Record<string, string>).Authorization).toBe('Bearer direct-tmdb-token')
      if (url.includes('/genre/')) return Response.json({ genres: [{ id: 878, name: 'Sci-Fi' }] })
      return Response.json({
        page: 1,
        total_pages: 1,
        total_results: 1,
        results: [
          {
            id: 438631,
            media_type: 'movie',
            title: 'Dune',
            original_title: 'Dune',
            release_date: '2021-09-15',
            genre_ids: [878],
          },
        ],
      })
    })
    vi.stubGlobal('fetch', tmdbFetch)

    const search = await request('/api/catalog/movies?q=Dune', { cookie })
    expect(search.status).toBe(200)
    expect(await search.json()).toMatchObject({
      items: [expect.objectContaining({ id: 438631, title: 'Dune' })],
    })
  })

  it('omits legacy mode from stored media source options on create and update', async () => {
    const cookie = await setupAdmin()
    const created = await request('/api/media-sources', {
      method: 'POST',
      cookie,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        kind: 'tmdb',
        connection: 'direct',
        credentials: { apiKey: 'key' },
        options: { mode: 'managed', language: 'en-US' },
        enabled: true,
      }),
    })
    expect(created.status).toBe(201)
    const { id } = await created.json<{ id: string }>()
    const stored = async () => {
      const row = await env.DB.prepare('SELECT connection, options FROM metadata_sources WHERE id = ?')
        .bind(id)
        .first<{ connection: string; options: string }>()
      return { connection: row?.connection, ...JSON.parse(row?.options ?? '{}') }
    }
    expect(await stored()).toEqual({ connection: 'direct', language: 'en-US' })

    const updated = await request(`/api/media-sources/${id}`, {
      method: 'PATCH',
      cookie,
      headers: { 'Content-Type': 'application/merge-patch+json' },
      body: JSON.stringify({ options: { mode: 'custom', language: 'fr-FR' } }),
    })
    expect(updated.status).toBe(200)
    expect(await stored()).toEqual({ connection: 'direct', language: 'fr-FR' })
  })

  it('reads TMDB through the cloud mirror when the proxy connection is chosen, and only offers it for listed providers [spec: metadata/proxy-reads-without-key, metadata/direct-reads-with-own-key]', async () => {
    const cookie = await setupAdmin()
    const cloudEnv = { AIRMETA_ORIGIN: 'https://metadata-tmdb.app.test' }
    const upstream: string[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL, init?: RequestInit) => {
        const url = new URL(input.toString())
        upstream.push(url.href)
        expect(new Headers(init?.headers).get('Authorization')).toBeNull()
        if (url.pathname === '/api/mirrors/providers') {
          return Response.json({ items: [{ id: 'tmdb', name: 'TMDB', basePath: '/api/mirrors/tmdb' }] })
        }
        if (url.pathname.startsWith('/api/mirrors/tmdb/genre/')) return Response.json({ genres: [] })
        if (url.pathname === '/api/mirrors/tmdb/search/movie') {
          return Response.json({
            page: 1,
            total_pages: 1,
            total_results: 1,
            results: [{ id: 603, media_type: 'movie', title: 'The Matrix', release_date: '1999-03-30' }],
          })
        }
        if (url.pathname === '/api/mirrors/tmdb/movie/603') {
          return Response.json({
            id: 603,
            title: 'The Matrix',
            original_title: 'The Matrix',
            release_date: '1999-03-30',
          })
        }
        return new Response('unexpected', { status: 404 })
      }),
    )

    const config = await request('/api/config', { cookie, env: cloudEnv })
    expect(await config.json()).toEqual({
      tmdb: { connection: 'proxy', proxyAvailable: true, configured: true, language: 'en-US' },
    })

    const created = await request('/api/media-sources', {
      method: 'POST',
      cookie,
      env: cloudEnv,
      body: JSON.stringify({ kind: 'tmdb', connection: 'proxy', credentials: {}, options: {}, enabled: true }),
    })
    expect(created.status).toBe(201)
    const source = (await created.json()) as { id: string }
    expect(created.headers.get('Location')).toBe(`https://app.test/api/media-sources/${source.id}`)
    const readSource = await request(`/api/media-sources/${source.id}`, { cookie, env: cloudEnv })
    expect(readSource.status).toBe(200)
    expect(await readSource.json()).toMatchObject({ id: source.id, kind: 'tmdb' })

    const search = await request('/api/catalog/movies?q=Matrix', { cookie, env: cloudEnv })
    expect(search.status).toBe(200)
    expect(await search.json()).toMatchObject({ items: [expect.objectContaining({ id: 603, title: 'The Matrix' })] })
    const detail = await request('/api/catalog/movies/603', { cookie, env: cloudEnv })
    expect(detail.status).toBe(200)
    const tmdbReads = upstream.filter((url) => !url.endsWith('/api/mirrors/providers'))
    expect(tmdbReads.length).toBeGreaterThan(0)
    for (const url of tmdbReads) expect(url).toMatch(/^https:\/\/metadata-tmdb\.app\.test\/api\/mirrors\/tmdb\//)
    expect(tmdbReads.some((url) => url.includes('language=en-US'))).toBe(true)
  })

  it('reads music only through AirMeta and refuses legacy source configuration', async () => {
    const cookie = await setupAdmin()
    const cloudEnv = { AIRMETA_ORIGIN: 'https://metadata-music.app.test' }
    const releaseGroup = 'f5093c06-23e3-404f-aeaa-40f72885ee3a'
    const upstream: URL[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL) => {
        const url = new URL(input.toString())
        upstream.push(url)
        if (url.pathname === '/api/mirrors/providers') {
          return Response.json({
            items: ['tmdb', 'musicbrainz', 'deezer'].map((id) => ({
              id,
              basePath: `/api/mirrors/${id}`,
            })),
          })
        }
        if (['/api/music/artists', '/api/music/recordings'].includes(url.pathname)) {
          return Response.json({ items: [], degraded: false })
        }
        if (url.pathname === '/api/music/albums') {
          return Response.json({
            items: [
              {
                releaseGroup,
                title: 'Kind of Blue',
                names: [],
                aliases: [],
                disambiguation: null,
                artist: 'Miles Davis',
                artists: [],
                firstReleaseDate: '1959',
                thumbnailUrl: 'https://img.test/cover.jpg',
              },
            ],
            pagination: { page: 1, total: 1, totalPages: 1 },
            degraded: true,
          })
        }
        return new Response('not found', { status: 404 })
      }),
    )

    const created = await request('/api/media-sources', {
      method: 'POST',
      cookie,
      env: cloudEnv,
      body: JSON.stringify({ kind: 'musicbrainz', connection: 'direct', credentials: {}, options: {}, enabled: true }),
    })
    expect(created.status).toBe(422)
    for (const group of ['albums', 'artists', 'songs']) {
      const own = await request(`/api/catalog/${group}?q=Kind%20of%20Blue`, { cookie, env: cloudEnv })
      expect(own.status).toBe(200)
      expect(await own.json()).toMatchObject({ items: expect.any(Array) })
    }
    expect(upstream.map((url) => `${url.hostname}${url.pathname}`)).toEqual([
      'metadata-music.app.test/api/music/albums',
      'metadata-music.app.test/api/music/artists',
      'metadata-music.app.test/api/music/recordings',
    ])
  })

  it('reads Open Library works through AirMeta without consulting its list of mirrors', async () => {
    const cookie = await setupAdmin()
    const cloudEnv = { AIRMETA_ORIGIN: 'https://metadata-books.app.test' }
    const upstream: URL[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL) => {
        const url = new URL(input.toString())
        upstream.push(url)
        if (url.pathname === '/api/mirrors/providers') {
          return Response.json({ items: ['openlibrary'].map((id) => ({ id, basePath: `/api/mirrors/${id}` })) })
        }
        const work = bookWork({ work: 'OL45804W', requestedId: 'OL45804W', title: 'Fantastic Mr Fox', authors: [] })
        if (url.pathname === '/api/book/works') {
          return Response.json({ items: [work], pagination: { page: 1, pageSize: 20, total: 1, totalPages: 1 } })
        }
        if (url.pathname === '/api/book/works/OL45804W') return Response.json(work)
        return new Response('not found', { status: 404 })
      }),
    )

    const search = await request('/api/catalog/books?q=fantastic%20mr%20fox', { cookie, env: cloudEnv })
    expect(search.status).toBe(200)
    const book = await request('/api/catalog/books/openlibrary%3Awork%3AOL45804W', { cookie, env: cloudEnv })
    expect(book.status).toBe(200)

    const reads = upstream.filter((url) => url.pathname !== '/api/mirrors/providers')
    expect(reads.map((url) => url.origin)).toEqual(reads.map(() => 'https://metadata-books.app.test'))
    expect(reads.map((url) => url.pathname)).toEqual(['/api/book/works', '/api/book/works/OL45804W'])
  })
})
