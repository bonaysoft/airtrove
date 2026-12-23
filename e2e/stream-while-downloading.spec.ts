import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo, Socket } from 'node:net'
import {
  downloadTorrent,
  expect,
  makeVideo,
  prepareNodeDownloads,
  type Rig,
  type Seeder,
  seed,
  test,
  type Video,
} from './support/stream-fixtures'

const VIDEO_NAME = 'stream-e2e.webm'
const VIDEO_SECONDS = 300
const PIECE_LENGTH = 256 * 1024

test.describe.configure({ timeout: 4 * 60_000 })

interface OutsideServices {
  origin: string
  close: () => Promise<void>
}

async function startOutsideServices(rig: Rig, video: Video, seeder: Seeder): Promise<OutsideServices> {
  const sockets = new Set<Socket>()
  const server: Server = createServer((req, res) => void handle(req, res, video, seeder).catch(() => res.destroy()))
  server.on('connection', (socket) => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
  })
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  const { port } = server.address() as AddressInfo
  const close = async () => {
    for (const socket of sockets) socket.destroy()
    await new Promise<void>((done) => server.close(() => done()))
  }
  rig.defer(close)
  return { origin: `http://outside.localtest.me:${port}`, close }
}

async function handle(req: IncomingMessage, res: ServerResponse, video: Video, seeder: Seeder) {
  const url = new URL(req.url ?? '/', 'http://outside')
  for await (const _ of req) {
    if (url.searchParams.has('partNumber')) break
  }
  if (url.pathname === '/knaben') {
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(
      JSON.stringify({
        hits: [
          {
            id: 'stream-e2e',
            title: 'Airtrove Stream E2E (2026) 240p',
            hash: seeder.infoHash,
            magnetUrl: `magnet:?xt=urn:btih:${seeder.infoHash}&dn=${encodeURIComponent(VIDEO_NAME)}&x.pe=${seeder.peer}`,
            bytes: video.size,
            seeders: 1,
            peers: 1,
            categoryId: [3000000],
          },
        ],
      }),
    )
    return
  }
  if (!url.pathname.startsWith('/s3')) {
    res.writeHead(404).end()
    return
  }
  if (req.method === 'HEAD') {
    res.writeHead(200).end()
    return
  }
  if (req.method === 'POST' && url.searchParams.has('uploads')) {
    res.writeHead(200, { 'Content-Type': 'application/xml' })
    res.end('<InitiateMultipartUploadResult><UploadId>stream-e2e</UploadId></InitiateMultipartUploadResult>')
    return
  }
  if (req.method === 'PUT' && url.searchParams.has('partNumber')) return
  res.writeHead(200).end()
}

test('a user plays a download while it downloads and seeks to a part not downloaded yet [spec: downloads/streaming/play-while-downloading]', async ({
  page,
  stack,
  rig,
}) => {
  const video = makeVideo(rig.workDir, VIDEO_NAME, VIDEO_SECONDS)
  const seeder = await seed(rig, video, PIECE_LENGTH)
  const outside = await startOutsideServices(rig, video, seeder)
  const { api, downloaderId } = await prepareNodeDownloads(page, stack, rig, outside.origin, 'Stream E2E')
  const downloadId = await downloadTorrent(api, downloaderId)

  await page.goto('/downloads')
  await page.getByRole('button', { name: 'Play Airtrove Stream E2E 240p' }).click()
  const player = page.locator('video')
  await expect(player).toBeVisible()
  await player.evaluate((element: HTMLVideoElement) => {
    element.muted = true
    void element.play()
  })
  await expect
    .poll(() => player.evaluate((element: HTMLVideoElement) => element.currentTime), { timeout: 60_000 })
    .toBeGreaterThan(1)

  const target = Math.floor(VIDEO_SECONDS * 0.75)
  const targetOffset = Math.floor((video.size * target) / VIDEO_SECONDS)
  const progress = (await (await api.get(`/api/downloads/${downloadId}`)).json()).progress
  test.info().annotations.push({
    type: 'seek',
    description: `to ${target}s of ${VIDEO_SECONDS}s (byte ${targetOffset}) with ${progress.downloadedBytes} of ${video.size} bytes downloaded`,
  })
  expect(seeder.served.has(Math.floor(targetOffset / PIECE_LENGTH))).toBe(false)
  await player.evaluate((element: HTMLVideoElement, position: number) => {
    element.currentTime = position
    void element.play()
  }, target)
  await expect
    .poll(() => player.evaluate((element: HTMLVideoElement) => element.currentTime), { timeout: 30_000 })
    .toBeGreaterThan(target + 1)
  await expect(page.getByRole('alert')).toHaveCount(0)
})
