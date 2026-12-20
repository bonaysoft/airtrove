import { env } from 'cloudflare:test'
import { app } from '@server/app'
import { createDeps } from '@server/composition'
import { encryptConnectorPayload } from '@server/modules/platform'
import { fulfilDueRequests } from '@server/modules/requests'
import type { ShareFile, StorageGateway } from '@server/modules/storage'
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { connectNode } from './node-session'
import { insertRequest, requestedItemId } from './request-rows'
import { sessionCookie, sessionInsert } from './sessions'
import { addTmdbSource } from './tmdb-source'

const INDEX = 'https://airindex-shares.test'
const STORAGE_KIND = 's3' as const
const STORAGE_ID = 'storage-1'
const MOVIE_KEY = 'tmdb:movie:9001'
const runEnv = { ...env }

type Session = { userId: string; cookie: string }

function api(path: string, session: Session, init: RequestInit = {}) {
  const headers = new Headers(init.headers)
  headers.set('cookie', session.cookie)
  if (init.body) headers.set('content-type', 'application/json')
  return app.fetch(new Request(`https://app.test${path}`, { ...init, headers }), runEnv)
}

async function signIn(name: string, role: 'user' | 'admin'): Promise<Session> {
  const userId = crypto.randomUUID()
  const token = crypto.randomUUID()
  await env.DB.batch([
    env.DB.prepare(
      'INSERT INTO users (id, name, role, disabled, created_at, updated_at) VALUES (?, ?, ?, 0, ?, ?)',
    ).bind(userId, name, role, Date.now(), Date.now()),
    sessionInsert(env.DB, userId, token),
  ])
  return { userId, cookie: await sessionCookie(token) }
}

function caps() {
  return `<?xml version="1.0" encoding="UTF-8"?>
<caps>
  <server title="AirIndex" />
  <routing version="1" kinds="movie,tv" protocols="torrent,cloudshare" />
  <searching>
    <search available="yes" supportedParams="q" />
    <movie-search available="yes" supportedParams="q" />
  </searching>
</caps>`
}

function item(attrs: Record<string, string>, inner = ''): string {
  const lines = Object.entries(attrs)
    .map(([name, value]) => `      <torznab:attr name="${name}" value="${value}" />`)
    .join('\n')
  return `    <item>
${lines}${inner ? `\n${inner}` : ''}
    </item>`
}

function feed(items: string[]): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:torznab="http://torznab.com/schemas/2015/feed">
  <channel>
${items.join('\n')}
  </channel>
</rss>`
}

const MATCHING_SHARE = item(
  {
    protocol: 'cloudshare',
    provider: STORAGE_KIND,
    passcode: 'secret-pin',
    tmdbid: '9001',
    size: '4000000000',
    seeders: '0',
  },
  `      <title>Film 9001 (2026) 1080p WEB-DL H.264</title>
      <guid>share-1080p</guid>
      <link>https://mock.test/s/share-1080p</link>`,
)

const WRONG_TITLE_SHARE = item(
  {
    protocol: 'cloudshare',
    provider: STORAGE_KIND,
    passcode: 'other-pin',
    tmdbid: '9002',
    size: '4000000000',
    seeders: '0',
  },
  `      <title>Another Film (2026) 1080p WEB-DL</title>
      <guid>share-wrong</guid>
      <link>https://mock.test/s/share-wrong</link>`,
)

const DEAD_SHARE = item(
  {
    protocol: 'cloudshare',
    provider: STORAGE_KIND,
    passcode: 'dead-pin',
    tmdbid: '9001',
    size: '4000000000',
    seeders: '0',
  },
  `      <title>Film 9001 (2026) 2160p HDR WEB-DL</title>
      <guid>share-dead</guid>
      <link>https://mock.test/s/share-dead</link>`,
)

const TORRENT_4K = item(
  {
    protocol: 'torrent',
    magneturl: 'magnet:?xt=urn:btih:0123456789abcdef0123456789abcdef01234567',
    tmdbid: '9001',
    size: '8000000000',
    seeders: '100',
  },
  `      <title>Film 9001 2160p WEB-DL HDR</title>
      <guid>torrent-4k</guid>`,
)

const MOVIE_FILE: ShareFile = { id: 'file-1', path: 'Film 9001 (2026) 1080p.mkv', sizeBytes: 4 * 1024 ** 3 }

interface GatewayBehaviour {
  files: (url: string) => ShareFile[]
  transfer?: (input: Parameters<NonNullable<StorageGateway['transferShare']>>[1]) => Promise<void>
  download?: (file: ShareFile) => { url: string; headers: Record<string, string> }
  noTransfer?: boolean
}

function mockGateway(behaviour: GatewayBehaviour): { gateway: StorageGateway; transfers: string[] } {
  const transfers: string[] = []
  const gateway: StorageGateway = {
    async probe() {},
    async createMultipartUpload() {
      return { providerUploadId: 'up', partSizeBytes: 1, partCount: 1 }
    },
    async presignUploadPart() {
      return {
        partNumber: 1,
        url: 'https://s3.mock.test/part-1',
        method: 'PUT' as const,
        expiresAt: Date.now() + 60_000,
      }
    },
    async completeMultipartUpload() {
      return { etag: null }
    },
    async abortMultipartUpload() {},
    async listFiles() {
      return { files: [], cursor: null }
    },
    async locateUpload(_config, objectKey) {
      return objectKey
    },
    shareDigest: 'md5',
    async listShareFiles(_config, input) {
      return behaviour.files(input.url)
    },
    ...(behaviour.noTransfer
      ? {}
      : {
          async transferShare(_config, input) {
            transfers.push(input.url)
            if (behaviour.transfer) await behaviour.transfer(input)
          },
        }),
    ...(behaviour.download
      ? {
          async createShareDownloadRequest(_config, input) {
            return behaviour.download?.(input.file) ?? { url: '', headers: {} }
          },
        }
      : {}),
  }
  return { gateway, transfers }
}

function swapSharedGatewayUntilTestEnds(deps: ReturnType<typeof createDeps>, gateway: StorageGateway): void {
  const registry = deps.storageGateways as Record<string, StorageGateway>
  const original = registry[STORAGE_KIND]
  registry[STORAGE_KIND] = gateway
  onTestFinished(() => {
    registry[STORAGE_KIND] = original
  })
}

function movieUpstream() {
  return async (input: RequestInfo | URL, _init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input))
    if (url.origin === 'https://api.themoviedb.org' && /^\/3\/movie\/\d+$/.test(url.pathname)) {
      const id = Number(url.pathname.match(/(\d+)$/)?.[1])
      return Response.json({
        id,
        title: `Film ${id}`,
        original_title: `Film ${id}`,
        release_date: '2026-03-01',
        poster_path: null,
      })
    }
    if (url.origin === 'https://api.themoviedb.org' && /^\/3\/movie\/\d+\/external_ids$/.test(url.pathname)) {
      return Response.json({ imdb_id: null })
    }
    return new Response(null, { status: 404 })
  }
}

async function describeMovieRequest(member: Session): Promise<string> {
  const itemId = await requestedItemId(MOVIE_KEY, 'Film 9001')
  const id = crypto.randomUUID()
  const now = Date.now()
  await insertRequest({
    id,
    userId: member.userId,
    itemId,
    status: 'approved',
    nextSearchAt: now - 1,
    at: now - 1,
  }).run()
  return id
}

async function insertDefaultStorage() {
  const sealed = await encryptConnectorPayload(runEnv.connectorCredentialsSecret, {
    accessKeyId: 'test-access-key',
    secretAccessKey: 'test-secret-key',
  })
  await env.DB.prepare(
    `INSERT INTO storages
       (id, name, kind, endpoint, bucket, region, prefix, capacity_bytes, credentials_encrypted, options_json,
        is_default, is_enabled, health_status, health_message, health_checked_at, failed_check_count,
        is_failure_alerted, created_at, updated_at, deleted_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 1, 'online', NULL, NULL, 0, 0, ?, ?, NULL)`,
  )
    .bind(
      STORAGE_ID,
      'Mock',
      STORAGE_KIND,
      'https://mock.test',
      'media',
      'auto',
      null,
      null,
      sealed,
      JSON.stringify({ directories: { movie: 'Movies' } }),
      Date.now(),
      Date.now(),
    )
    .run()
}

async function transferRows() {
  const rows = (
    await env.DB.prepare(
      'SELECT request_id, release_id, status, error, filed_at, passcode FROM share_transfers ORDER BY created_at',
    ).all()
  ).results as Array<{
    request_id: string
    release_id: string
    status: string
    error: string | null
    filed_at: number | null
    passcode: string | null
  }>
  return rows.map((row) => ({
    requestId: row.request_id,
    releaseId: row.release_id,
    status: row.status,
    error: row.error,
    filedAt: row.filed_at,
    passcode: row.passcode,
  }))
}

async function downloadCount() {
  return (await env.DB.prepare('SELECT COUNT(*) AS n FROM downloads').first<{ n: number }>())?.n ?? 0
}

async function installIndexer(admin: Session) {
  const indexer = await api('/api/indexers', admin, {
    method: 'POST',
    body: JSON.stringify({
      description: 'AirIndex',
      kind: 'torznab',
      endpoint: INDEX,
      enabled: true,
      credentials: { apiKey: 'index-key' },
      options: {},
      mediaKinds: ['video'],
    }),
  })
  expect(indexer.status).toBe(201)
}

async function configureDownloader(admin: Session) {
  const downloader = await api('/api/downloaders', admin, {
    method: 'POST',
    body: JSON.stringify({ description: 'Agent', kind: 'agent', credentials: {}, options: {}, enabled: true }),
  })
  expect(downloader.status).toBe(201)
  return ((await downloader.json()) as { id: string }).id
}

describe('a film request prefers a same-disk share [spec: requests/share-outranks-torrent]', () => {
  let admin: Session
  let member: Session

  beforeEach(async () => {
    vi.stubGlobal('fetch', movieUpstream())
    await addTmdbSource()
    await insertDefaultStorage()
    admin = await signIn('Admin', 'admin')
    member = await signIn('Member', 'user')
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('transfers a later 1080p share instead of the first 4K torrent, with the node offline, and files it once', async () => {
    await installIndexer(admin)
    const { gateway, transfers } = mockGateway({ files: () => [MOVIE_FILE] })
    const deps = createDeps(runEnv)
    deps.storageGateways = { ...(deps.storageGateways ?? {}), [STORAGE_KIND]: gateway }

    const searches: string[] = []
    const answer = movieUpstream()
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input))
      if (url.origin === INDEX && url.pathname === '/api') {
        if (url.searchParams.get('t') === 'caps') return new Response(caps())
        searches.push(url.searchParams.get('protocol') ?? '')
        if (url.searchParams.get('protocol') === 'cloudshare') return new Response(feed([MATCHING_SHARE]))
        return new Response(feed([TORRENT_4K]))
      }
      return answer(input, init)
    })

    const requestId = await describeMovieRequest(member)
    await fulfilDueRequests(deps, runEnv, Date.now())

    expect(transfers).toEqual(['https://mock.test/s/share-1080p'])
    expect(await downloadCount()).toBe(0)
    expect(searches).toEqual(['cloudshare'])
    const rows = await transferRows()
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ requestId, releaseId: 'share-1080p', status: 'completed', error: null })

    const asked = (await (await api(`/api/requests/${requestId}`, member)).json()) as { status: string }
    expect(asked.status).toBe('completed')
  })

  it('holds shares to the rules: only the matching share is transferred [spec: requests/share-same-rules]', async () => {
    await installIndexer(admin)
    const { gateway, transfers } = mockGateway({ files: () => [MOVIE_FILE] })
    const deps = createDeps(runEnv)
    deps.storageGateways = { ...(deps.storageGateways ?? {}), [STORAGE_KIND]: gateway }

    const answer = movieUpstream()
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input))
      if (url.origin === INDEX && url.pathname === '/api') {
        if (url.searchParams.get('t') === 'caps') return new Response(caps())
        if (url.searchParams.get('protocol') === 'cloudshare') {
          return new Response(feed([WRONG_TITLE_SHARE, MATCHING_SHARE]))
        }
        return new Response(feed([]))
      }
      return answer(input, init)
    })

    const requestId = await describeMovieRequest(member)
    await fulfilDueRequests(deps, runEnv, Date.now())

    expect(transfers).toEqual(['https://mock.test/s/share-1080p'])
    expect((await transferRows()).map((row) => row.releaseId)).toEqual(['share-1080p'])
    const asked = (await (await api(`/api/requests/${requestId}`, member)).json()) as { status: string }
    expect(asked.status).toBe('completed')
  })

  it('moves on to the next share when the first fails [spec: requests/share-falls-back]', async () => {
    await installIndexer(admin)
    const { gateway, transfers } = mockGateway({
      files: (url) => {
        if (url.endsWith('share-dead')) throw new Error('share gone')
        return [MOVIE_FILE]
      },
    })
    const deps = createDeps(runEnv)
    deps.storageGateways = { ...(deps.storageGateways ?? {}), [STORAGE_KIND]: gateway }

    const answer = movieUpstream()
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input))
      if (url.origin === INDEX && url.pathname === '/api') {
        if (url.searchParams.get('t') === 'caps') return new Response(caps())
        if (url.searchParams.get('protocol') === 'cloudshare') {
          return new Response(feed([DEAD_SHARE, MATCHING_SHARE]))
        }
        return new Response(feed([]))
      }
      return answer(input, init)
    })

    const requestId = await describeMovieRequest(member)
    await fulfilDueRequests(deps, runEnv, Date.now())

    expect(transfers).toEqual(['https://mock.test/s/share-1080p'])
    expect((await transferRows()).map((row) => [row.releaseId, row.status])).toEqual([
      ['share-dead', 'failed'],
      ['share-1080p', 'completed'],
    ])
    const asked = (await (await api(`/api/requests/${requestId}`, member)).json()) as { status: string }
    expect(asked.status).toBe('completed')
  })

  it('falls back to a torrent when every share fails, and keeps the passcode out of responses and logs [spec: requests/share-falls-back]', async () => {
    await installIndexer(admin)
    const downloaderId = await configureDownloader(admin)
    const session = await connectNode((path, init) => api(path, admin, init), admin.cookie, downloaderId)
    const ws = session.webSocket as WebSocket
    ws.accept()
    const next = () =>
      new Promise<string>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('Timed out waiting for the node')), 5_000)
        ws.addEventListener(
          'message',
          (event) => {
            clearTimeout(timer)
            resolve(String(event.data))
          },
          { once: true },
        )
      })
    const welcome = next()
    ws.send(JSON.stringify({ type: 'worker.hello', agentVersion: '1.0.0' }))
    await welcome

    const logged: unknown[][] = []
    for (const method of ['error', 'warn', 'info', 'log'] as const) {
      vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
        logged.push(args)
      })
    }
    const { gateway } = mockGateway({
      files: () => {
        throw new Error('share gone')
      },
    })
    const deps = createDeps(runEnv)
    deps.storageGateways = { ...(deps.storageGateways ?? {}), [STORAGE_KIND]: gateway }

    const answer = movieUpstream()
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input))
      if (url.origin === INDEX && url.pathname === '/api') {
        if (url.searchParams.get('t') === 'caps') return new Response(caps())
        if (url.searchParams.get('protocol') === 'cloudshare') {
          return new Response(feed([DEAD_SHARE]))
        }
        return new Response(feed([TORRENT_4K]))
      }
      return answer(input, init)
    })

    const requestId = await describeMovieRequest(member)
    const assigned = next()
    await fulfilDueRequests(deps, runEnv, Date.now())

    const task = JSON.parse(await assigned) as { type: string; resource: { uri: string; sourceType: string } }
    expect(task).toMatchObject({
      type: 'task.assign',
      resource: { sourceType: 'magnet', uri: 'magnet:?xt=urn:btih:0123456789abcdef0123456789abcdef01234567' },
    })

    const rows = await transferRows()
    expect(rows[0]).toMatchObject({ status: 'failed', releaseId: 'share-dead' })
    for (const args of logged) for (const arg of args) expect(String(arg)).not.toContain('dead-pin')

    const asked = (await (await api(`/api/requests/${requestId}?include=download`, member)).json()) as {
      status: string
      download: { status: string } | null
    }
    expect(asked.status).toBe('approved')
    expect(asked.download?.status).toBe('submitted')
    ws.close(1000, 'done')
  })
})

describe('a film request downloads a readable share [spec: requests/share-downloads]', () => {
  let admin: Session
  let member: Session

  beforeEach(async () => {
    vi.stubGlobal('fetch', movieUpstream())
    await addTmdbSource()
    await insertDefaultStorage()
    admin = await signIn('Admin', 'admin')
    member = await signIn('Member', 'user')
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('hands the node a proxy source with no passcode when the drive can read but not transfer', async () => {
    await installIndexer(admin)
    const downloaderId = await configureDownloader(admin)
    const session = await connectNode((path, init) => api(path, admin, init), admin.cookie, downloaderId)
    const ws = session.webSocket as WebSocket
    ws.accept()
    const next = () =>
      new Promise<string>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('Timed out waiting for the node')), 5_000)
        ws.addEventListener(
          'message',
          (event) => {
            clearTimeout(timer)
            resolve(String(event.data))
          },
          { once: true },
        )
      })
    const welcome = next()
    ws.send(JSON.stringify({ type: 'worker.hello', agentVersion: '1.0.0' }))
    await welcome

    const { gateway } = mockGateway({
      files: () => [MOVIE_FILE],
      download: () => ({ url: 'https://dl.quark.cn/file', headers: { Cookie: 'private' } }),
      noTransfer: true,
    })
    const deps = createDeps(runEnv)
    deps.storageGateways = { ...(deps.storageGateways ?? {}), [STORAGE_KIND]: gateway }

    const answer = movieUpstream()
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input))
      if (url.origin === INDEX && url.pathname === '/api') {
        if (url.searchParams.get('t') === 'caps') return new Response(caps())
        if (url.searchParams.get('protocol') === 'cloudshare') return new Response(feed([MATCHING_SHARE]))
        return new Response(feed([]))
      }
      return answer(input, init)
    })

    const requestId = await describeMovieRequest(member)
    const assigned = next()
    await fulfilDueRequests(deps, runEnv, Date.now())

    const task = JSON.parse(await assigned) as { type: string; resource: { uri: string; sourceType: string } }
    expect(task).toMatchObject({ type: 'task.assign', resource: { sourceType: 'http' } })
    expect(task.resource.uri).toMatch(/\/downloads\/[0-9a-f-]+\/share-source\?token=shs_/)
    expect(task.resource.uri).not.toContain('secret-pin')

    const rows = await transferRows()
    expect(rows).toHaveLength(0)
    const asked = (await (await api(`/api/requests/${requestId}?include=download`, member)).json()) as {
      status: string
      download: { status: string } | null
    }
    expect(asked.status).toBe('approved')
    expect(asked.download?.status).toBe('submitted')
    const row = await env.DB.prepare('SELECT spec_json FROM downloads WHERE request_id = ?')
      .bind(requestId)
      .first<{ spec_json: string }>()
    const spec = JSON.parse(row?.spec_json ?? '{}') as {
      uri: string
      shareSource: { passcode: string | null }
    }
    expect(spec.uri).toMatch(/\/downloads\/[0-9a-f-]+\/share-source$/)
    expect(spec.shareSource.passcode).toBe('secret-pin')
    ws.close(1000, 'done')
  })

  it('reads the share bytes through the token-bound proxy and archives them [spec: requests/share-downloads]', async () => {
    await installIndexer(admin)
    const downloaderId = await configureDownloader(admin)
    const session = await connectNode((path, init) => api(path, admin, init), admin.cookie, downloaderId)
    const ws = session.webSocket as WebSocket
    ws.accept()
    const next = () =>
      new Promise<string>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('Timed out waiting for the node')), 5_000)
        ws.addEventListener(
          'message',
          (event) => {
            clearTimeout(timer)
            resolve(String(event.data))
          },
          { once: true },
        )
      })
    const welcome = next()
    ws.send(JSON.stringify({ type: 'worker.hello', agentVersion: '1.0.0' }))
    await welcome

    const bytes = Uint8Array.from([0x46, 0x69, 0x6c, 0x6d, 0x00, 0x01, 0x02, 0x03])
    const { gateway } = mockGateway({
      files: () => [MOVIE_FILE],
      download: () => ({ url: 'https://dl.quark.cn/file', headers: {} }),
      noTransfer: true,
    })
    const deps = createDeps(runEnv)
    swapSharedGatewayUntilTestEnds(deps, gateway)

    const answer = movieUpstream()
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = input instanceof Request ? input : new Request(input, init)
      const url = new URL(request.url)
      if (url.origin === INDEX && url.pathname === '/api') {
        if (url.searchParams.get('t') === 'caps') return new Response(caps())
        if (url.searchParams.get('protocol') === 'cloudshare') return new Response(feed([MATCHING_SHARE]))
        return new Response(feed([]))
      }
      if (url.origin === 'https://dl.quark.cn') return new Response(bytes)
      if (url.origin === 'https://s3.mock.test') {
        if (request.method === 'PUT') return new Response(null, { headers: { ETag: '"part-1"' } })
      }
      return answer(input, init)
    })

    await describeMovieRequest(member)
    const assigned = next()
    await fulfilDueRequests(deps, runEnv, Date.now())

    const task = JSON.parse(await assigned) as {
      downloadId: string
      uploadToken: string
      resource: { uri: string }
    }
    expect(task.resource.uri).toMatch(/\/downloads\/[0-9a-f-]+\/share-source\?token=shs_/)
    expect(task.resource.uri).not.toContain('secret-pin')

    const read = await app.fetch(new Request(task.resource.uri), runEnv)
    expect(read.status).toBe(200)
    expect(new Uint8Array(await read.arrayBuffer())).toEqual(bytes)

    const stripped = task.resource.uri.replace(/\?token=.*$/, '')
    expect((await app.fetch(new Request(stripped), runEnv)).status).toBe(401)

    const auth = { Authorization: `Bearer ${task.uploadToken}`, 'Content-Type': 'application/json' }
    const manifest = await app.fetch(
      new Request(`https://app.test/api/downloads/${task.downloadId}/manifest`, {
        method: 'PUT',
        headers: auth,
        body: JSON.stringify({ files: [{ path: MOVIE_FILE.path, sizeBytes: MOVIE_FILE.sizeBytes, fileIdx: 0 }] }),
      }),
      runEnv,
    )
    expect(manifest.status).toBe(200)
    const { files } = (await manifest.json()) as {
      files: Array<{ upload: { id: string; parts: Array<{ url: string }> } }>
    }
    expect(files[0].upload.parts[0].url).toBe('https://s3.mock.test/part-1')
    const part = await fetch('https://s3.mock.test/part-1', { method: 'PUT', body: bytes })
    const completion = await app.fetch(
      new Request(`https://app.test/api/downloads/${task.downloadId}/uploads/${files[0].upload.id}/completion`, {
        method: 'PUT',
        headers: auth,
        body: JSON.stringify({ parts: [{ partNumber: 1, etag: part.headers.get('ETag') }] }),
      }),
      runEnv,
    )
    expect(completion.status).toBe(201)

    const row = await env.DB.prepare('SELECT status, result_object_id FROM downloads WHERE id = ?')
      .bind(task.downloadId)
      .first<{ status: string; result_object_id: string | null }>()
    expect(row?.status).toBe('completed')
    expect(row?.result_object_id).toMatch(/Movies\//)
    ws.close(1000, 'done')
  })

  it('downloads and archives every volume of a multi-part film before completing [spec: requests/share-multipart]', async () => {
    await installIndexer(admin)
    const downloaderId = await configureDownloader(admin)
    const session = await connectNode((path, init) => api(path, admin, init), admin.cookie, downloaderId)
    const ws = session.webSocket as WebSocket
    ws.accept()
    const next = () =>
      new Promise<string>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('Timed out waiting for the node')), 5_000)
        ws.addEventListener(
          'message',
          (event) => {
            clearTimeout(timer)
            resolve(String(event.data))
          },
          { once: true },
        )
      })
    const welcome = next()
    ws.send(JSON.stringify({ type: 'worker.hello', agentVersion: '1.0.0' }))
    await welcome

    const CD1: ShareFile = { id: 'file-cd1', path: 'Film 9001 (2026) CD1.mkv', sizeBytes: 4 * 1024 ** 3 }
    const CD2: ShareFile = { id: 'file-cd2', path: 'Film 9001 (2026) CD2.mkv', sizeBytes: 4 * 1024 ** 3 }
    const cd1Bytes = Uint8Array.from([0x00, 0x01, 0x02, 0x03])
    const cd2Bytes = Uint8Array.from([0x04, 0x05, 0x06, 0x07])
    const { gateway } = mockGateway({
      files: () => [CD1, CD2],
      download: (file) => ({ url: `https://dl.quark.cn/file/${file.id}`, headers: {} }),
      noTransfer: true,
    })
    const deps = createDeps(runEnv)
    swapSharedGatewayUntilTestEnds(deps, gateway)

    const answer = movieUpstream()
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = input instanceof Request ? input : new Request(input, init)
      const url = new URL(request.url)
      if (url.origin === INDEX && url.pathname === '/api') {
        if (url.searchParams.get('t') === 'caps') return new Response(caps())
        if (url.searchParams.get('protocol') === 'cloudshare') return new Response(feed([MATCHING_SHARE]))
        return new Response(feed([]))
      }
      if (url.origin === 'https://dl.quark.cn') {
        return new Response(url.pathname.endsWith('/file-cd1') ? cd1Bytes : cd2Bytes)
      }
      if (url.origin === 'https://s3.mock.test') {
        if (request.method === 'PUT') return new Response(null, { headers: { ETag: '"part-1"' } })
      }
      return answer(input, init)
    })

    await describeMovieRequest(member)
    const assigned = next()
    await fulfilDueRequests(deps, runEnv, Date.now())

    const task = JSON.parse(await assigned) as {
      downloadId: string
      uploadToken: string
      resource: { uri: string; files: Array<{ path: string; sizeBytes: number; uri: string }> }
    }
    expect(task.resource.files).toHaveLength(2)
    expect(task.resource.uri).toBe(task.resource.files[0].uri)
    for (const file of task.resource.files) {
      expect(file.uri).toMatch(/\/downloads\/[0-9a-f-]+\/share-source\?token=shs_/)
      expect(file.uri).not.toContain('secret-pin')
    }

    const readCD1 = await app.fetch(new Request(task.resource.files[0].uri), runEnv)
    expect(readCD1.status).toBe(200)
    expect(new Uint8Array(await readCD1.arrayBuffer())).toEqual(cd1Bytes)
    const readCD2 = await app.fetch(new Request(task.resource.files[1].uri), runEnv)
    expect(readCD2.status).toBe(200)
    expect(new Uint8Array(await readCD2.arrayBuffer())).toEqual(cd2Bytes)

    const auth = { Authorization: `Bearer ${task.uploadToken}`, 'Content-Type': 'application/json' }
    const manifest = await app.fetch(
      new Request(`https://app.test/api/downloads/${task.downloadId}/manifest`, {
        method: 'PUT',
        headers: auth,
        body: JSON.stringify({
          files: [
            { path: CD1.path, sizeBytes: CD1.sizeBytes, fileIdx: 0 },
            { path: CD2.path, sizeBytes: CD2.sizeBytes, fileIdx: 1 },
          ],
        }),
      }),
      runEnv,
    )
    expect(manifest.status).toBe(200)
    const { files } = (await manifest.json()) as {
      files: Array<{ upload: { id: string; parts: Array<{ url: string }> } }>
    }
    expect(files).toHaveLength(2)
    for (const [index, file] of files.entries()) {
      const part = await fetch('https://s3.mock.test/part-1', {
        method: 'PUT',
        body: index === 0 ? cd1Bytes : cd2Bytes,
      })
      const completion = await app.fetch(
        new Request(`https://app.test/api/downloads/${task.downloadId}/uploads/${file.upload.id}/completion`, {
          method: 'PUT',
          headers: auth,
          body: JSON.stringify({ parts: [{ partNumber: 1, etag: part.headers.get('ETag') }] }),
        }),
        runEnv,
      )
      expect(completion.status).toBe(201)
    }

    const row = await env.DB.prepare('SELECT status, result_object_id FROM downloads WHERE id = ?')
      .bind(task.downloadId)
      .first<{ status: string; result_object_id: string | null }>()
    expect(row?.status).toBe('completed')
    expect(row?.result_object_id).toMatch(/Movies\//)
    ws.close(1000, 'done')
  })

  it('refuses the manifest a node without resource.files support would report for the first volume only [spec: requests/share-multipart]', async () => {
    await installIndexer(admin)
    const downloaderId = await configureDownloader(admin)
    const session = await connectNode((path, init) => api(path, admin, init), admin.cookie, downloaderId)
    const ws = session.webSocket as WebSocket
    ws.accept()
    const next = () =>
      new Promise<string>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('Timed out waiting for the node')), 5_000)
        ws.addEventListener(
          'message',
          (event) => {
            clearTimeout(timer)
            resolve(String(event.data))
          },
          { once: true },
        )
      })
    const welcome = next()
    ws.send(JSON.stringify({ type: 'worker.hello', agentVersion: '1.0.0' }))
    await welcome

    const CD1: ShareFile = { id: 'file-cd1', path: 'Film 9001 (2026) CD1.mkv', sizeBytes: 4 * 1024 ** 3 }
    const CD2: ShareFile = { id: 'file-cd2', path: 'Film 9001 (2026) CD2.mkv', sizeBytes: 4 * 1024 ** 3 }
    const { gateway } = mockGateway({
      files: () => [CD1, CD2],
      download: (file) => ({ url: `https://dl.quark.cn/file/${file.id}`, headers: {} }),
      noTransfer: true,
    })
    const deps = createDeps(runEnv)
    swapSharedGatewayUntilTestEnds(deps, gateway)

    const answer = movieUpstream()
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input))
      if (url.origin === INDEX && url.pathname === '/api') {
        if (url.searchParams.get('t') === 'caps') return new Response(caps())
        if (url.searchParams.get('protocol') === 'cloudshare') return new Response(feed([MATCHING_SHARE]))
        return new Response(feed([]))
      }
      return answer(input, init)
    })

    await describeMovieRequest(member)
    const assigned = next()
    await fulfilDueRequests(deps, runEnv, Date.now())

    const task = JSON.parse(await assigned) as {
      downloadId: string
      uploadToken: string
      resource: { files: Array<{ path: string }> }
    }
    expect(task.resource.files).toHaveLength(2)

    const auth = { Authorization: `Bearer ${task.uploadToken}`, 'Content-Type': 'application/json' }
    const manifest = await app.fetch(
      new Request(`https://app.test/api/downloads/${task.downloadId}/manifest`, {
        method: 'PUT',
        headers: auth,
        body: JSON.stringify({ files: [{ path: CD1.path, sizeBytes: CD1.sizeBytes, fileIdx: 0 }] }),
      }),
      runEnv,
    )
    expect(manifest.status).toBe(409)

    const row = await env.DB.prepare('SELECT status FROM downloads WHERE id = ?')
      .bind(task.downloadId)
      .first<{ status: string }>()
    expect(row?.status).not.toBe('completed')
    ws.close(1000, 'done')
  })
})
