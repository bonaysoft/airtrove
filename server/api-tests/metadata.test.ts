import { env } from 'cloudflare:test'
import { app } from '@server/app'
import type { CatalogKey } from '@server/modules/library'
import { resetMetadataCloudListings } from '@server/modules/metadata/gateways/metadata-cloud'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fileVideo, testLibrary } from './library-fixtures'
import { onePage } from './pagination'
import { seedProLicense } from './pro-license'
import { sessionCookie, sessionInsert } from './sessions'

beforeEach(seedProLicense)

afterEach(() => {
  vi.unstubAllGlobals()
  resetMetadataCloudListings()
})

const cloudEnv = {
  AIRMETA_ORIGIN: 'https://metadata.app.test',
  connectorCredentialsSecret: 'api-test-connector-credentials-secret-0123456789',
}

function request(path: string, init?: RequestInit & { cookie?: string }) {
  const headers = new Headers(init?.headers)
  if (init?.body && !headers.has('content-type')) headers.set('content-type', 'application/merge-patch+json')
  if (init?.cookie) headers.set('cookie', init.cookie)
  return app.fetch(new Request(`https://app.test${path}`, { ...init, headers }), {
    ...env,
    downloadResourceRefSecret: env.downloadResourceRefSecret || 'api-test-download-resource-ref-secret',
    ...cloudEnv,
  })
}

async function signIn(role: 'admin' | 'user'): Promise<string> {
  const id = `${role}-${crypto.randomUUID()}`
  const token = crypto.randomUUID()
  const now = Date.now()
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO users (id, name, email, role, disabled, created_at, updated_at)
       VALUES (?, ?, ?, ?, 0, ?, ?)`,
    ).bind(id, role, `${id}@app.test`, role, now, now),
    sessionInsert(env.DB, id, token),
  ])
  return await sessionCookie(token)
}

describe('Admin › Metadata', () => {
  it('lists AirMeta without per-platform sources and refuses the retired web novel add-ons', async () => {
    const cookie = await signIn('admin')
    const outgoing = vi.fn<typeof fetch>(async (url) => {
      expect(String(url)).toBe(`${cloudEnv.AIRMETA_ORIGIN}/api/mirrors/providers`)
      return Response.json({ items: ['tmdb', 'qidian', 'jjwxc', 'daosearch'].map((id) => ({ id })) })
    })
    vi.stubGlobal('fetch', outgoing)

    const listed = await request('/api/metadata/addons', { cookie })
    const { items } = (await listed.json()) as { items: { id: string }[] }
    expect(items).toContainEqual(expect.objectContaining({ id: 'airmeta', available: true, takesKey: false }))
    for (const id of ['daosearch', 'qidian', 'jjwxc']) {
      expect(items.map((item) => item.id)).not.toContain(id)
      const refused = await request(`/api/metadata/addons/${id}`, {
        method: 'PATCH',
        cookie,
        body: JSON.stringify({ enabled: true }),
      })
      expect(refused.status).toBe(422)
    }
  })

  it('keeps the extra sources and preferences, and only administrators reach them', async () => {
    const member = await signIn('user')
    expect((await request('/api/metadata/addons', { cookie: member })).status).toBe(403)

    const cookie = await signIn('admin')
    const listed = await request('/api/metadata/addons', { cookie })
    const off = { servedByAirMeta: false, keyHint: null, updatedAt: null, connection: null }
    const keyed = { takesKey: true, switchable: true, available: true, requiresKey: true }
    const unserved = {
      enabled: false,
      takesKey: false,
      switchable: false,
      available: false,
      requiresKey: false,
      ...off,
    }
    expect(await listed.json()).toEqual({
      items: [
        { id: 'airmeta', ...unserved },
        { id: 'omdb', enabled: false, ...keyed, ...off },
        { id: 'fanart', ...unserved, takesKey: true },
        { id: 'mdblist', enabled: false, ...keyed, ...off },
        {
          id: 'bangumi',
          enabled: false,
          takesKey: false,
          switchable: true,
          available: true,
          requiresKey: false,
          ...off,
          connection: 'direct',
        },
        { id: 'tvmaze', ...unserved },
        { id: 'anizip', ...unserved },
      ],
      pagination: onePage(7),
    })

    const refused = await request('/api/metadata/addons/omdb', {
      method: 'PATCH',
      cookie,
      body: JSON.stringify({ enabled: true }),
    })
    expect(refused.status).toBe(409)

    const saved = await request('/api/metadata/addons/omdb', {
      method: 'PATCH',
      cookie,
      body: JSON.stringify({ enabled: true, apiKey: 'omdb-key-1234' }),
    })
    expect(await saved.json()).toMatchObject({ id: 'omdb', enabled: true, keyHint: '1234', connection: 'direct' })
    const wrongType = await request('/api/metadata/addons/omdb', {
      method: 'PATCH',
      cookie,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ enabled: false }),
    })
    expect(wrongType.status).toBe(415)

    expect(await (await request('/api/metadata/preferences', { cookie })).json()).toEqual({
      language: null,
      localizedArtwork: true,
      refreshInterval: 'weekly',
      lastRefreshedAt: null,
      refreshRequestedAt: null,
    })
    const preferences = await request('/api/metadata/preferences', {
      method: 'PATCH',
      cookie,
      body: JSON.stringify({ language: 'en-US', refreshInterval: 'monthly' }),
    })
    expect(await preferences.json()).toMatchObject({ language: 'en-US', refreshInterval: 'monthly' })
    expect(
      (
        await request('/api/metadata/preferences', {
          method: 'PATCH',
          cookie,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ language: 'en-US' }),
        })
      ).status,
    ).toBe(415)

    const refreshed = await request('/api/metadata/refreshes', { method: 'POST', cookie })
    expect(refreshed.status).toBe(201)
    const run = (await refreshed.json()) as { id: string }
    expect(run).toMatchObject({ status: 'queued', trigger: 'manual' })
    const runPath = new URL(refreshed.headers.get('Location') as string).pathname
    expect(runPath).toBe(`/api/background-tasks/refresh-library-metadata/runs/${run.id}`)
    const readRun = await request(runPath, { cookie })
    expect(readRun.status).toBe(200)
    expect(await readRun.json()).toMatchObject({ id: run.id })
    expect(await (await request('/api/metadata/preferences', { cookie })).json()).toMatchObject({
      refreshRequestedAt: expect.any(String),
    })
  })

  it('reads samples through the current settings and shows titles in the display language [spec: languages/instance-display-language]', async () => {
    const cookie = await signIn('admin')
    const languages: string[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = new URL(input instanceof Request ? input.url : input.toString())
        if (url.pathname === '/api/mirrors/providers') return Response.json({ items: [{ id: 'tmdb' }] })
        if (url.pathname.startsWith('/api/mirrors/tmdb/genre/')) return Response.json({ genres: [] })
        if (url.pathname === '/api/mirrors/tmdb/movie/693134') {
          const language = url.searchParams.get('language') ?? ''
          languages.push(language)
          return Response.json({
            id: 693134,
            title: language === 'zh-CN' ? '沙丘2' : 'Dune: Part Two',
            original_title: 'Dune: Part Two',
            overview: language === 'zh-CN' ? '中文简介' : 'English overview',
            release_date: '2024-02-27',
            poster_path: '/p.jpg',
          })
        }
        if (url.hostname === 'www.omdbapi.com') return Response.json({ Response: 'False', Error: 'Invalid API key!' })
        return new Response('unexpected', { status: 404 })
      }),
    )

    const sample = await request('/api/metadata/samples/tmdb', { cookie })
    expect(await sample.json()).toMatchObject({ ok: true, title: 'Dune: Part Two', connection: 'proxy' })

    await request('/api/metadata/addons/omdb', {
      method: 'PATCH',
      cookie,
      body: JSON.stringify({ apiKey: 'bad-key' }),
    })
    expect(await (await request('/api/metadata/samples/omdb', { cookie })).json()).toMatchObject({
      ok: false,
      message: 'OMDb: Invalid API key!',
    })

    const before = await request('/api/catalog/movies/693134?language=zh-CN', { cookie })
    expect(await before.json()).toMatchObject({ title: '沙丘2', overview: '中文简介' })
    await request('/api/metadata/preferences', { method: 'PATCH', cookie, body: JSON.stringify({ language: 'en-US' }) })
    const after = await request('/api/catalog/movies/693134?language=zh-CN', { cookie })
    expect(await after.json()).toMatchObject({ title: 'Dune: Part Two', overview: 'English overview' })
    expect(languages).toContain('zh-CN')
    expect(languages.at(-1)).toBe('en-US')

    const own = await request('/api/account/metadata-preferences', {
      method: 'PUT',
      cookie,
      body: JSON.stringify({ language: 'zh-CN' }),
    })
    expect(await own.json()).toEqual({ language: 'zh-CN' })
    const mine = await request('/api/catalog/movies/693134?language=en-US', { cookie })
    expect(await mine.json()).toMatchObject({ title: '沙丘2', overview: '中文简介' })
    await request('/api/account/metadata-preferences', {
      method: 'PUT',
      cookie,
      body: JSON.stringify({ language: null }),
    })
    expect(await (await request('/api/account/metadata-preferences', { cookie })).json()).toEqual({ language: null })
    const instance = await request('/api/catalog/movies/693134?language=zh-CN', { cookie })
    expect(await instance.json()).toMatchObject({ title: 'Dune: Part Two' })
  })

  it('adds enabled OMDb and MDBList scores and a fanart.tv logo to a title [spec: metadata/scores-and-logos]', async () => {
    const cookie = await signIn('admin')
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = new URL(input instanceof Request ? input.url : input.toString())
        if (url.pathname === '/api/mirrors/providers') return Response.json({ items: [{ id: 'tmdb' }] })
        if (url.pathname.startsWith('/api/mirrors/tmdb/genre/')) return Response.json({ genres: [] })
        if (url.pathname === '/api/mirrors/tmdb/movie/693134') {
          return Response.json({
            id: 693134,
            title: 'Dune: Part Two',
            original_title: 'Dune: Part Two',
            release_date: '2024-02-27',
            external_ids: { imdb_id: 'tt15239678' },
            images: { logos: [] },
          })
        }
        if (url.hostname === 'www.omdbapi.com') {
          return Response.json({
            Response: 'True',
            Title: 'Dune: Part Two',
            Ratings: [
              { Source: 'Internet Movie Database', Value: '8.5/10' },
              { Source: 'Rotten Tomatoes', Value: '92%' },
              { Source: 'Metacritic', Value: '79/100' },
            ],
          })
        }
        if (url.hostname === 'api.mdblist.com' && url.pathname === '/imdb/movie/tt15239678') {
          return Response.json({
            title: 'Dune: Part Two',
            ratings: [
              { source: 'imdb', value: 8.5 },
              { source: 'letterboxd', value: 4.4 },
              { source: 'trakt', value: 86 },
            ],
          })
        }
        if (url.hostname === 'webservice.fanart.tv') {
          return Response.json({ hdmovielogo: [{ url: 'https://assets.fanart.tv/dune.png', lang: 'en', likes: '4' }] })
        }
        return new Response('unexpected', { status: 404 })
      }),
    )

    const plain = await (await request('/api/catalog/movies/693134', { cookie })).json()
    expect(plain).toMatchObject({ logoUrl: null })
    expect(plain).not.toHaveProperty('externalRatings')
    const plainExtras = await (await request('/api/catalog/movies/693134/extras', { cookie })).json()
    expect(plainExtras).toEqual({ collection: null, directorFilms: [], externalRatings: [] })

    for (const [id, apiKey] of [
      ['omdb', 'omdb-key'],
      ['fanart', 'fanart-key'],
      ['mdblist', 'mdblist-key'],
    ]) {
      const saved = await request(`/api/metadata/addons/${id}`, {
        method: 'PATCH',
        cookie,
        body: JSON.stringify({ enabled: true, apiKey }),
      })
      expect(saved.status).toBe(200)
    }
    const coreAfter = await (await request('/api/catalog/movies/693134', { cookie })).json()
    expect(coreAfter).toMatchObject({ logoUrl: null })
    expect(coreAfter).not.toHaveProperty('externalRatings')
    const enriched = await (await request('/api/catalog/movies/693134/extras', { cookie })).json()
    expect(enriched).toMatchObject({
      logoUrl: 'https://assets.fanart.tv/dune.png',
      externalRatings: [
        { source: 'imdb', value: '8.5/10' },
        { source: 'rottenTomatoes', value: '92%' },
        { source: 'metacritic', value: '79/100' },
        { source: 'letterboxd', value: '4.4/5' },
        { source: 'trakt', value: '86%' },
      ],
    })
  })

  it('lists airing series as stale after a day and the rest after the interval', async () => {
    const storageId = crypto.randomUUID()
    const now = Date.now()
    await env.DB.prepare(
      `INSERT INTO storages (id, name, kind, endpoint, bucket, credentials_encrypted, is_default, created_at, updated_at)
       VALUES (?, 'Refresh', 's3', 'https://s3.test', 'media', 'encrypted', 0, ?, ?)`,
    )
      .bind(storageId, now, now)
      .run()
    const day = 24 * 60 * 60 * 1000
    const written = Date.parse('2026-11-30T00:00:00.000Z')
    for (const [tmdbId, status] of [
      [9101, 'Continuing'],
      [9102, 'Ended'],
    ] as const) {
      await fileVideo({
        storageId,
        tmdbId,
        mediaType: 'series',
        season: 1,
        episode: 1,
        fileName: 'e.mkv',
        card: { status },
      })
    }
    await env.DB.prepare('UPDATE jf_media_items SET refreshed_at = ?').bind(written).run()

    const { itemCards } = testLibrary()
    const ours = (list: { key: CatalogKey }[]) =>
      list
        .map(({ key }) =>
          key.type === 'Episode' ? `e${key.series.externalId}` : key.type === 'Series' ? `s${key.externalId}` : null,
        )
        .filter((id) => id?.endsWith('9101') || id?.endsWith('9102'))
        .sort()
    const stale = await itemCards.listDue({ before: written - 28 * day, dailyBefore: written + day }, 40)
    expect(ours(stale)).toEqual(['e9101', 's9101'])
    const all = await itemCards.listDue({ before: written + day, dailyBefore: written + day }, 40)
    expect(ours(all)).toEqual(['e9101', 'e9102', 's9101', 's9102'])
  })

  it('refreshes legacy-id books ahead of already-keyed items with no refresh timestamp', async () => {
    const { itemCards, libraryCatalog } = testLibrary()
    const [movieId] = await libraryCatalog.describe({
      collection: 'movies',
      items: [{ key: { type: 'Movie', provider: 'tmdb-movie', externalId: '9103' }, card: { title: 'Ahead' } }],
    })
    const [legacyBookId] = await libraryCatalog.describe({
      collection: 'books',
      items: [{ key: { type: 'Book', provider: 'douban-book', externalId: '35947257' }, card: { title: '乡村教师' } }],
    })
    await env.DB.prepare('UPDATE jf_media_items SET refreshed_at = NULL WHERE id IN (?, ?)')
      .bind(movieId, legacyBookId)
      .run()

    const now = Date.now()
    const first = await itemCards.listDue({ before: now, dailyBefore: now }, 1)
    expect(first.map((item) => item.itemId)).toEqual([legacyBookId])

    await libraryCatalog.addExternalIds(legacyBookId as string, [
      { provider: 'airmeta-book', externalId: '01a27b62-2861-7b2e-8a1a-56b8e800b5bc' },
    ])
    const afterUpgrade = await itemCards.listDue({ before: now, dailyBefore: now }, 10)
    expect(afterUpgrade.map((item) => item.itemId)).toContain(movieId)
  })
})

describe('Admin › Metadata › Subtitles', () => {
  it('keeps the subtitle rules, sources and translation settings, for administrators only', async () => {
    const member = await signIn('user')
    expect((await request('/api/metadata/subtitles/preferences', { cookie: member })).status).toBe(403)
    expect((await request('/api/metadata/subtitles/coverage', { cookie: member })).status).toBe(403)

    const cookie = await signIn('admin')
    const signIns = vi.fn<typeof fetch>(async (_url, init) => {
      const { username } = JSON.parse(String(init?.body ?? '{}')) as { username?: string }
      return username === 'someone-else'
        ? Response.json({ message: 'Invalid API key' }, { status: 403 })
        : Response.json({ token: 'jwt' })
    })
    vi.stubGlobal('fetch', signIns)
    const defaults = await request('/api/metadata/subtitles/preferences', { cookie })
    await expect(defaults.json()).resolves.toEqual({
      primaryLanguage: 'zh-Hans',
      fallbackLanguage: 'zh-Hant',
      extraLanguage: 'en',
      preferBilingual: true,
      embeddedCounts: true,
      retryInterval: 'daily',
      retryDays: 30,
      autoSync: true,
      translation: { enabled: false, baseUrl: null, model: 'gpt-4o-mini', keyHint: null },
    })

    const refused = await request('/api/metadata/subtitles/preferences', {
      method: 'PATCH',
      cookie,
      body: JSON.stringify({ translation: { enabled: true } }),
    })
    expect(refused.status).toBe(409)
    expect(
      (
        await request('/api/metadata/subtitles/preferences', {
          method: 'PATCH',
          cookie,
          body: JSON.stringify({ retryDays: 12 }),
        })
      ).status,
    ).toBe(422)

    const saved = await request('/api/metadata/subtitles/preferences', {
      method: 'PATCH',
      cookie,
      body: JSON.stringify({
        retryInterval: 'weekly',
        retryDays: 90,
        translation: { enabled: true, baseUrl: 'https://llm.app.test/v1', apiKey: 'sk-test-9876' },
      }),
    })
    expect(saved.status).toBe(200)
    const body = await saved.json()
    expect(body).toMatchObject({
      retryInterval: 'weekly',
      retryDays: 90,
      translation: { enabled: true, baseUrl: 'https://llm.app.test/v1', keyHint: '9876' },
    })
    expect(JSON.stringify(body)).not.toContain('sk-test')
    const stored = await env.DB.prepare(
      "SELECT value, value_encrypted FROM site_settings WHERE key = 'subtitle_translation_key'",
    ).first<{ value: string | null; value_encrypted: string | null }>()
    expect(stored?.value).toBeNull()
    expect(stored?.value_encrypted).toMatch(/^v1\./u)
    expect(stored?.value_encrypted).not.toContain('sk-test')

    const sources = await request('/api/metadata/subtitles/sources', { cookie })
    expect(((await sources.json()) as { items: Array<{ id: string; enabled: boolean }> }).items).toEqual([
      expect.objectContaining({ id: 'assrt', enabled: false, configured: false }),
      expect.objectContaining({ id: 'opensubtitles', enabled: false, configured: false }),
    ])
    const noAccount = await request('/api/metadata/subtitles/sources/opensubtitles', {
      method: 'PATCH',
      cookie,
      body: JSON.stringify({ enabled: true, apiKey: 'os-key' }),
    })
    expect(noAccount.status).toBe(409)
    const withAccount = await request('/api/metadata/subtitles/sources/opensubtitles', {
      method: 'PATCH',
      cookie,
      body: JSON.stringify({ enabled: true, apiKey: 'os-key', username: 'me', password: 'pw' }),
    })
    await expect(withAccount.json()).resolves.toMatchObject({ enabled: true, configured: true, username: 'me' })
    expect(String(signIns.mock.calls[0]?.[0])).toBe('https://api.opensubtitles.com/api/v1/login')
    const refusedAccount = await request('/api/metadata/subtitles/sources/opensubtitles', {
      method: 'PATCH',
      cookie,
      body: JSON.stringify({ apiKey: 'other-key', username: 'someone-else', password: 'pw' }),
    })
    expect(refusedAccount.status).toBe(422)
    const kept = await request('/api/metadata/subtitles/sources', { cookie })
    await expect(kept.json()).resolves.toMatchObject({
      items: expect.arrayContaining([
        expect.objectContaining({ id: 'opensubtitles', configured: true, username: 'me' }),
      ]),
    })

    const missing = await request('/api/metadata/subtitles/missing?pageSize=5', { cookie })
    expect(missing.status).toBe(200)
    await expect(missing.json()).resolves.toMatchObject({ pagination: { page: 1, pageSize: 5 } })
    const again = await request('/api/metadata/subtitles/searches', { method: 'POST', cookie })
    expect(again.status).toBe(201)
    const run = (await again.json()) as { id: string }
    const runPath = new URL(again.headers.get('Location') as string).pathname
    expect(runPath).toBe(`/api/background-tasks/search-subtitles/runs/${run.id}`)
    const readRun = await request(runPath, { cookie })
    expect(readRun.status).toBe(200)
    expect(await readRun.json()).toMatchObject({ id: run.id, trigger: 'manual' })
  })

  it('lists the subtitles a release keeps in a subfolder [spec: subtitles/release-subfolder]', async () => {
    const cookie = await signIn('admin')
    await storeSubtitleStorage()
    const library = testLibrary()
    for (const name of ['English.srt', 'Simplified.chi.srt']) {
      const key = `movies/Arrival (2016)/Subs/${name}`
      await library.libraryCatalog.fileSubtitle({ storageId: 'subtitle-storage', key, path: key, name, sizeBytes: 12 })
    }
    const file = await fileVideo({
      storageId: 'subtitle-storage',
      tmdbId: 329865,
      mediaType: 'movie',
      fileName: 'Arrival (2016).mp4',
      objectKey: 'movies/Arrival (2016)/Arrival (2016).mp4',
    })

    const listed = await request(`/api/media-files/${file.id}/subtitles`, { cookie })
    expect(listed.status).toBe(200)
    const { items } = (await listed.json()) as {
      items: Array<{ language: string; label: string; links: { vtt: string } }>
    }
    expect(items.map(({ language, label }) => `${language} ${label}`).sort()).toEqual(['chi 简体中文', 'eng English'])
    for (const item of items) expect(item.links.vtt).toMatch(/^https:\/\/app\.test\/api\/subtitles\/.+\/vtt$/u)
  })

  it('counts the Chinese subtitles the library already holds [spec: subtitles/coverage-counts]', async () => {
    const cookie = await signIn('admin')
    await storeSubtitleStorage()
    const key = 'movies/Arrival (2016)/Subs/Simplified.chi.srt'
    await testLibrary().libraryCatalog.fileSubtitle({
      storageId: 'subtitle-storage',
      key,
      path: key,
      name: 'Simplified.chi.srt',
      sizeBytes: 12,
    })
    for (const [tmdbId, fileName, objectKey] of [
      [329865, 'Arrival (2016).mp4', 'movies/Arrival (2016)/Arrival (2016).mp4'],
      [27205, 'Inception (2010).mp4', 'movies/Inception (2010)/Inception (2010).mp4'],
    ] as const) {
      await fileVideo({ storageId: 'subtitle-storage', tmdbId, mediaType: 'movie', fileName, objectKey })
    }

    const coverage = await request('/api/metadata/subtitles/coverage', { cookie })
    await expect(coverage.json()).resolves.toMatchObject({
      total: 2,
      withChinese: 1,
      external: 1,
      embedded: 0,
      missing: 1,
    })
    const missing = await request('/api/metadata/subtitles/missing', { cookie })
    const { items } = (await missing.json()) as { items: Array<{ tmdbId: number }> }
    expect(items.map((item) => item.tmdbId)).toEqual([27205])
  })
})

async function storeSubtitleStorage(): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO storages (id, name, kind, endpoint, bucket, credentials_encrypted, created_at, updated_at)
     VALUES ('subtitle-storage', 'Subtitles', 's3', 'https://s3.test', 'media', 'encrypted', 1, 1)`,
  ).run()
}
