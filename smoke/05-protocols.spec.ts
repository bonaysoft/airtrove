import { jellyfinClient, jellyfinSignIn } from '../e2e/support/jellyfin'
import { fixtures } from './fixtures'
import { expect, expectStatus, read, records, test } from './support'

test('5 · Jellyfin sign-in, libraries, item and range stream', async ({ page, playwright, baseURL, signedIn }) => {
  const api = page.request
  const label = 'Airtrove production smoke / Jellyfin'
  const client = jellyfinClient(`airtrove-smoke-${crypto.randomUUID()}`)
  const jellyfin = await playwright.request.newContext({
    baseURL,
    userAgent: await page.evaluate(() => navigator.userAgent),
    timeout: 15_000,
  })
  const clean = async () => {
    for await (const { id, name } of records<{ id: string; name: string }>(api, '/api/app-passwords')) {
      if (name === label)
        await expectStatus(api.delete(`/api/app-passwords/${id}`), 'Revoke smoke app password', 204, 404)
    }
  }
  try {
    await clean()
    const created = await expectStatus(
      api.post('/api/app-passwords', { data: { name: label } }),
      'Create app password',
      201,
    )
    const { password } = (await created.json()) as { password: string }
    const { AccessToken, User } = await read<{ AccessToken: string; User: { Id: string } }>(
      jellyfinSignIn(jellyfin, client, signedIn.user.name, password),
      'Jellyfin sign-in',
    )
    const headers = { 'X-Emby-Authorization': `${client}, Token="${AccessToken}"` }
    const views = await read<{ Items: Array<{ Id: string; CollectionType: string }> }>(
      jellyfin.get(`/jellyfin/Users/${User.Id}/Views`, { headers }),
      'List Jellyfin libraries',
    )
    const movies = views.Items.find(({ CollectionType }) => CollectionType === 'movies')
    expect(!!movies, 'Jellyfin exposes the Movies library').toBe(true)
    const item = await read<{ Id: string; Type: string; ProviderIds: { Tmdb: string } }>(
      jellyfin.get(`/jellyfin/Users/${User.Id}/Items/${fixtures.film.itemId}`, { headers }),
      'Open held film in Jellyfin',
    )
    expect(item).toMatchObject({
      Id: fixtures.film.itemId,
      Type: 'Movie',
      ProviderIds: { Tmdb: String(fixtures.film.tmdbId) },
    })

    const stream = await expectStatus(
      jellyfin.get(`/jellyfin/Videos/${item.Id}/stream.mp4?static=true`, {
        headers: { ...headers, Range: 'bytes=0-63' },
        maxRedirects: 0,
      }),
      'Read Jellyfin bytes 0–63',
      206,
      302,
      307,
    )
    const bytes =
      stream.status() === 206
        ? stream
        : await expectStatus(
            jellyfin.get(new URL(stream.headers().location, baseURL).toString(), { headers: { Range: 'bytes=0-63' } }),
            'Read redirected Jellyfin bytes 0–63',
            206,
          )
    expect(bytes.headers()['content-range']).toMatch(/^bytes 0-63\/\d+$/u)
    expect((await bytes.body()).byteLength).toBe(64)
  } finally {
    try {
      await clean()
    } finally {
      await jellyfin.dispose()
    }
  }
})

test('6 · Stremio addon manifest and held-film stream', async ({ page, baseURL }) => {
  const api = page.request
  const { manifestUrl } = await read<{ manifestUrl: string }>(api.get('/api/stremio-addon'), 'Read Stremio install URL')
  const manifest = new URL(manifestUrl)
  if (manifest.origin !== new URL(baseURL ?? '').origin || !manifest.pathname.endsWith('/manifest.json')) {
    throw new Error('The Stremio manifest URL does not point to this instance.')
  }

  const details = await read<{ types: string[]; resources: string[]; idPrefixes: string[] }>(
    api.get(manifestUrl, { maxRedirects: 0, timeout: 15_000 }),
    'Read Stremio manifest',
  )
  expect(details.types).toEqual(expect.arrayContaining(['movie', 'series']))
  expect(details.idPrefixes).toContain('tt')
  const streams = await read<{ streams: Array<{ url?: string }> }>(
    api.get(new URL(`stream/movie/${fixtures.film.imdbId}.json`, manifest).toString(), {
      maxRedirects: 0,
      timeout: 20_000,
    }),
    'List Stremio streams for the held film',
  )
  expect(
    streams.streams.some(({ url }) => url && new URL(url).pathname.includes('/play/')),
    'Stremio returns an archived stream for the held film',
  ).toBe(true)
})
