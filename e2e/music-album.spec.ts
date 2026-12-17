import { spawnSync } from 'node:child_process'
import { statSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { join } from 'node:path'
import type { HeldPort } from './support/held-port'
import { expect, prepareNodeDownloads, type Rig, type Seeder, seed, test, type Video } from './support/stream-fixtures'

const ALBUM_ID = '01a27b53-b461-7caa-a89c-92572d2c3d21'
const ARTIST_ID = '01a27b53-b461-7caa-a89c-92572d2c3d22'
const RELEASE_GROUP = 'b1392450-e666-3926-a536-22c65f834433'
const RELEASE = '0b6b4ba0-d36f-47bd-b4ea-6a5b91842d29'
const ARTIST = 'a74b1b7f-71a5-4011-9441-d0b5e4122711'
const ALBUM_KEY = `airmeta:album:${ALBUM_ID}`
const TRACK_FILE = 'track02.flac'
const FILED_TRACK = '02 - Paranoid Android.flac'
const TRACK_SECONDS = 40

test.describe.configure({ timeout: 4 * 60_000 })

function makeTrack(workDir: string, name: string, seconds: number): Video {
  const path = join(workDir, name)
  // biome-ignore format: one ffmpeg option per line
  const ffmpeg = spawnSync('ffmpeg', [
    '-v', 'error', '-y',
    '-f', 'lavfi', '-i', `sine=frequency=440:duration=${seconds}`,
    '-c:a', 'flac',
    '-metadata', 'album=OK Computer',
    '-metadata', 'album_artist=Radiohead',
    '-metadata', 'artist=Radiohead',
    '-metadata', 'title=Paranoid Android',
    '-metadata', 'track=2',
    '-metadata', 'disc=1',
    path,
  ], { encoding: 'utf8' })
  if (ffmpeg.status !== 0) throw new Error(`ffmpeg failed: ${ffmpeg.error ?? ffmpeg.stderr}`)
  return { path, size: statSync(path).size }
}

interface OutsideServices {
  origin: string
  searched: string[]
  objects: Map<string, Buffer>
  close: () => Promise<void>
}

async function startOutsideServices(
  rig: Rig,
  outside: HeldPort,
  track: Video,
  seeder: Seeder,
): Promise<OutsideServices> {
  const parts = new Map<string, Map<number, Buffer>>()
  const state: OutsideServices = {
    origin: `http://outside.localtest.me:${outside.port}`,
    searched: [],
    objects: new Map(),
    close: () => release(),
  }
  const release = outside.lend((req, res) => void handle(req, res).catch(() => res.destroy()))
  rig.defer(state.close)
  return state

  async function handle(req: IncomingMessage, res: ServerResponse) {
    const url = new URL(req.url ?? '/', 'http://outside')
    const path = decodeURIComponent(url.pathname)
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(chunk as Buffer)
    const body = Buffer.concat(chunks)
    const json = (status: number, payload: unknown) => {
      res.writeHead(status, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(payload))
    }
    if (path === '/knaben') {
      state.searched.push((JSON.parse(body.toString() || '{}') as { query?: string }).query ?? '')
      return json(200, {
        hits: [
          {
            id: 'music-e2e',
            title: 'Radiohead - OK Computer (1997) [FLAC 16bit-44.1kHz]',
            hash: seeder.infoHash,
            magnetUrl: `magnet:?xt=urn:btih:${seeder.infoHash}&dn=${encodeURIComponent(TRACK_FILE)}&x.pe=${seeder.peer}`,
            bytes: track.size,
            seeders: 12,
            peers: 1,
            categoryId: [1000000],
          },
        ],
      })
    }
    if (path === '/api/mirrors/providers') {
      return json(200, {
        items: [{ id: 'musicbrainz', name: 'MusicBrainz', basePath: '/api/mirrors/musicbrainz' }],
      })
    }
    if (path === `/api/music/albums/${ALBUM_ID}` || path === `/api/music/albums/mb-${RELEASE_GROUP}`) {
      const edition = { mbid: RELEASE, title: 'OK Computer', date: '1997-05-21', country: null, status: 'Official' }
      return json(200, {
        airmetaId: ALBUM_ID,
        identity: { id: ALBUM_ID, aliases: [`mb-${RELEASE_GROUP}`] },
        requestedId: path.slice('/api/music/albums/'.length),
        releaseGroup: RELEASE_GROUP,
        title: 'OK Computer',
        aliases: [],
        disambiguation: null,
        artist: 'Radiohead',
        artists: [{ airmetaId: ARTIST_ID, mbid: ARTIST, name: 'Radiohead', joinPhrase: '' }],
        firstReleaseDate: '1997-05-21',
        primaryType: 'Album',
        secondaryTypes: [],
        genres: ['alternative rock'],
        preferredRelease: { ...edition, barcode: null, label: null, catalogNumber: null, formats: ['CD'] },
        editions: [edition],
        discs: [{ discNumber: 1, title: null, format: 'CD' }],
        tracks: [
          {
            position: 1,
            discNumber: 1,
            title: 'Airbag',
            length: 284000,
            recording: '11111111-1111-4111-8111-111111111111',
            airmetaId: '01a27b53-b461-7caa-a89c-92572d2c3d23',
          },
          {
            position: 2,
            discNumber: 1,
            title: 'Paranoid Android',
            length: TRACK_SECONDS * 1000,
            recording: '22222222-2222-4222-8222-222222222222',
            airmetaId: '01a27b53-b461-7caa-a89c-92572d2c3d24',
          },
        ],
        imageUrl: null,
        thumbnailUrl: null,
        fallbackImageUrl: null,
        coverSource: null,
        backImageUrl: null,
        caaFrontAvailable: null,
        caaBackAvailable: null,
        deezer: null,
        degraded: false,
      })
    }
    if (path.startsWith('/api/')) return json(404, {})
    if (!path.startsWith('/s3')) return json(404, {})

    if (req.method === 'POST' && url.searchParams.has('uploads')) {
      const uploadId = `music-${parts.size + 1}`
      parts.set(uploadId, new Map())
      res.writeHead(200, { 'Content-Type': 'application/xml' })
      return res.end(`<InitiateMultipartUploadResult><UploadId>${uploadId}</UploadId></InitiateMultipartUploadResult>`)
    }
    if (req.method === 'PUT' && url.searchParams.has('partNumber')) {
      parts.get(url.searchParams.get('uploadId') ?? '')?.set(Number(url.searchParams.get('partNumber')), body)
      res.writeHead(200, { ETag: `"part-${url.searchParams.get('partNumber')}"` })
      return res.end()
    }
    if (req.method === 'POST' && url.searchParams.has('uploadId')) {
      const uploaded = parts.get(url.searchParams.get('uploadId') ?? '') ?? new Map<number, Buffer>()
      state.objects.set(path, Buffer.concat([...uploaded.entries()].sort(([a], [b]) => a - b).map(([, part]) => part)))
      res.writeHead(200, { 'Content-Type': 'application/xml' })
      return res.end('<CompleteMultipartUploadResult><ETag>"done"</ETag></CompleteMultipartUploadResult>')
    }
    const object = state.objects.get(path)
    if (!object) return res.writeHead(404).end()
    const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range ?? '')
    const headers = { 'Content-Type': 'audio/flac', 'Accept-Ranges': 'bytes' }
    if (req.method === 'HEAD') {
      res.writeHead(200, { ...headers, 'Content-Length': String(object.length) })
      return res.end()
    }
    if (range) {
      const start = Number(range[1] || 0)
      const end = range[2] ? Math.min(Number(range[2]), object.length - 1) : object.length - 1
      res.writeHead(206, {
        ...headers,
        'Content-Length': String(end - start + 1),
        'Content-Range': `bytes ${start}-${end}/${object.length}`,
      })
      return res.end(object.subarray(start, end + 1))
    }
    res.writeHead(200, { ...headers, 'Content-Length': String(object.length) })
    return res.end(object)
  }
}

test('a member gets an album, it downloads into the library and plays in the mini player across pages [spec: music/get/albums/album-plays-once-downloaded]', async ({
  page,
  stack,
  rig,
}) => {
  const track = makeTrack(rig.workDir, TRACK_FILE, TRACK_SECONDS)
  const seeder = await seed(rig, track, 64 * 1024, 8 * 1024 * 1024)
  const outside = await startOutsideServices(rig, stack.outside, track, seeder)
  const { api } = await prepareNodeDownloads(page, stack, rig, outside.origin, 'Music E2E')

  await page.goto(`/music/albums/${RELEASE_GROUP}`)
  await expect(page).toHaveURL(new RegExp(`/music/albums/${ALBUM_ID}$`))
  await expect(page.getByRole('heading', { level: 1, name: 'OK Computer' })).toBeVisible()
  await page.getByRole('button', { name: 'Request', exact: true }).click()
  await expect
    .poll(
      async () => {
        const body = await (await api.get('/api/requests?include=download&page=1&pageSize=20')).json()
        const request = body.items.find((item: { mediaKey: string }) => item.mediaKey === ALBUM_KEY)
        if (request?.status === 'pending') await api.put(`/api/requests/${request.id}/approval`)
        return request?.download?.status
      },
      { timeout: 120_000, intervals: [1_000] },
    )
    .toBe('completed')
  expect(outside.searched.some((query) => query.includes('OK Computer'))).toBe(true)
  expect(outside.objects.has(`/s3/media/library/Music/Radiohead/OK Computer (1997)/${FILED_TRACK}`)).toBe(true)

  await page.reload()
  const play = page.getByRole('button', { name: 'Play', exact: true })
  await expect(play).toBeVisible({ timeout: 30_000 })
  await expect(page.getByRole('region', { name: 'Track list' }).getByText('FLAC')).toHaveCount(1)
  await expect(page.getByText(/FLAC 16-bit \/ 44\.1 kHz/)).toBeVisible()
  await play.click()
  const bar = page.getByRole('region', { name: 'Now playing' })
  await expect(bar.getByText('Paranoid Android')).toBeVisible()
  const audio = page.getByTestId('music-audio')
  await audio.evaluate((element: HTMLAudioElement) => {
    element.muted = true
  })
  await expect.poll(() => audio.evaluate((element: HTMLAudioElement) => element.currentTime)).toBeGreaterThan(1)

  const before = await audio.evaluate((element: HTMLAudioElement) => element.currentTime)
  await page.getByRole('link', { name: 'Music', exact: true }).first().click()
  await expect(page.getByRole('link', { name: 'OK Computer' }).first()).toBeVisible()
  await expect(bar.getByText('Paranoid Android')).toBeVisible()
  await expect
    .poll(() => audio.evaluate((element: HTMLAudioElement) => element.currentTime))
    .toBeGreaterThan(before + 1)
})
