import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { createServer, request as httpRequest, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo, Socket } from 'node:net'
import { fakeCloudListeners } from '../scripts/fake-cloud/server'
import { ensurePro } from './support/pro'
import {
  downloadHttp,
  downloadTorrent,
  expect,
  makeVideo,
  prepareHttpNodeDownloads,
  prepareNodeDownloads,
  type Rig,
  type Seeder,
  seed,
  startAgent,
  test,
  type Video,
} from './support/stream-fixtures'

const VIDEO_NAME = 'node-e2e.webm'
const PIECE_LENGTH = 256 * 1024

test.describe.configure({ mode: 'parallel', timeout: 3 * 60_000 })

interface OutsideServices {
  origin: string
  completed: Array<{ key: string; bytes: number }>
  close: () => Promise<void>
}

async function startOutsideServices(
  rig: Rig,
  video: Video,
  seeder: Seeder,
  beforeUpload?: () => Promise<void>,
): Promise<OutsideServices> {
  const sockets = new Set<Socket>()
  const parts = new Map<string, Map<number, number>>()
  const completed: OutsideServices['completed'] = []
  const server: Server = createServer(
    (req, res) => void handle(req, res, video, seeder, parts, completed, beforeUpload).catch(() => res.destroy()),
  )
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
  return { origin: `http://127.0.0.1:${port}`, completed, close }
}

interface UploadProxy {
  origin: string
  firstPart: Promise<void>
  deletedUploadIds: string[]
  completedUploadIds: string[]
}

async function startUploadProxy(rig: Rig, targetOrigin: string): Promise<UploadProxy> {
  const sockets = new Set<Socket>()
  const deletedUploadIds: string[] = []
  const completedUploadIds: string[] = []
  let heldFirstPart = false
  let partArrived!: () => void
  const firstPart = new Promise<void>((resolve) => {
    partArrived = resolve
  })
  const forward = (req: IncomingMessage, res: ServerResponse, answer: boolean) =>
    new Promise<void>((resolve, reject) => {
      const target = new URL(req.url ?? '/', targetOrigin)
      const upstream = httpRequest(
        {
          hostname: target.hostname,
          port: target.port,
          method: req.method,
          path: `${target.pathname}${target.search}`,
          headers: req.headers,
        },
        (upstreamRes) => {
          if (!answer) {
            upstreamRes.resume()
            resolve()
            return
          }
          res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers)
          upstreamRes.pipe(res)
          upstreamRes.on('end', resolve)
          upstreamRes.on('error', reject)
        },
      )
      upstream.on('error', reject)
      req.on('error', reject)
      req.pipe(upstream)
    })
  const server: Server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://outside')
    const uploadId = url.searchParams.get('uploadId')
    if (req.method === 'DELETE' && uploadId) deletedUploadIds.push(uploadId)
    if (req.method === 'POST' && uploadId) completedUploadIds.push(uploadId)
    if (req.method === 'PUT' && url.searchParams.has('partNumber') && !heldFirstPart) {
      heldFirstPart = true
      partArrived()
      void forward(req, res, false).catch(() => {})
      return
    }
    void forward(req, res, true).catch(() => res.destroy())
  })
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
  return {
    origin: `http://127.0.0.1:${port}`,
    firstPart,
    deletedUploadIds,
    completedUploadIds,
  }
}

async function handle(
  req: IncomingMessage,
  res: ServerResponse,
  video: Video,
  seeder: Seeder,
  parts: Map<string, Map<number, number>>,
  completed: OutsideServices['completed'],
  beforeUpload?: () => Promise<void>,
) {
  const url = new URL(req.url ?? '/', 'http://outside')
  let bytes = 0
  for await (const chunk of req) bytes += (chunk as Buffer).length
  if (url.pathname === '/knaben') {
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(
      JSON.stringify({
        hits: [
          {
            id: 'node-e2e',
            title: 'Airtrove Node E2E (2026) 240p',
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
  if (url.pathname === '/anynab/manifest') {
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(
      JSON.stringify({
        id: 'dev.airtrove.e2e-http',
        name: 'E2E HTTP files',
        apiVersions: ['2026-12-20'],
        auth: 'none',
        config: [],
        protocols: ['http'],
        searches: { movie: ['q'] },
        reach: 'aggregator',
      }),
    )
    return
  }
  if (url.pathname === '/anynab/releases') {
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(
      JSON.stringify({
        items: [
          {
            id: 'node-e2e-http',
            protocol: 'http',
            title: 'Airtrove Node HTTP E2E',
            source: { name: 'E2E Files' },
            file: { url: `http://${req.headers.host ?? '127.0.0.1'}/node-e2e.webm`, fileName: VIDEO_NAME },
          },
        ],
      }),
    )
    return
  }
  if (url.pathname === '/node-e2e.webm') {
    const data = readFileSync(video.path)
    res.writeHead(200, { 'Content-Type': 'video/webm', 'Content-Length': String(data.length) })
    res.end(data)
    return
  }
  if (!url.pathname.startsWith('/s3')) {
    res.writeHead(404).end()
    return
  }
  const uploadId = url.searchParams.get('uploadId')
  if (req.method === 'POST' && url.searchParams.has('uploads')) {
    await beforeUpload?.()
    const id = `node-e2e-${parts.size + 1}`
    parts.set(id, new Map())
    res.writeHead(200, { 'Content-Type': 'application/xml' })
    res.end(`<InitiateMultipartUploadResult><UploadId>${id}</UploadId></InitiateMultipartUploadResult>`)
    return
  }
  if (req.method === 'PUT' && uploadId && url.searchParams.has('partNumber')) {
    const partNumber = Number(url.searchParams.get('partNumber'))
    parts.get(uploadId)?.set(partNumber, bytes)
    res.writeHead(200, { ETag: `"part-${partNumber}"` }).end()
    return
  }
  if (req.method === 'POST' && uploadId) {
    const sizes = [...(parts.get(uploadId)?.values() ?? [])]
    completed.push({ key: url.pathname, bytes: sizes.reduce((sum, size) => sum + size, 0) })
    res.writeHead(200, { 'Content-Type': 'application/xml' })
    res.end(`<CompleteMultipartUploadResult><ETag>"${uploadId}"</ETag></CompleteMultipartUploadResult>`)
    return
  }
  res.writeHead(200).end()
}

test('the join command an administrator copies joins a node, which shows online [spec: downloads/nodes/join-with-code]', async ({
  page,
  stack,
  rig,
}) => {
  await ensurePro(page, stack.cloud)
  await page.goto('/admin/downloaders')
  await page.getByRole('link', { name: 'Add node' }).click()
  const panel = page.getByRole('region', { name: 'Add node' })
  const command = panel.locator('code')
  await expect(command).toContainText(/AIRTROVE_URL='http:\/\/localhost:\d+'/u)
  await expect(command).toContainText(/NODE_TOKEN='akj_[A-Za-z0-9_-]{43}'/u)
  const text = (await command.textContent()) ?? ''
  const instanceUrl = /AIRTROVE_URL='([^']+)'/u.exec(text)?.[1] ?? ''
  const nodeToken = /NODE_TOKEN='([^']+)'/u.exec(text)?.[1] ?? ''
  await panel.getByRole('button', { name: 'Run directly' }).click()
  await expect(command).toHaveText(`AIRTROVE_URL='${instanceUrl}' NODE_TOKEN='${nodeToken}' ./downloader`)
  await panel.getByRole('button', { name: 'Docker', exact: true }).click()
  await expect(panel.getByText('Waiting for the node to connect…')).toBeVisible()

  const node = startAgent(rig.workDir, { instanceUrl, nodeToken }, rig.nodeLog)
  rig.defer(() => node.kill('SIGKILL'))
  await expect(panel).toBeHidden({ timeout: 60_000 })
  const joined = (
    (await (await page.request.get('/api/downloaders')).json()).items as Array<{
      id: string
      kind: string
      node: { nodeName: string | null } | null
    }>
  ).find((item) => item.kind === 'agent' && item.node)
  rig.defer(() => page.request.delete(`/api/downloaders/${joined?.id}`))
  await page.getByRole('button', { name: `Edit “${joined?.node?.nodeName ?? 'Unnamed node'}”` }).click()
  const dialog = page.getByRole('dialog', { name: 'Edit downloader' })
  await dialog.getByLabel('Name').fill('E2E node')
  await dialog.getByRole('button', { name: 'Save' }).click()
  await expect(page.getByRole('article', { name: 'E2E node' }).getByText('Online')).toBeVisible({ timeout: 30_000 })
})

test('a torrent download on a joined node is archived to the storage [spec: downloads/nodes/join-with-code]', async ({
  page,
  stack,
  rig,
}) => {
  const video = makeVideo(rig.workDir, VIDEO_NAME, 20)
  const seeder = await seed(rig, video, PIECE_LENGTH, 8 * 1024 * 1024)
  const outside = await startOutsideServices(rig, video, seeder)
  const { api, downloaderId } = await prepareNodeDownloads(page, stack, rig, outside.origin, 'Archive E2E')
  const downloadId = await downloadTorrent(api, downloaderId)
  await expect
    .poll(async () => (await (await api.get(`/api/downloads/${downloadId}`)).json()).status, { timeout: 120_000 })
    .toBe('completed')
  const [stored] = outside.completed
  expect(stored?.key).toMatch(/^\/s3\/media\/library\/.+\.webm$/u)
  expect(stored?.bytes).toBe(video.size)
})

test('a web download on a joined node is archived to the storage [spec: downloads/nodes/join-with-code]', async ({
  page,
  stack,
  rig,
}) => {
  const video = makeVideo(rig.workDir, VIDEO_NAME, 20)
  const seeder = await seed(rig, video, PIECE_LENGTH, 8 * 1024 * 1024)
  const outside = await startOutsideServices(rig, video, seeder)
  const { api, downloaderId } = await prepareHttpNodeDownloads(page, stack, rig, outside.origin, 'HTTP E2E')
  const downloadId = await downloadHttp(api, downloaderId)
  await expect
    .poll(async () => (await (await api.get(`/api/downloads/${downloadId}`)).json()).status, { timeout: 120_000 })
    .toBe('completed')
  const [stored] = outside.completed
  expect(stored?.key).toMatch(/^\/s3\/media\/library\/.+\.webm$/u)
  expect(stored?.bytes).toBe(video.size)
})

test('a node reports the hashes of what it archived to the cloud, for the account of its instance [spec: downloads/hash-cache/reporting/reported]', async ({
  page,
  stack,
  rig,
}) => {
  const video = makeVideo(rig.workDir, VIDEO_NAME, 20)
  const seeder = await seed(rig, video, PIECE_LENGTH, 8 * 1024 * 1024)
  const outside = await startOutsideServices(rig, video, seeder)
  const { api, downloaderId } = await prepareNodeDownloads(page, stack, rig, outside.origin, 'Hashes E2E')
  const { cloud, request, upgrade, close } = fakeCloudListeners(`http://localhost:${stack.cloud.port}`)
  const release = stack.cloud.lend(request, upgrade)
  const sync = async () => {
    const synced = await api.post('/api/license/syncs')
    expect(synced.status(), await synced.text()).toBe(201)
    return ((await synced.json()) as { license: { instanceId: string } }).license.instanceId
  }
  const instanceId = await sync()
  rig.defer(async () => {
    close()
    await release()
  })
  cloud.connect(instanceId, { id: 'acc_hashes', name: 'Hashes E2E' })
  cloud.grant(instanceId)
  await sync()

  const downloadId = await downloadTorrent(api, downloaderId)
  await expect
    .poll(async () => (await (await api.get(`/api/downloads/${downloadId}`)).json()).status, { timeout: 120_000 })
    .toBe('completed')
  await expect.poll(() => cloud.hashCache.reports.size, { timeout: 30_000 }).toBe(1)
  const [report] = cloud.hashCache.reports.values()
  const bytes = readFileSync(video.path)
  expect(report).toMatchObject({
    accountId: 'acc_hashes',
    size: video.size,
    torrentFile: { infoHash: seeder.infoHash, path: VIDEO_NAME },
  })
  expect(report?.hashes).toEqual(
    expect.arrayContaining([
      { type: 'md5', value: createHash('md5').update(bytes).digest('hex') },
      { type: 'sha256', value: createHash('sha256').update(bytes).digest('hex') },
      { type: 'prefixSha1', value: createHash('sha1').update(bytes.subarray(0, 131_072)).digest('hex') },
    ]),
  )
})

test('a user pauses a download on a node, which keeps what it downloaded, and resumes it where it stopped [spec: downloads/tasks/pause/pause-resume]', async ({
  page,
  stack,
  rig,
}) => {
  const video = makeVideo(rig.workDir, VIDEO_NAME, 40)
  const seeder = await seed(rig, video, PIECE_LENGTH, 256 * 1024)
  const outside = await startOutsideServices(rig, video, seeder)
  const { api, downloaderId } = await prepareNodeDownloads(page, stack, rig, outside.origin, 'Pause E2E')
  const downloadId = await downloadTorrent(api, downloaderId)
  const read = async () =>
    (await (await api.get(`/api/downloads/${downloadId}`)).json()) as {
      status: string
      progress: { downloadedBytes: number }
    }
  await expect
    .poll(async () => (await read()).progress.downloadedBytes, { timeout: 60_000 })
    .toBeGreaterThan(256 * 1024)

  await page.goto('/downloads')
  await page.getByRole('button', { name: /^Pause downloading / }).click()
  await expect.poll(async () => (await read()).status, { timeout: 30_000 }).toBe('paused')
  await expect(page.getByText('Paused').first()).toBeVisible()
  await expect(
    page.getByRole('group', { name: 'Status' }).getByRole('button', { name: /^In progress\s*0$/ }),
  ).toBeVisible()
  await expect(page.getByRole('button', { name: 'Cancel', exact: true })).toBeEnabled()
  const kept = (await read()).progress.downloadedBytes
  expect(kept).toBeLessThan(video.size)

  await page.getByRole('button', { name: /^Resume downloading / }).click()
  await expect.poll(async () => (await read()).status, { timeout: 30_000 }).not.toBe('paused')
  expect((await read()).progress.downloadedBytes).toBeGreaterThanOrEqual(kept)
  seeder.unthrottle()
  await expect.poll(async () => (await read()).status, { timeout: 120_000 }).toBe('completed')
  expect(outside.completed.at(-1)?.bytes).toBe(video.size)
})

test('a user pauses a download as its node starts saving the files, and it stays paused until they resume it [spec: downloads/tasks/pause/pause-while-saving]', async ({
  page,
  stack,
  rig,
}) => {
  const video = makeVideo(rig.workDir, VIDEO_NAME, 20)
  const seeder = await seed(rig, video, PIECE_LENGTH, 8 * 1024 * 1024)
  let uploadPosts = 0
  let uploadArrived!: () => void
  const arrived = new Promise<void>((resolve) => {
    uploadArrived = resolve
  })
  let releaseUpload!: () => void
  const uploadReleased = new Promise<void>((resolve) => {
    releaseUpload = resolve
  })
  rig.defer(() => releaseUpload())
  const outside = await startOutsideServices(rig, video, seeder, () => {
    uploadPosts += 1
    uploadArrived()
    return uploadReleased
  })
  const { api, downloaderId } = await prepareNodeDownloads(page, stack, rig, outside.origin, 'Pause While Saving E2E')
  const downloadId = await downloadTorrent(api, downloaderId)
  const read = async () =>
    (await (await api.get(`/api/downloads/${downloadId}`)).json()) as {
      status: string
    }

  await page.goto('/downloads')
  await arrived
  await page.getByRole('button', { name: /^Pause downloading / }).click()
  await expect.poll(async () => (await read()).status, { timeout: 30_000 }).toBe('paused')
  await expect(page.getByText('Paused').first()).toBeVisible()

  releaseUpload()
  const deadline = Date.now() + 3_000
  while (Date.now() < deadline) {
    expect((await read()).status).toBe('paused')
    await new Promise((done) => setTimeout(done, 50))
  }
  await expect(page.getByText('Paused').first()).toBeVisible()
  await expect(page.getByRole('button', { name: /^Resume downloading / })).toBeVisible()

  await page.getByRole('button', { name: /^Resume downloading / }).click()
  await expect.poll(async () => (await read()).status, { timeout: 120_000 }).toBe('completed')
  expect(outside.completed).toHaveLength(1)
  expect(outside.completed[0]?.bytes).toBe(video.size)
  expect(uploadPosts).toBe(1)
})

test('a user pauses a download while its node uploads the files, and resuming uploads them once [spec: downloads/tasks/pause/pause-while-uploading]', async ({
  page,
  stack,
  rig,
}) => {
  const video = makeVideo(rig.workDir, VIDEO_NAME, 20)
  const seeder = await seed(rig, video, PIECE_LENGTH, 8 * 1024 * 1024)
  const outside = await startOutsideServices(rig, video, seeder)
  const proxy = await startUploadProxy(rig, outside.origin)
  const { api, downloaderId } = await prepareNodeDownloads(page, stack, rig, proxy.origin, 'Pause While Uploading E2E')
  const downloadId = await downloadTorrent(api, downloaderId)
  const read = async () =>
    (await (await api.get(`/api/downloads/${downloadId}`)).json()) as {
      status: string
    }

  await proxy.firstPart
  await page.goto('/downloads')
  await page.getByRole('button', { name: /^Pause downloading / }).click()
  await expect.poll(async () => (await read()).status, { timeout: 30_000 }).toBe('paused')
  await expect(page.getByText('Paused').first()).toBeVisible()
  expect(proxy.deletedUploadIds).toEqual(['node-e2e-1'])

  await page.getByRole('button', { name: /^Resume downloading / }).click()
  await expect.poll(async () => (await read()).status, { timeout: 120_000 }).toBe('completed')
  expect(outside.completed).toHaveLength(1)
  expect(outside.completed[0]?.bytes).toBe(video.size)
  expect(proxy.completedUploadIds).toEqual(['node-e2e-2'])
})

test('a restarted node continues its download and finishes archiving it [spec: downloads/tasks/routing/reconnect-finishes]', async ({
  page,
  stack,
  rig,
}) => {
  const video = makeVideo(rig.workDir, VIDEO_NAME, 40)
  const seeder = await seed(rig, video, PIECE_LENGTH, 256 * 1024)
  const outside = await startOutsideServices(rig, video, seeder)
  const { api, downloaderId, node } = await prepareNodeDownloads(page, stack, rig, outside.origin, 'Restart E2E')
  const downloadId = await downloadTorrent(api, downloaderId)
  const read = async () =>
    (await (await api.get(`/api/downloads/${downloadId}`)).json()) as {
      status: string
      progress: { downloadBps: number }
    }
  await expect.poll(async () => (await read()).progress.downloadBps, { timeout: 60_000 }).toBeGreaterThan(0)

  node.kill('SIGKILL')
  await expect.poll(read, { timeout: 30_000 }).toMatchObject({
    status: 'submitted',
    progress: { downloadBps: 0 },
  })
  const restarted = startAgent(rig.workDir, null, rig.nodeLog)
  rig.defer(() => restarted.kill('SIGKILL'))
  seeder.unthrottle()

  await expect.poll(async () => (await read()).status, { timeout: 120_000 }).toBe('completed')
  expect(outside.completed.at(-1)?.bytes).toBe(video.size)
})
