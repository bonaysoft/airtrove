import type { IncomingMessage, ServerResponse } from 'node:http'
import { expect, prepareNodeDownloads, test } from './support/stream-fixtures'

const SHOW = 7095
const NAME = 'Cancel Show'

test.describe.configure({ timeout: 3 * 60_000 })

const day = (offset: number) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10)

const SEASONS: Record<string, { episode_number: number; air_date: string }[]> = {
  '1': [1, 2].map((episode_number) => ({ episode_number, air_date: day(-400) })),
  '2': [
    ...[1, 2, 3].map((episode_number) => ({ episode_number, air_date: day(-3) })),
    { episode_number: 4, air_date: day(30) },
  ],
}

function hit(title: string, hash: string) {
  return {
    id: hash,
    title,
    hash,
    magnetUrl: `magnet:?xt=urn:btih:${hash}`,
    bytes: 900_000_000,
    seeders: 50,
    peers: 50,
    categoryId: [2000000],
  }
}

function releasesFor(query: string) {
  const episode = /S0?2E0?(\d+)/iu.exec(query)
  if (episode) {
    const n = Number(episode[1])
    return [hit(`${NAME} S02E0${n} 1080p WEB-DL x264`, String(n).repeat(40))]
  }
  if (/S0?1\b|season 1/iu.test(query)) return [hit(`${NAME} S01 1080p WEB-DL x264`, 'f'.repeat(40))]
  return []
}

async function handle(req: IncomingMessage, res: ServerResponse) {
  const url = new URL(req.url ?? '/', 'http://outside')
  const path = decodeURIComponent(url.pathname)
  const chunks: Buffer[] = []
  for await (const chunk of req) chunks.push(chunk as Buffer)
  const json = (payload: unknown) => {
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify(payload))
  }
  if (path === '/knaben') {
    const { query } = JSON.parse(Buffer.concat(chunks).toString() || '{}') as { query?: string }
    return json({ hits: releasesFor(query ?? '') })
  }
  if (path === '/api/mirrors/providers') {
    return json({ items: [{ id: 'tmdb', name: 'TMDB', basePath: '/api/mirrors/tmdb' }] })
  }
  if (path === `/api/mirrors/tmdb/tv/${SHOW}`) {
    return json({
      id: SHOW,
      name: NAME,
      first_air_date: '2020-01-01',
      genres: [],
      seasons: Object.keys(SEASONS).map((n) => ({ season_number: Number(n), episode_count: SEASONS[n]?.length })),
      external_ids: {},
    })
  }
  const season = new RegExp(`^/api/mirrors/tmdb/tv/${SHOW}/season/(\\d+)$`).exec(path)
  if (season?.[1] && SEASONS[season[1]]) {
    const n = Number(season[1])
    return json({
      id: SHOW * 10 + n,
      name: `Season ${n}`,
      season_number: n,
      episodes: SEASONS[season[1]]?.map((episode) => ({
        ...episode,
        id: SHOW * 100 + n * 10 + episode.episode_number,
        season_number: n,
        name: `Episode ${episode.episode_number}`,
      })),
    })
  }
  if (path.startsWith('/api/mirrors/tmdb/genre/')) return json({ genres: [] })
  if (path.startsWith('/s3')) {
    if (req.method === 'POST' && url.searchParams.has('uploads')) {
      res.writeHead(200, { 'Content-Type': 'application/xml' })
      res.end('<InitiateMultipartUploadResult><UploadId>cancel-e2e</UploadId></InitiateMultipartUploadResult>')
      return
    }
    res.writeHead(200).end()
    return
  }
  res.writeHead(404).end()
}

test('cancelling a season request cancels every download started for it and no other [spec: requests/cancel-every-download]', async ({
  page,
  stack,
  rig,
}) => {
  rig.defer(stack.outside.lend((req, res) => void handle(req, res).catch(() => res.destroy())))
  const { api } = await prepareNodeDownloads(page, stack, rig, stack.outsideOrigin, 'Cancel E2E')
  const ask = async (seasonNumber: number) => {
    const created = await api.post('/api/requests', { data: { mediaKey: `tmdb:tv:${SHOW}`, seasonNumber } })
    expect(created.status(), await created.text()).toBe(201)
    return ((await created.json()) as { id: string }).id
  }
  const downloads = async () => {
    const listed = await api.get('/api/downloads?pageSize=50')
    expect(listed.status()).toBe(200)
    return ((await listed.json()) as { items: { name: string; status: string }[] }).items
  }
  const episodes = async () => (await downloads()).filter((item) => /S02E0\d/u.test(item.name))
  const pack = async () => (await downloads()).find((item) => /S01 /u.test(item.name))

  await ask(1)
  const airing = await ask(2)
  await expect.poll(async () => (await episodes()).length, { timeout: 60_000 }).toBe(3)
  await expect.poll(async () => (await pack())?.status, { timeout: 60_000 }).toBeTruthy()

  const cancelled = await api.put(`/api/requests/${airing}/cancellation`)
  expect(cancelled.status(), await cancelled.text()).toBe(204)
  expect((await api.get(`/api/requests/${airing}`)).status()).toBe(404)

  expect((await episodes()).map((item) => item.status)).toEqual(['canceled', 'canceled', 'canceled'])
  expect((await pack())?.status).not.toBe('canceled')

  await page.goto('/downloads')
  await expect(
    page.getByRole('group', { name: 'Status' }).getByRole('button', { name: /^In progress\s*1$/ }),
  ).toBeVisible()
  await page.screenshot({ path: test.info().outputPath('downloads-after-cancel.png'), fullPage: true })
})
