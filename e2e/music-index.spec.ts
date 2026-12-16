import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { parseBuffer } from 'music-metadata'
import type { HeldPort } from './support/held-port'
import { ensurePro } from './support/pro'
import { addS3Storage, expect, joinNode, test } from './support/stream-fixtures'
import { stackFixture } from './support/test'

test.use({ stack: [stackFixture(), { scope: 'worker' }] })

function indexAndStorage(outside: HeldPort) {
  const generated = spawnSync('ffmpeg', [
    '-v',
    'error',
    '-f',
    'lavfi',
    '-i',
    'sine=frequency=440:duration=40',
    '-c:a',
    'flac',
    '-f',
    'flac',
    'pipe:1',
  ])
  if (generated.status !== 0) throw new Error(`ffmpeg failed: ${generated.error ?? generated.stderr}`)
  const audio = generated.stdout
  const profile = { externalAccountId: '7', displayName: 'Household VIP', avatarUrl: null }
  const track = {
    source: 'netease',
    id: '691',
    title: 'Night Ride',
    artists: ['One Band'],
    album: 'Home',
    durationMs: 40000,
  }
  const ticket = `http://127.0.0.1:${outside.port}/dl/ticket`
  const files = new Map<string, Buffer>()
  const parts = new Map<number, Buffer>()
  const resolved: string[] = []
  const close = outside.lend((req, res) => void handle(req, res).catch(() => res.destroy()))
  return { files, resolved, close }

  async function handle(req: IncomingMessage, res: ServerResponse) {
    const url = new URL(req.url ?? '/', 'http://outside')
    const path = decodeURIComponent(url.pathname)
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(chunk as Buffer)
    const body = Buffer.concat(chunks)
    function json(value: unknown) {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(value))
    }
    if (path.startsWith('/v1/') && req.headers.authorization !== 'Bearer music-index-fixture')
      return res.writeHead(401).end()
    if (path === '/v1/sources') return json({ sources: [{ id: 'netease', name: 'NetEase', connected: true, profile }] })
    if (path === '/v1/netease/account') return json(profile)
    if (path === '/v1/netease/membership') return json(false)
    if (path === '/v1/search' && url.searchParams.get('q') === track.title)
      return json({
        items: [
          { ...track, id: '690', album: 'Live' },
          { ...track, url: ticket },
        ],
      })
    if (path === '/v1/netease/resolve') {
      const { trackId } = JSON.parse(body.toString())
      resolved.push(trackId)
      if (trackId !== track.id) return res.writeHead(404).end()
      return json({
        url: ticket,
        headers: {},
        quality: 'lossless',
        extension: 'flac',
        contentType: 'audio/flac',
        contentLength: audio.length,
      })
    }
    if (path === '/dl/ticket' && !req.headers.authorization) {
      return res.writeHead(200, { 'Content-Type': 'audio/flac', 'Content-Length': audio.length }).end(audio)
    }
    const album = '01a27b53-b461-7caa-a89c-92572d2c3d51'
    const song = '01a27b53-b461-7caa-a89c-92572d2c3d52'
    if (path === '/api/lookup/id-mappings/netease/track/691') return json({ airmeta: { album, song } })
    if (path === `/api/music/albums/${album}`)
      return json({
        airmetaId: album,
        requestedId: album,
        identity: { id: album, aliases: [] },
        title: track.album,
        aliases: [],
        disambiguation: null,
        releaseGroup: null,
        artist: track.artists[0],
        artists: [{ airmetaId: null, name: track.artists[0], joinPhrase: '' }],
        firstReleaseDate: null,
        primaryType: 'Album',
        secondaryTypes: [],
        genres: [],
        preferredRelease: null,
        editions: [],
        discs: [{ discNumber: 1, title: null, format: null }],
        tracks: [
          {
            position: 1,
            discNumber: 1,
            title: track.title,
            length: track.durationMs,
            recording: null,
            airmetaId: song,
          },
        ],
        imageUrl: null,
        thumbnailUrl: null,
        backImageUrl: null,
        fallbackImageUrl: null,
        degraded: false,
      })
    if (!path.startsWith('/s3/')) return res.writeHead(404).end()
    if (req.method === 'POST' && url.searchParams.has('uploads')) {
      return res
        .writeHead(200, { 'Content-Type': 'application/xml' })
        .end('<InitiateMultipartUploadResult><UploadId>one</UploadId></InitiateMultipartUploadResult>')
    }
    if (req.method === 'PUT' && url.searchParams.has('partNumber')) {
      parts.set(Number(url.searchParams.get('partNumber')), body)
      return res.writeHead(200, { ETag: '"part"' }).end()
    }
    if (req.method === 'POST' && url.searchParams.has('uploadId')) {
      files.set(path, Buffer.concat([...parts.entries()].sort(([a], [b]) => a - b).map(([, part]) => part)))
      return res
        .writeHead(200, { 'Content-Type': 'application/xml' })
        .end('<CompleteMultipartUploadResult><ETag>"done"</ETag></CompleteMultipartUploadResult>')
    }
    const file = files.get(path)
    if (!file) return res.writeHead(404).end()
    return res.writeHead(200, { 'Content-Type': 'audio/flac', 'Content-Length': file.length }).end(file)
  }
}

test('an administrator requests one recording from the music index and the node files the tagged audio [spec: music/index/search]', async ({
  page,
  stack,
  rig,
}) => {
  test.setTimeout(180_000)
  const outside = indexAndStorage(stack.outside)
  rig.defer(outside.close)
  await ensurePro(page, stack.cloud)
  const api = page.request
  await page.goto('/admin/indexers?tab=sources')
  await page.getByRole('button', { name: 'Add music source' }).first().click()
  await page
    .getByRole('dialog')
    .getByRole('button', { name: /Netease Cloud Music/ })
    .click()
  await expect(page.getByText('Household VIP')).toBeVisible()
  const field = page.getByRole('searchbox', { name: 'Search by song name' })
  await field.fill('Night Ride')
  await field.press('Enter')
  const selected = page.getByRole('listitem').filter({ hasText: 'One Band · Home' })
  const local = page.waitForEvent('download', { timeout: 15_000 })
  await selected.getByRole('button', { name: 'Download locally' }).click()
  const saved = await local
  expect(saved.suggestedFilename()).toBe('One Band - Night Ride.flac')
  const bytes = readFileSync(await saved.path())
  const decoded = spawnSync(
    'ffmpeg',
    ['-v', 'error', '-i', 'pipe:0', '-ac', '1', '-ar', '8000', '-f', 's16le', 'pipe:1'],
    { input: bytes },
  )
  expect(decoded.status).toBe(0)
  expect(decoded.stdout.length).toBe(40 * 8000 * 2)
  expect(outside.files.size).toBe(0)
  await addS3Storage(api, stack.outsideOrigin, 'Music index S3')
  await joinNode(api, rig, 'Music index node')
  const accepted = page.waitForResponse((response) => response.url().endsWith('/api/music-index-requests'))
  await selected.getByRole('button', { name: 'Request download' }).click()
  const response = await accepted
  expect(response.status(), await response.text()).toBe(201)
  const request = await response.json()
  if (request.status === 'pending') await api.put(`/api/requests/${request.id}/approval`)
  await expect
    .poll(
      async () => {
        const list = await (await api.get('/api/requests?include=download&page=1&pageSize=20')).json()
        return list.items.find((item: { id: string }) => item.id === request.id)?.download?.status
      },
      { timeout: 90_000, intervals: [1000] },
    )
    .toBe('completed')
  expect(new Set(outside.resolved)).toEqual(new Set(['691']))
  const file = outside.files.get('/s3/media/library/Music/One Band/Home/One Band - Night Ride.flac')
  if (!file) throw new Error('The selected recording was not stored at its expected path.')
  expect(file.equals(bytes)).toBe(true)
  const { common } = await parseBuffer(file, { mimeType: 'audio/flac', size: file.length })
  expect(common).toMatchObject({ title: 'Night Ride', artist: 'One Band', album: 'Home' })
  await expect
    .poll(
      async () => {
        const library = await (await api.get('/api/music-library/tracks')).json()
        return library.items.some((item: { title: string }) => item.title === 'Night Ride')
      },
      { timeout: 30_000 },
    )
    .toBe(true)
})
