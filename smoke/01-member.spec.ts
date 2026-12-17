import { fixtures } from './fixtures'
import { expect, read, records, test } from './support'

test('1 · Sign in, home and library', async ({ page }) => {
  await page.goto('/')
  const recent = page.getByRole('region', { name: 'Recently added', exact: true })
  await expect(recent.getByRole('link').first()).toBeVisible()

  const held = page.waitForResponse((response) => new URL(response.url()).pathname === '/api/library/titles')
  await page.goto('/films')
  const response = await held
  expect(response.status(), 'Load the film library').toBe(200)
  const { items } = (await response.json()) as { items: unknown[] }
  expect(items.length, 'The film library contains held titles').toBeGreaterThan(0)
  await expect(page.getByRole('region', { name: 'Library', exact: true }).getByRole('link').first()).toBeVisible()
})

test('2 · Catalog search and details', async ({ page }) => {
  const { film, series, album, book } = fixtures
  const titles = [
    { ...film, id: film.tmdbId, scope: 'media', path: `/movies/${film.tmdbId}` },
    { ...series, id: series.tmdbId, scope: 'media', path: `/series/${series.tmdbId}` },
    { ...album, mediaKey: `airmeta:album:${album.id}`, scope: 'music', path: `/music/albums/${album.id}` },
    { ...book, mediaKey: `airmeta:book:${book.id}`, scope: 'books', path: `/books/${book.id}` },
  ] as const
  for (const title of titles) {
    await test.step(title.title, async () => {
      const result = await page.request.get('/api/search', {
        params: { q: title.title, scope: title.scope, language: 'en-US' },
        timeout: 18_000,
      })
      expect(result.status(), `Catalog search for ${title.title}`).toBe(200)
      const group = (await result.text())
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as { group: string; items?: Array<{ id?: number; mediaKey?: string }> })
        .find(({ group }) => group === title.scope)
      const identity = 'mediaKey' in title ? { mediaKey: title.mediaKey } : { id: title.id }
      expect(group?.items, `Catalog match for ${title.title}`).toContainEqual(expect.objectContaining(identity))

      await page.goto(title.path)
      await expect(page.getByRole('heading', { name: title.title, level: 1, exact: true })).toBeVisible()
      if ('artist' in title)
        await expect(page.getByRole('link', { name: title.artist, exact: true }).first()).toBeVisible()
      if ('author' in title)
        await expect(page.getByRole('link', { name: title.author, exact: true }).first()).toBeVisible()
    })
  }

  const { season, number, title } = series.episode
  const episode = await read<{ title: string }>(
    page.request.get(`/api/catalog/series/${series.tmdbId}/seasons/${season}/episodes/${number}`, {
      params: { language: 'en-US' },
    }),
    'Read held episode metadata',
  )
  expect(episode.title).toBe(title)
})

test('3 · Film playback with seek and song playback', async ({ page, context }) => {
  const { film, song } = fixtures
  await context.route(`**/api/playback/movies/${film.tmdbId}`, (route) =>
    route.request().method() === 'PUT' ? route.abort() : route.continue(),
  )
  await page.goto(`/watch/movie/${film.tmdbId}`)
  const video = page.locator('video')
  await expect(video).toBeAttached()
  const videoTime = () => video.evaluate((element: HTMLVideoElement) => element.currentTime)
  await video.evaluate((element: HTMLVideoElement) => {
    element.muted = true
    void element.play().catch(() => undefined)
  })
  const start = await videoTime()
  await expect.poll(videoTime, { message: 'Held film plays before seeking' }).toBeGreaterThan(start + 1)
  const target = await video.evaluate((element: HTMLVideoElement) => {
    const target = element.currentTime < element.duration / 2 ? element.duration / 2 : element.duration / 4
    element.currentTime = target
    return target
  })
  await expect
    .poll(async () =>
      video.evaluate(
        (element: HTMLVideoElement, seek) =>
          !element.seeking && element.currentTime > seek + 1 && element.currentTime < seek + 20,
        target,
      ),
    )
    .toBe(true)

  await page.goto(`/music/songs/${song.id}`)
  await expect(page.getByRole('heading', { name: song.title, exact: true })).toBeVisible()
  await page.getByRole('button', { name: 'Play', exact: true }).click()
  const audio = page.getByTestId('music-audio')
  await audio.evaluate((element: HTMLAudioElement) => {
    element.muted = true
  })
  await expect.poll(() => audio.evaluate((element: HTMLAudioElement) => element.currentTime)).toBeGreaterThan(1)
})

test('4 · Record and withdraw a request', async ({ page, signedIn }) => {
  const fixture = fixtures.request
  const api = page.request
  const season = await read<{ episodes: Array<{ airDate: string | null }> }>(
    api.get(`/api/catalog/series/${fixture.tmdbId}/seasons/${fixture.season}`),
    'Read the withdrawal fixture’s air dates',
  )
  const today = new Date().toISOString().slice(0, 10)
  expect(season.episodes.length, 'The requested season exists').toBeGreaterThan(0)
  expect(
    season.episodes.every(({ airDate }) => airDate && airDate > today),
    'The withdrawal fixture must still be unaired because administrator requests are auto-approved',
  ).toBe(true)

  type Request = { id: string; mediaKey: string; seasonNumber: number; createdAt: string; stage: string; title: string }
  const matching = async () => {
    const found: Request[] = []
    for await (const row of records<Request>(api, '/api/requests', { requestedByUserId: signedIn.user.id })) {
      if (row.mediaKey === fixture.mediaKey && row.seasonNumber === fixture.season) found.push(row)
    }
    return found
  }
  const clean = async () => {
    for (const request of await matching()) {
      for await (const mark of records<{ mediaKey: string; savedAt: string | null }>(api, '/api/library/states')) {
        if (mark.mediaKey === fixture.mediaKey && mark.savedAt && mark.savedAt >= request.createdAt) {
          const removed = await api.delete(`/api/library/items/${encodeURIComponent(fixture.mediaKey)}`)
          expect([204, 404], 'Remove the shelf entry created with the request').toContain(removed.status())
          break
        }
      }
      const withdrawn = await api.delete(`/api/requests/${request.id}`)
      expect(withdrawn.status(), 'Withdraw the smoke request').toBe(204)
    }
  }

  await clean()
  try {
    const created = await api.post('/api/requests', {
      data: { mediaKey: fixture.mediaKey, seasonNumber: fixture.season },
      timeout: 15_000,
    })
    expect(created.status(), 'Create the smoke request').toBe(201)
    const { id } = (await created.json()) as Request
    let recorded: Request | undefined
    await expect
      .poll(
        async () => {
          recorded = await read<Request>(api.get(`/api/requests/${id}`), 'Read the created request')
          return recorded.stage
        },
        { timeout: 35_000 },
      )
      .toBe('waiting')
    expect(recorded?.title).toContain(fixture.title)
    await page.goto('/requests')
    await expect(page.getByRole('listitem', { name: recorded?.title, exact: true })).toBeVisible()
  } finally {
    await clean()
  }
  expect(await matching(), 'The smoke request is gone after withdrawal').toHaveLength(0)
})
