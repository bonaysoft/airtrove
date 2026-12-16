import { env } from 'cloudflare:test'
import { app } from '@server/app'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { onePage } from './pagination'
import { sessionCookie, sessionInsert } from './sessions'
import { addTmdbSource } from './tmdb-source'

afterEach(() => vi.unstubAllGlobals())

function request(path: string, init?: RequestInit & { cookie?: string }) {
  const headers = new Headers(init?.headers)
  if (init?.body && !headers.has('content-type')) headers.set('content-type', 'application/json')
  if (init?.cookie) headers.set('cookie', init.cookie)
  return app.fetch(new Request(`https://app.test${path}`, { ...init, headers }), {
    ...env,
    downloadResourceRefSecret: env.downloadResourceRefSecret || 'api-test-download-resource-ref-secret',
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

describe('external identity boundary', () => {
  it('rejects api access without a local application session [spec: auth/api-requires-session]', async () => {
    expect((await request('/api/library/states')).status).toBe(401)
  })

  it('does not require a version header on public resources', async () => {
    for (const path of ['/api', '/api/health', '/api/openapi.json']) {
      const response = await request(path)
      expect(response.status).toBe(200)
      expect(response.headers.has('API-Version')).toBe(false)
    }
  })
})

describe('library resources', () => {
  it('saves, watches, un-watches, and deletes a resource end to end', async () => {
    const cookie = await setupAdmin()
    const resource = { mediaKey: 'tmdb:movie:550', kind: 'movie' }
    await addTmdbSource()
    vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
      const url = new URL(input instanceof Request ? input.url : input)
      if (url.pathname === '/3/movie/550')
        return Response.json({ id: 550, title: 'Fight Club', release_date: '1999-10-15' })
      return new Response('not found', { status: 404 })
    })

    const saved = await request(`/api/library/items/${encodeURIComponent(resource.mediaKey)}`, {
      method: 'PUT',
      cookie,
      body: JSON.stringify({ status: 'saved' }),
    })
    expect(saved.status).toBe(200)
    expect(await saved.json()).toMatchObject({ mediaKey: 'tmdb:movie:550', id: 550, kind: 'movie' })

    const watched = await request(`/api/library/items/${encodeURIComponent(resource.mediaKey)}`, {
      method: 'PUT',
      cookie,
      body: JSON.stringify({ status: 'watched' }),
    })
    const watchedItem = (await watched.json()) as { watchedAt: string | null }
    expect(watchedItem.watchedAt).not.toBeNull()

    const states = (await (await request('/api/library/states', { cookie })).json()) as {
      items: Array<{ mediaKey: string }>
    }
    expect(states.items.map((item) => item.mediaKey)).toEqual(['tmdb:movie:550'])
    const paged = await request('/api/library/states?page=2&pageSize=1', { cookie })
    expect(await paged.json()).toEqual({
      items: [],
      pagination: { page: 2, pageSize: 1, totalItems: 1, totalPages: 1 },
    })
    expect(paged.headers.get('Link')).toContain('page=1&pageSize=1>; rel="prev"')
    expect((await request('/api/library/states?pageSize=501', { cookie })).status).toBe(422)

    const deleted = await request(`/api/library/items/${encodeURIComponent('tmdb:movie:550')}`, {
      method: 'DELETE',
      cookie,
    })
    expect(deleted.status).toBe(204)

    const after = (await (await request('/api/library/states', { cookie })).json()) as { items: unknown[] }
    expect(after.items).toEqual([])
  })

  it('saves a book with the card its page showed while the source is away, kept on its item', async () => {
    const cookie = await setupAdmin()
    const mediaKey = 'airmeta:book:ol-OL17267881W'
    const path = `/api/library/items/${encodeURIComponent(mediaKey)}`
    vi.stubGlobal('fetch', async () => new Response('unavailable', { status: 503 }))
    const save = (title: string) =>
      request(path, {
        method: 'PUT',
        cookie,
        body: JSON.stringify({ readingPreview: { title, coverUrl: 'https://covers.test/book.jpg' } }),
      })
    const first = await save('Original saved title')
    expect(first.status).toBe(200)
    expect(await first.json()).toMatchObject({
      readingCard: { kind: 'book', title: 'Original saved title', coverUrl: 'https://covers.test/book.jpg' },
    })
    expect((await request(path, { method: 'DELETE', cookie })).status).toBe(204)
    const again = await save('Another page title')
    expect(await again.json()).toMatchObject({ readingCard: { title: 'Original saved title' } })
    const states = await request('/api/library/states', { cookie })
    expect(await states.json()).toMatchObject({ items: [{ readingCard: { title: 'Original saved title' } }] })
    const refreshedAt = await env.DB.prepare(
      `SELECT refreshed_at FROM jf_media_items WHERE type = 'Book' AND title = 'Original saved title'`,
    ).first<{ refreshed_at: number | null }>()
    expect(refreshedAt).toEqual({ refreshed_at: null })
  })

  it('rejects a media key that is not a library resource identity', async () => {
    const cookie = await setupAdmin()
    const response = await request('/api/library/items/not-a-media-key', {
      method: 'DELETE',
      cookie,
    })
    expect(response.status).toBe(422)
  })

  it('serves the book/music library kinds without a TMDB source [spec: library/music-and-books-without-tmdb]', async () => {
    const cookie = await setupAdmin()
    const response = await request('/api/library/items?kind=book', { cookie })
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ items: [], pagination: { totalItems: 0 } })
  })
})

describe('admin-managed connectors', () => {
  it('creates and reads an owned connector sync job resource', async () => {
    const cookie = await setupAdmin()
    await env.DB.prepare(
      `INSERT INTO connectors
        (id, user_id, kind, external_account_id, display_name, created_at, updated_at)
       VALUES ('connector-1', 'admin-user', 'douban', 'profile-1', 'Profile 1', 1785801600000, 1785801600000)`,
    ).run()

    const noIdempotencyKey = await request('/api/connector-sync-jobs', {
      method: 'POST',
      cookie,
      body: JSON.stringify({ connectorId: 'connector-1' }),
    })
    expect(noIdempotencyKey.status).toBe(400)
    expect(noIdempotencyKey.headers.get('content-type')).toContain('application/problem+json')

    const created = await request('/api/connector-sync-jobs', {
      method: 'POST',
      cookie,
      headers: { 'Idempotency-Key': 'connector-sync-1' },
      body: JSON.stringify({ connectorId: 'connector-1' }),
    })
    expect(created.status).toBe(201)
    const job = (await created.json()) as { id: string; connectorId: string; status: string }
    expect(job).toMatchObject({ connectorId: 'connector-1', status: 'queued' })
    expect(created.headers.get('location')).toBe(`https://app.test/api/connector-sync-jobs/${job.id}`)

    const fetched = await request(`/api/connector-sync-jobs/${job.id}`, { cookie })
    expect(fetched.status).toBe(200)
    expect(await fetched.json()).toMatchObject({ id: job.id, status: 'queued' })
    expect(
      await env.DB.prepare(
        `SELECT requested_by_user_id AS user_id, json_extract(payload, '$.connectorId') AS connector_id, status
         FROM jobs WHERE id = ? AND kind = 'subscription_check'`,
      )
        .bind(job.id)
        .first(),
    ).toEqual({ user_id: 'admin-user', connector_id: 'connector-1', status: 'queued' })

    const retried = await request('/api/connector-sync-jobs', {
      method: 'POST',
      cookie,
      headers: { 'Idempotency-Key': 'connector-sync-1' },
      body: JSON.stringify({ connectorId: 'connector-1' }),
    })
    expect(await retried.json()).toMatchObject({ id: job.id })
    expect(
      await env.DB.prepare(
        "SELECT COUNT(*) AS total FROM jobs WHERE kind = 'subscription_check' AND requested_by_user_id = ?",
      )
        .bind('admin-user')
        .first(),
    ).toEqual({ total: 1 })

    await env.DB.prepare(
      `INSERT INTO connectors
        (id, user_id, kind, external_account_id, display_name, created_at, updated_at)
       VALUES ('connector-2', 'admin-user', 'netease', 'profile-2', 'Profile 2', 1785801600000, 1785801600000)`,
    ).run()
    const conflict = await request('/api/connector-sync-jobs', {
      method: 'POST',
      cookie,
      headers: { 'Idempotency-Key': 'connector-sync-1' },
      body: JSON.stringify({ connectorId: 'connector-2' }),
    })
    expect(conflict.status).toBe(409)
    const missing = await request('/api/connector-sync-jobs', {
      method: 'POST',
      cookie,
      headers: { 'Idempotency-Key': 'connector-sync-missing' },
      body: JSON.stringify({ connectorId: 'missing' }),
    })
    expect(missing.status).toBe(404)

    const otherToken = crypto.randomUUID()
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO users
          (id, name, role, disabled, created_at, updated_at)
         VALUES ('other-user', 'Other', 'user', 0, ?, ?)`,
      ).bind(Date.now(), Date.now()),
      sessionInsert(env.DB, 'other-user', otherToken),
    ])
    const crossOwner = await request(`/api/connector-sync-jobs/${job.id}`, {
      cookie: await sessionCookie(otherToken),
    })
    expect(crossOwner.status).toBe(404)
    expect(crossOwner.headers.get('content-type')).toContain('application/problem+json')
  })

  it('runs the media source crud lifecycle [spec: metadata/credentials-hidden]', async () => {
    const cookie = await setupAdmin()
    const input = {
      description: 'TMDB main',
      kind: 'tmdb',
      credentials: { apiKey: 'tmdb-key' },
      options: { language: 'en-US' },
      enabled: true,
    }

    const created = await request('/api/media-sources', { method: 'POST', cookie, body: JSON.stringify(input) })
    expect(created.status).toBe(201)
    const item = (await created.json()) as { id: string } & Record<string, unknown>
    expect(item).toMatchObject({ kind: 'tmdb', enabled: true, healthStatus: 'unknown' })
    expect(item).not.toHaveProperty('credentials')

    const details = await request(`/api/media-sources/${item.id}`, { cookie })
    expect(await details.json()).toMatchObject({ credentials: { apiKey: 'tmdb-key' } })

    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(null, { status: 401 })),
    )
    const health = await request(`/api/media-sources/${item.id}/health`, { cookie })
    expect(health.status).toBe(200)
    expect(await health.json()).toMatchObject({ status: 'offline', checkedAt: expect.any(String) })

    const updated = await request(`/api/media-sources/${item.id}`, {
      method: 'PATCH',
      cookie,
      headers: { 'Content-Type': 'application/merge-patch+json' },
      body: JSON.stringify({ enabled: false }),
    })
    expect(await updated.json()).toMatchObject({ enabled: false })
    const deleted = await request(`/api/media-sources/${item.id}`, {
      method: 'DELETE',
      cookie,
    })
    expect(deleted.status).toBe(204)
    expect((await request(`/api/media-sources/${item.id}`, { cookie })).status).toBe(404)
  })

  it('lets an administrator add only the Airtrove downloader and issues it a join code', async () => {
    const cookie = await setupAdmin()
    for (const kind of ['qbittorrent', 'transmission', 'aria2', 'zpan', 'hosted']) {
      const refused = await request('/api/downloaders', {
        method: 'POST',
        cookie,
        body: JSON.stringify({ kind, endpoint: 'http://127.0.0.1:8080', credentials: {}, options: {}, enabled: true }),
      })
      expect({ kind, status: refused.status }).toEqual({ kind, status: 422 })
    }

    const created = await request('/api/downloaders', {
      method: 'POST',
      cookie,
      body: JSON.stringify({
        description: 'Home agent',
        kind: 'agent',
        credentials: {},
        options: {},
        enabled: true,
      }),
    })
    expect(created.status).toBe(201)
    const downloader = (await created.json()) as { id: string; kind: string }
    expect(downloader.kind).toBe('agent')

    const issued = await request(`/api/downloaders/${downloader.id}/join-codes`, { method: 'POST', cookie })
    expect(issued.status).toBe(201)
    expect(await issued.json()).toMatchObject({
      joinCode: expect.stringMatching(/^akj_/u),
      instanceUrl: 'https://app.test',
    })

    const list = (await (await request('/api/downloaders', { cookie })).json()) as { items: Array<{ kind: string }> }
    expect(list.items.map((item) => item.kind)).toEqual(['agent'])
  })

  it('runs the downloader crud lifecycle as an administrator', async () => {
    const cookie = await setupAdmin()
    const input = {
      description: 'My agent',
      kind: 'agent',
      credentials: {},
      options: { targetFolder: '/media' },
      enabled: true,
    }

    const created = await request('/api/downloaders', { method: 'POST', cookie, body: JSON.stringify(input) })
    expect(created.status).toBe(201)
    const item = (await created.json()) as { id: string }

    const list = (await (await request('/api/downloaders', { cookie })).json()) as { items: Array<{ id: string }> }
    expect(list.items.map((entry) => entry.id)).toEqual([item.id])

    const deleted = await request(`/api/downloaders/${item.id}`, {
      method: 'DELETE',
      cookie,
    })
    expect(deleted.status).toBe(204)
  })

  it('lets only administrators see and change music sources', async () => {
    const cookie = await setupAdmin()
    expect(await (await request('/api/music-sources', { cookie })).json()).toEqual({
      items: [],
      pagination: onePage(0),
    })
    expect(await (await request('/api/music-source-platforms', { cookie })).json()).toEqual({
      items: [
        { platform: 'netease', authModes: ['qr', 'sms'] },
        { platform: 'qqmusic', authModes: ['qr'] },
        { platform: 'kugou', authModes: ['qr'] },
        { platform: 'kuwo', authModes: ['qr'] },
      ],
      pagination: onePage(4),
    })
    const missing = await request('/api/music-sources/0190a5e0-0000-7000-8000-000000000000', {
      method: 'PATCH',
      cookie,
      headers: { 'Content-Type': 'application/merge-patch+json' },
      body: JSON.stringify({ enabled: false }),
    })
    expect(missing.status).toBe(404)
    expect(missing.headers.get('content-type')).toContain('application/problem+json')

    await env.DB.prepare("UPDATE users SET role = 'user'").run()
    const refused = [
      await request('/api/music-sources', { cookie }),
      await request('/api/music-source-platforms', { cookie }),
      await request('/api/music-sources/any', {
        method: 'PATCH',
        cookie,
        headers: { 'Content-Type': 'application/merge-patch+json' },
        body: JSON.stringify({ enabled: false }),
      }),
      await request('/api/music-sources/any', { method: 'DELETE', cookie }),
      await request('/api/music-sources/any/health', { cookie }),
      await request('/api/music-source-sign-ins', {
        method: 'POST',
        cookie,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ platform: 'netease', method: 'qr', input: {} }),
      }),
      await request('/api/music-source-sign-ins/any', { cookie }),
    ]
    expect(refused.map((response) => response.status)).toEqual([403, 403, 403, 403, 403, 403, 403])
  })

  it('keeps the proxy of a music source sealed and shows administrators only its address [spec: music/get/qq-music-source]', async () => {
    const cookie = await setupAdmin()
    const id = '0190a5e0-0000-7000-8000-0000000000aa'
    await env.DB.prepare(
      `INSERT INTO music_sources (id, platform, external_account_id, credentials_encrypted, created_at, updated_at)
       VALUES (?, 'qqmusic', '1234', 'v1.sealed', 1, 1)`,
    )
      .bind(id)
      .run()
    const proxy = (init?: RequestInit) => request(`/api/music-sources/${id}/proxy`, { cookie, ...init })
    const put = (url: string) => proxy({ method: 'PUT', body: JSON.stringify({ url }) })

    expect(await (await proxy()).json()).toEqual({ supported: true, url: null, authenticated: false })
    expect((await put('https://proxy.example')).status).toBe(422)
    const saved = await put('socks5://listener:secret@203.0.113.9:1080')
    expect(await saved.json()).toEqual({ supported: true, url: 'socks5://203.0.113.9:1080', authenticated: true })
    const stored = await env.DB.prepare(
      "SELECT value, value_encrypted FROM site_settings WHERE key = 'music_source_proxies'",
    ).first<{ value: string | null; value_encrypted: string | null }>()
    expect(stored?.value).toBeNull()
    expect(stored?.value_encrypted).toMatch(/^v1\./u)
    expect(stored?.value_encrypted).not.toContain('secret')
    expect(await (await proxy()).json()).toMatchObject({ url: 'socks5://203.0.113.9:1080' })
    expect((await proxy({ method: 'DELETE' })).status).toBe(204)
    expect(await (await proxy()).json()).toEqual({ supported: true, url: null, authenticated: false })

    await env.DB.prepare("UPDATE users SET role = 'user'").run()
    const refused = [await proxy(), await put('http://203.0.113.9:8080'), await proxy({ method: 'DELETE' })]
    expect(refused.map((response) => response.status)).toEqual([403, 403, 403])
  })

  it('hides admin routes from non-admin users [spec: auth/admin-only]', async () => {
    const cookie = await setupAdmin()
    const enabledKnaben = await request('/api/indexers', {
      method: 'POST',
      cookie,
      body: JSON.stringify({
        kind: 'knaben',
        endpoint: 'https://knaben.test/v1',
        enabled: true,
        credentials: {},
        options: {},
      }),
    })
    expect(enabledKnaben.status).toBe(201)
    await env.DB.prepare("UPDATE users SET role = 'user'").run()

    expect((await request('/api/media-sources', { cookie })).status).toBe(403)
    expect((await request('/api/indexers', { cookie })).status).toBe(403)
    expect((await request('/api/music-sources', { cookie })).status).toBe(403)
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json({ hits: [] })),
    )
    const search = await request('/api/torrents?mediaKey=tmdb%3Amovie%3A438631&q=dune', { cookie })
    expect(search.status).toBe(200)
    expect(await search.json()).toMatchObject({ items: [] })
  })
})
