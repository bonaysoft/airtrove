import type { IncomingMessage, ServerResponse } from 'node:http'
import type { APIRequestContext } from '@playwright/test'
import type { HeldPort } from './support/held-port'
import { jellyfinClient, jellyfinSignIn } from './support/jellyfin'
import {
  expect,
  makeVideo,
  prepareNodeDownloads,
  type Rig,
  type Seeder,
  seed,
  test,
  type Video,
} from './support/stream-fixtures'

const VIDEO_NAME = 'Airtrove.Stremio.E2E.2026.240p.webm'
const VIDEO_SECONDS = 300
const PIECE_LENGTH = 256 * 1024
const IMDB_ID = 'tt9900001'
const TMDB_ID = 990001

test.describe.configure({ timeout: 5 * 60_000 })

async function jellyfinMovies(api: APIRequestContext) {
  const { user } = await (await api.get('/auth/session')).json()
  const appPassword = await (await api.post('/api/app-passwords', { data: { name: 'Stremio e2e' } })).json()
  const client = jellyfinClient('stremio-e2e')
  const signedIn = await jellyfinSignIn(api, client, user.name, appPassword.password)
  expect(signedIn.status()).toBe(200)
  const session = await signedIn.json()
  const items = await api.get(`/jellyfin/Users/${session.User.Id}/Items?Recursive=true&IncludeItemTypes=Movie`, {
    headers: { 'X-Emby-Authorization': `${client}, Token="${session.AccessToken}"` },
  })
  expect(items.status()).toBe(200)
  return (await items.json()).Items as Array<{ Name: string; ProviderIds: Record<string, string> }>
}

interface OutsideServices {
  origin: string
  searched: string[]
  completedUploads: number
  close: () => Promise<void>
}

async function startOutsideServices(
  rig: Rig,
  outside: HeldPort,
  video: Video,
  seeder: Seeder,
): Promise<OutsideServices> {
  const state: OutsideServices = {
    origin: `http://outside.localtest.me:${outside.port}`,
    searched: [],
    completedUploads: 0,
    close: () => release(),
  }
  const release = outside.lend((req, res) => void handle(req, res).catch(() => res.destroy()))
  rig.defer(state.close)
  return state

  async function handle(req: IncomingMessage, res: ServerResponse) {
    const url = new URL(req.url ?? '/', 'http://outside')
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(chunk as Buffer)
    const json = (status: number, body: unknown) => {
      res.writeHead(status, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(body))
    }
    if (url.pathname === '/knaben') {
      const body = Buffer.concat(chunks).toString()
      state.searched.push((JSON.parse(body || '{}') as { query?: string }).query ?? url.searchParams.get('q') ?? '')
      return json(200, {
        hits: [
          {
            id: 'stremio-e2e',
            title: 'Airtrove Stremio E2E 2026 1080p WEBRip',
            hash: seeder.infoHash,
            magnetUrl: `magnet:?xt=urn:btih:${seeder.infoHash}&dn=${encodeURIComponent(VIDEO_NAME)}&x.pe=${seeder.peer}`,
            bytes: video.size,
            seeders: 10,
            peers: 10,
            categoryId: [2000000],
          },
        ],
      })
    }
    if (url.pathname === '/api/mirrors/providers') {
      return json(200, { items: [{ id: 'tmdb', name: 'TMDB', basePath: '/api/mirrors/tmdb' }] })
    }
    if (url.pathname === `/api/mirrors/tmdb/find/${IMDB_ID}`) {
      return json(200, {
        movie_results: [{ id: TMDB_ID, title: 'Airtrove Stremio E2E', release_date: '2026-01-01' }],
        tv_results: [],
      })
    }
    const moviePath = `/api/mirrors/tmdb/movie/${TMDB_ID}`
    const movie = {
      id: TMDB_ID,
      title: 'Airtrove Stremio E2E',
      release_date: '2026-01-01',
      runtime: 5,
      external_ids: { imdb_id: IMDB_ID },
    }
    if (url.pathname === `${moviePath}/external_ids`) return json(200, { imdb_id: IMDB_ID })
    if (url.pathname === '/api/mirrors/tmdb/genre/movie/list') return json(200, { genres: [] })
    if (url.pathname === moviePath) return json(200, movie)
    if (url.pathname === '/api/lookup/batch-reads' && req.method === 'POST') {
      const { requests } = JSON.parse(Buffer.concat(chunks).toString()) as { requests: Array<{ path: string }> }
      return json(201, {
        responses: requests.map(({ path }) =>
          new URL(path, url).pathname === moviePath ? { status: 200, body: movie } : { status: 404, body: null },
        ),
      })
    }
    if (!url.pathname.startsWith('/s3')) return json(404, {})
    if (req.method === 'POST' && url.searchParams.has('uploads')) {
      res.writeHead(200, { 'Content-Type': 'application/xml' })
      return res.end('<InitiateMultipartUploadResult><UploadId>stremio-e2e</UploadId></InitiateMultipartUploadResult>')
    }
    if (req.method === 'PUT' && url.searchParams.has('partNumber')) {
      res.writeHead(200, { ETag: `"part-${url.searchParams.get('partNumber')}"` })
      return res.end()
    }
    if (req.method === 'POST' && url.searchParams.has('uploadId')) {
      state.completedUploads += 1
      res.writeHead(200, { 'Content-Type': 'application/xml' })
      return res.end('<CompleteMultipartUploadResult><ETag>"done"</ETag></CompleteMultipartUploadResult>')
    }
    res.writeHead(200).end()
  }
}

test('Stremio streams an uncached film while it downloads; once archived it is indexed, cached and in Jellyfin [spec: stremio/live-stream]', async ({
  page,
  stack,
  rig,
}) => {
  const video = makeVideo(rig.workDir, VIDEO_NAME, VIDEO_SECONDS)
  const seeder = await seed(rig, video, PIECE_LENGTH)
  const outside = await startOutsideServices(rig, stack.outside, video, seeder)
  const { api } = await prepareNodeDownloads(page, stack, rig, outside.origin, 'Stremio E2E')

  await page.goto('/settings')
  const field = page.getByLabel('Addon URL')
  await expect(field).toHaveValue(/\/stremio\/[A-Za-z0-9_-]+\/manifest\.json$/)
  const manifestUrl = await field.inputValue()
  expect(await (await api.get(manifestUrl)).json()).toMatchObject({ types: ['movie', 'series'], idPrefixes: ['tt'] })
  const streamsUrl = manifestUrl.replace(/manifest\.json$/, `stream/movie/${IMDB_ID}.json`)

  const live = (await (await api.get(streamsUrl)).json()).streams as Array<{ name: string; url: string }>
  expect(live).toHaveLength(1)
  expect(live[0]?.name).toContain('▶ 边下边播')
  expect(outside.searched).toContain('Airtrove Stremio E2E 2026')

  await page.setContent(`<video src="${live[0]?.url}" muted controls></video>`)
  const player = page.locator('video')
  await player.evaluate((element: HTMLVideoElement) => void element.play())
  await expect
    .poll(() => player.evaluate((element: HTMLVideoElement) => element.currentTime), { timeout: 90_000 })
    .toBeGreaterThan(1)
  const target = Math.floor(VIDEO_SECONDS * 0.75)
  expect(seeder.requested.has(Math.floor((video.size * target) / VIDEO_SECONDS / PIECE_LENGTH))).toBe(false)
  await player.evaluate((element: HTMLVideoElement, position: number) => {
    element.currentTime = position
    void element.play()
  }, target)
  await expect
    .poll(() => player.evaluate((element: HTMLVideoElement) => element.currentTime), { timeout: 30_000 })
    .toBeGreaterThan(target + 1)
  await page.goto('about:blank')
  seeder.unthrottle()

  await expect
    .poll(
      async () => {
        // workaround: https://github.com/bonaysoft/airtrove/issues/339
        const files = await api
          .get(`/api/media-files?imdbId=${IMDB_ID}`, { timeout: 5_000 })
          .catch((error: Error) => (error.name === 'TimeoutError' ? null : Promise.reject(error)))
        return files ? ((await files.json()).items?.length ?? 0) : 0
      },
      {
        timeout: 4 * 60_000,
        intervals: [1_000],
      },
    )
    .toBe(1)
  const indexed = (await (await api.get(`/api/media-files?imdbId=${IMDB_ID}`)).json()).items[0]
  expect(indexed).toMatchObject({ tmdbId: TMDB_ID, mediaType: 'movie' })
  expect(outside.completedUploads).toBe(1)

  const cached = (await (await api.get(streamsUrl)).json()).streams as Array<{ name: string; url: string }>
  expect(cached).toHaveLength(1)
  expect(cached[0]?.name).toContain('⚡ 已缓存')
  const played = await api.get(cached[0]?.url as string, { maxRedirects: 0 })
  expect(played.status()).toBe(302)
  expect(played.headers().location).toContain(`${outside.origin}/s3/media/`)
  expect((await jellyfinMovies(api)).find((movie) => movie.ProviderIds.Tmdb === String(TMDB_ID))).toMatchObject({
    Name: 'Airtrove Stremio E2E',
  })
})
