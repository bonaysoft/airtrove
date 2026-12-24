import { type ChildProcess, spawn, spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import type { APIRequestContext, Page } from '@playwright/test'
import { ensurePro } from './pro'
import type { Stack } from './stack'
import { test as base, expect } from './test'

export const SEED_BYTES_PER_SECOND = 768 * 1024

export interface Rig {
  workDir: string
  nodeLog: string[]
  defer: (close: () => unknown) => void
}

export const test = base.extend<{ rig: Rig }>({
  rig: async ({ page: _page }, use, testInfo) => {
    const workDir = mkdtempSync(join(tmpdir(), 'node-e2e-'))
    const nodeLog: string[] = []
    const closes: Array<() => unknown> = []
    try {
      await use({ workDir, nodeLog, defer: (close) => closes.push(close) })
    } finally {
      if (testInfo.status !== testInfo.expectedStatus && nodeLog.length > 0) {
        console.error(`--- node log ---\n${nodeLog.join('')}`)
      }
      for (const close of closes.reverse()) await close()
      rmSync(workDir, { recursive: true, force: true })
    }
  },
})

export { expect }

export async function addKnabenIndexer(api: APIRequestContext, endpoint: string): Promise<string> {
  const response = await api.post('/api/indexers', {
    data: { kind: 'knaben', endpoint, enabled: true, credentials: {}, options: {} },
  })
  expect(response.status()).toBe(201)
  const { id } = (await response.json()) as { id: string }
  return id
}

export async function addAnynabIndexer(api: APIRequestContext, endpoint: string): Promise<string> {
  const response = await api.post('/api/indexers', {
    data: { kind: 'anynab', endpoint, enabled: true, credentials: {}, options: { trusted: 'true' } },
  })
  expect(response.status(), await response.text()).toBe(201)
  const { id } = (await response.json()) as { id: string }
  return id
}

export async function addS3Storage(api: APIRequestContext, origin: string, name: string): Promise<string> {
  const response = await api.post('/api/storages', {
    data: {
      name,
      kind: 's3',
      endpoint: `${origin}/s3`,
      bucket: 'media',
      region: 'us-east-1',
      prefix: 'library',
      forcePathStyle: true,
      isDefault: true,
      isEnabled: true,
      credentials: { accessKeyId: 'e2e-access', secretAccessKey: 'e2e-secret-key' },
    },
  })
  expect(response.status(), await response.text()).toBe(201)
  return ((await response.json()) as { id: string }).id
}

export async function joinNode(api: APIRequestContext, rig: Rig, name: string) {
  const downloader = await api.post('/api/downloaders', {
    data: { description: name, kind: 'agent', credentials: {}, options: {}, enabled: true },
  })
  expect(downloader.status()).toBe(201)
  const downloaderId = ((await downloader.json()) as { id: string }).id
  const joinCode = await api.post(`/api/downloaders/${downloaderId}/join-codes`)
  expect(joinCode.status()).toBe(201)
  const { instanceUrl, joinCode: code } = (await joinCode.json()) as { instanceUrl: string; joinCode: string }
  rig.defer(() => api.delete(`/api/downloaders/${downloaderId}`))
  const node = startAgent(rig.workDir, { instanceUrl, nodeToken: code }, rig.nodeLog)
  rig.defer(() => node.kill('SIGKILL'))
  await expect
    .poll(async () => (await (await api.get(`/api/downloaders/${downloaderId}/health`)).json()).status, {
      timeout: 60_000,
    })
    .toBe('online')
  return { downloaderId, node }
}

export async function prepareNodeDownloads(page: Page, stack: Stack, rig: Rig, outsideOrigin: string, name: string) {
  return prepareDownloads(page, stack, rig, outsideOrigin, name, 'knaben')
}

export async function prepareHttpNodeDownloads(
  page: Page,
  stack: Stack,
  rig: Rig,
  outsideOrigin: string,
  name: string,
) {
  return prepareDownloads(page, stack, rig, outsideOrigin, name, 'anynab')
}

const INDEXER_ADDER = { knaben: addKnabenIndexer, anynab: addAnynabIndexer } as const

type NodeIndexer = keyof typeof INDEXER_ADDER

async function prepareDownloads(
  page: Page,
  stack: Stack,
  rig: Rig,
  outsideOrigin: string,
  name: string,
  indexer: NodeIndexer,
) {
  await ensurePro(page, stack.cloud)
  const api = page.request
  const endpoint = `${outsideOrigin}/${indexer}`
  const indexerId = await INDEXER_ADDER[indexer](api, endpoint)
  rig.defer(() => api.delete(`/api/indexers/${indexerId}`))
  const storageId = await addS3Storage(api, outsideOrigin, `${name} S3`)
  const joined = await joinNode(api, rig, `${name} node`)
  return { api, storageId, ...joined }
}

export function downloadTorrent(api: APIRequestContext, downloaderId: string): Promise<string> {
  return downloadFirstRelease(api, downloaderId)
}

export function downloadHttp(api: APIRequestContext, downloaderId: string): Promise<string> {
  return downloadFirstRelease(api, downloaderId)
}

async function downloadFirstRelease(api: APIRequestContext, downloaderId: string): Promise<string> {
  const search = await api.get('/api/torrents?q=Airtrove')
  expect(search.status()).toBe(200)
  const [candidate] = (await search.json()).items as Array<{ id: string }>
  const detail = await api.get(`/api/torrents/${encodeURIComponent(candidate?.id ?? '')}`)
  const { resourceRef } = (await detail.json()) as { resourceRef: string }
  const created = await api.post('/api/downloads', {
    headers: { 'Idempotency-Key': `e2e-${crypto.randomUUID()}` },
    data: { resourceRef, downloaderId },
  })
  expect(created.status(), await created.text()).toBe(201)
  return ((await created.json()) as { id: string }).id
}

export async function seed(rig: Rig, video: Video, pieceLength: number, bytesPerSecond?: number): Promise<Seeder> {
  const seeder = await startSeeder(rig.workDir, video, pieceLength, bytesPerSecond)
  rig.defer(() => seeder.process.kill('SIGKILL'))
  return seeder
}

export function startAgent(
  workDir: string,
  target: { instanceUrl: string; nodeToken: string } | null,
  log: string[],
): ChildProcess {
  const child = spawn(goBuild(workDir, './cmd/downloader'), [], {
    env: {
      ...process.env,
      ...(target ? { AIRTROVE_URL: target.instanceUrl, NODE_TOKEN: target.nodeToken } : {}),
      STATE_DIR: join(workDir, 'state'),
      DOWNLOAD_DIR: join(workDir, 'downloads'),
      LOG_LEVEL: 'info',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  const keep = (chunk: Buffer) => {
    log.push(chunk.toString())
    if (log.length > 400) log.shift()
  }
  child.stdout?.on('data', keep)
  child.stderr?.on('data', keep)
  return child
}

function goBuild(workDir: string, pkg: string): string {
  const binary = join(workDir, pkg.split('/').at(-1) as string)
  const build = spawnSync('go', ['build', '-o', binary, pkg], { cwd: resolve('downloader'), encoding: 'utf8' })
  if (build.status !== 0) throw new Error(`go build ${pkg} failed: ${build.stderr}`)
  return binary
}

export interface Video {
  path: string
  size: number
}

export function makeVideo(workDir: string, name: string, seconds: number): Video {
  const path = join(workDir, name)
  // biome-ignore format: one ffmpeg option per line
  const ffmpeg = spawnSync('ffmpeg', [
    '-v', 'error', '-y',
    '-f', 'lavfi', '-i', 'testsrc2=size=192x108:rate=6,noise=alls=60:allf=t',
    '-t', String(seconds),
    '-c:v', 'libvpx', '-deadline', 'realtime', '-cpu-used', '8',
    '-b:v', '1000k', '-minrate', '1000k', '-maxrate', '1000k', '-g', '12',
    '-an', '-cues_to_front', '1', '-reserve_index_space', '131072',
    path,
  ], { encoding: 'utf8' })
  if (ffmpeg.status !== 0) throw new Error(`ffmpeg failed: ${ffmpeg.error ?? ffmpeg.stderr}`)
  return { path, size: statSync(path).size }
}

export interface Seeder {
  process: ChildProcess
  infoHash: string
  peer: string
  served: Set<number>
  unthrottle: () => void
}

export async function startSeeder(
  workDir: string,
  video: Video,
  pieceLength: number,
  bytesPerSecond = SEED_BYTES_PER_SECOND,
): Promise<Seeder> {
  const binary = goBuild(workDir, './internal/e2eseeder')
  const child = spawn(
    binary,
    ['-file', video.path, '-piece-length', String(pieceLength), '-rate', String(bytesPerSecond)],
    { stdio: ['pipe', 'pipe', 'inherit'] },
  )
  const served = new Set<number>()
  const lines = createInterface({ input: child.stdout as NonNullable<typeof child.stdout> })
  const ready = new Promise<{ infoHash: string; peer: string }>((done, fail) => {
    child.once('exit', (code) => fail(new Error(`the seeder exited with ${code}`)))
    lines.on('line', (line) => {
      let event: { served?: number; infoHash?: string; peer?: string }
      try {
        event = JSON.parse(line)
      } catch {
        fail(new Error(`the seeder wrote a non-JSON line: ${line}`))
        return
      }
      if (event.served !== undefined) served.add(event.served)
      else if (event.infoHash && event.peer) done({ infoHash: event.infoHash, peer: event.peer })
    })
  })
  const unthrottle = () => void child.stdin?.write('unthrottle\n')
  return { process: child, served, unthrottle, ...(await ready) }
}
