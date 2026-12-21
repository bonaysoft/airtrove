import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo, Socket } from 'node:net'
import type { AdminDownloadTaskDetails } from '@shared/types/acquisition'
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

const VIDEO_NAME = 'detail-e2e.webm'
const PIECE_LENGTH = 256 * 1024

test.describe.configure({ timeout: 3 * 60_000 })

async function startOutsideServices(rig: Rig, video: Video, seeder: Seeder): Promise<string> {
  const sockets = new Set<Socket>()
  const server: Server = createServer((req, res) => void handle(req, res, video, seeder).catch(() => res.destroy()))
  server.on('connection', (socket) => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
  })
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  const { port } = server.address() as AddressInfo
  rig.defer(async () => {
    for (const socket of sockets) socket.destroy()
    await new Promise<void>((done) => server.close(() => done()))
  })
  return `http://outside.localtest.me:${port}`
}

async function handle(req: IncomingMessage, res: ServerResponse, video: Video, seeder: Seeder) {
  const url = new URL(req.url ?? '/', 'http://outside')
  for await (const _ of req) {
  }
  if (url.pathname === '/knaben') {
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(
      JSON.stringify({
        hits: [
          {
            id: 'detail-e2e',
            title: 'Airtrove Detail E2E (2026) 240p',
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
  res.writeHead(url.pathname.startsWith('/s3') ? 200 : 404).end()
}

test('an administrator sees the connections, peers and file progress of a download running on a node [spec: downloads/tasks/showing/live-peers-and-files]', async ({
  page,
  stack,
  rig,
}) => {
  const video = makeVideo(rig.workDir, VIDEO_NAME, 120)
  const seeder = await seed(rig, video, PIECE_LENGTH, 64 * 1024)
  const origin = await startOutsideServices(rig, video, seeder)
  const { api, downloaderId } = await prepareNodeDownloads(page, stack, rig, origin, 'Detail E2E')
  const downloadId = await downloadTorrent(api, downloaderId)
  await expect
    .poll(
      async () => {
        const { live } = (await (await api.get(`/api/node-tasks/${downloadId}`)).json()) as AdminDownloadTaskDetails
        return live && live.peers.length === 1 && (live.files[0]?.completedBytes ?? 0) > 0
      },
      { timeout: 60_000 },
    )
    .toBe(true)

  await page.goto(`/admin/downloaders?tab=tasks&task=${downloadId}`)
  const detail = page.getByRole('complementary', { name: 'Task details' })
  await expect(detail.getByText(/^1 connection/)).toBeVisible()
  const peers = detail.getByRole('region', { name: 'Peers' })
  await expect(peers.getByText('Peers · 1')).toBeVisible()
  await expect(peers.getByText(/^127\.0\.0\.1:\d+$/)).toBeVisible()
  const files = detail.getByRole('region', { name: 'Files' })
  await expect(files.getByRole('progressbar', { name: VIDEO_NAME })).toBeVisible()
  await expect(files.getByText(/^\d+(\.\d+)? (KB|MB) of \d+(\.\d+)? MB · \d+%$/)).toBeVisible()
  await detail.screenshot({ path: test.info().outputPath('task-detail.png') })
})
