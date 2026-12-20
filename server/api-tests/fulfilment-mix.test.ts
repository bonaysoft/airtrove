import { env } from 'cloudflare:test'
import { app } from '@server/app'
import { createDeps } from '@server/composition'
import { encryptConnectorPayload } from '@server/modules/platform'
import { fulfilDueRequests } from '@server/modules/requests'
import type { ShareFile, StorageGateway } from '@server/modules/storage'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { connectNode } from './node-session'
import { insertRequest, requestedItemId } from './request-rows'
import { sessionCookie, sessionInsert } from './sessions'
import { addTmdbSource } from './tmdb-source'

const INDEX = 'https://airindex-mix.test'
const TARGET_KIND = '123pan' as const
const TARGET_ID = 'storage-123pan'
const SOURCE_KIND = 'quark' as const
const SOURCE_ID = 'storage-quark'
const MOVIE_KEY = 'tmdb:movie:9003'
const runEnv = { ...env }

const MD5_HELD = '11'.repeat(16)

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

const SAME_DISK_SHARE = item(
  {
    protocol: 'cloudshare',
    provider: TARGET_KIND,
    passcode: 'same-pin',
    tmdbid: '9003',
    size: '4000000000',
    seeders: '80',
  },
  `      <title>Film 9003 (2026) 1080p WEB-DL H.264</title>
      <guid>share-same</guid>
      <link>https://mock.test/s/share-same</link>`,
)

const CROSS_SHARE = item(
  {
    protocol: 'cloudshare',
    provider: SOURCE_KIND,
    passcode: 'cross-pin',
    tmdbid: '9003',
    size: '4000000000',
    seeders: '50',
  },
  `      <title>Film 9003 (2026) 1080p WEB-DL H.264</title>
      <guid>share-cross</guid>
      <link>https://mock.test/s/share-cross</link>`,
)

const READABLE_SHARE_4K = item(
  {
    protocol: 'cloudshare',
    provider: SOURCE_KIND,
    passcode: 'read-pin',
    tmdbid: '9003',
    size: '8000000000',
    seeders: '40',
  },
  `      <title>Film 9003 2160p WEB-DL HDR</title>
      <guid>share-readable</guid>
      <link>https://mock.test/s/share-readable</link>`,
)

const TORRENT_4K = item(
  {
    protocol: 'torrent',
    magneturl: 'magnet:?xt=urn:btih:0123456789abcdef0123456789abcdef01234567',
    tmdbid: '9003',
    size: '8000000000',
    seeders: '100',
  },
  `      <title>Film 9003 2160p WEB-DL HDR</title>
      <guid>torrent-4k</guid>`,
)

const TORRENT_1080 = item(
  {
    protocol: 'torrent',
    magneturl: 'magnet:?xt=urn:btih:fedcba9876543210fedcba9876543210fedcba98',
    tmdbid: '9003',
    size: '4000000000',
    seeders: '90',
  },
  `      <title>Film 9003 (2026) 1080p WEB-DL H.264</title>
      <guid>torrent-1080</guid>`,
)

const held = new Set<string>([MD5_HELD])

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
  const itemId = await requestedItemId(MOVIE_KEY, 'Film 9003')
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

async function insertStorage(input: { id: string; name: string; kind: '123pan' | 'quark'; isDefault: boolean }) {
  const sealed = await encryptConnectorPayload(runEnv.connectorCredentialsSecret, { driveSession: 'test-token' })
  await env.DB.prepare(
    `INSERT INTO storages
       (id, name, kind, endpoint, bucket, region, prefix, capacity_bytes, credentials_encrypted, options_json,
        is_default, is_enabled, health_status, health_message, health_checked_at, failed_check_count,
        is_failure_alerted, created_at, updated_at, deleted_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 'online', NULL, NULL, 0, 0, ?, ?, NULL)`,
  )
    .bind(
      input.id,
      input.name,
      input.kind,
      `https://${input.kind}.mock.test`,
      'media',
      'auto',
      null,
      null,
      sealed,
      JSON.stringify({ directories: { movie: 'Movies' } }),
      input.isDefault ? 1 : 0,
      Date.now(),
      Date.now(),
    )
    .run()
}

async function transferRows() {
  const rows = (
    await env.DB.prepare(
      'SELECT request_id, release_id, status, error, filed_at FROM share_transfers ORDER BY created_at',
    ).all()
  ).results as Array<{
    request_id: string
    release_id: string
    status: string
    error: string | null
    filed_at: number | null
  }>
  return rows.map((row) => ({
    requestId: row.request_id,
    releaseId: row.release_id,
    status: row.status,
    error: row.error,
    filedAt: row.filed_at,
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

async function connectOnlineNode(admin: Session): Promise<WebSocket> {
  const downloader = await api('/api/downloaders', admin, {
    method: 'POST',
    body: JSON.stringify({ description: 'Agent', kind: 'agent', credentials: {}, options: {}, enabled: true }),
  })
  expect(downloader.status).toBe(201)
  const downloaderId = ((await downloader.json()) as { id: string }).id
  const session = await connectNode((path, init) => api(path, admin, init), admin.cookie, downloaderId)
  const ws = session.webSocket as WebSocket
  ws.accept()
  const welcome = new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Timed out waiting for the node')), 5_000)
    ws.addEventListener(
      'message',
      () => {
        clearTimeout(timer)
        resolve()
      },
      { once: true },
    )
  })
  ws.send(JSON.stringify({ type: 'worker.hello', agentVersion: '1.0.0' }))
  await welcome
  return ws
}

function targetGateway(behaviour: { transferShare?: (url: string) => Promise<void> } = {}): StorageGateway {
  return {
    digests: { algorithms: ['md5'] },
    async probe() {},
    shareDigest: 'md5',
    async listShareFiles(_config, input) {
      if (input.url.endsWith('share-same')) {
        return [{ id: 'same-file', path: 'Film 9003 (2026) 1080p.mkv', sizeBytes: 4 * 1024 ** 3 }]
      }
      return []
    },
    async transferShare(_config, input) {
      if (behaviour.transferShare) return behaviour.transferShare(input.url)
    },
    async createMultipartUpload(_config, input) {
      const md5 = input.digests?.md5
      if (md5 && held.has(md5)) return { providerUploadId: 'up', instant: true, resultEtag: md5 }
      return { providerUploadId: 'up', partSizeBytes: 1, partCount: 1 }
    },
    async presignUploadPart() {
      return { partNumber: 1, url: '', method: 'PUT' as const, expiresAt: Date.now() + 60_000 }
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
  }
}

function sourceGateway(filesFor: (url: string) => ShareFile[]): StorageGateway {
  return {
    ...targetGateway(),
    digests: undefined,
    transferShare: undefined,
    shareDigest: 'md5',
    listShareFiles: async (_config, input) => filesFor(input.url),
  }
}

describe('a film request mixes same-disk, cross-disk and ordinary candidates [spec: requests/cross-disk-instant]', () => {
  let admin: Session
  let member: Session

  beforeEach(async () => {
    held.clear()
    held.add(MD5_HELD)
    vi.stubGlobal('fetch', movieUpstream())
    await addTmdbSource()
    await insertStorage({ id: TARGET_ID, name: '123 Pan', kind: TARGET_KIND, isDefault: true })
    await insertStorage({ id: SOURCE_ID, name: 'Quark', kind: SOURCE_KIND, isDefault: false })
    admin = await signIn('Admin', 'admin')
    member = await signIn('Member', 'user')
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('falls through a same-disk failure to a cross-drive hit with zero downloads', async () => {
    await installIndexer(admin)
    const deps = createDeps(runEnv)
    deps.storageGateways = {
      ...(deps.storageGateways ?? {}),
      [TARGET_KIND]: targetGateway({
        async transferShare() {
          throw new Error('same-disk transfer failed')
        },
      }),
      [SOURCE_KIND]: sourceGateway(() => [
        {
          id: 'cross-file',
          path: 'Film 9003 (2026) 1080p.mkv',
          sizeBytes: 4 * 1024 ** 3,
          digest: { algorithm: 'md5', value: MD5_HELD },
        },
      ]),
    }

    const answer = movieUpstream()
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input))
      if (url.origin === INDEX && url.pathname === '/api') {
        if (url.searchParams.get('t') === 'caps') return new Response(caps())
        if (url.searchParams.get('protocol') === 'cloudshare') return new Response(feed([SAME_DISK_SHARE, CROSS_SHARE]))
        return new Response(feed([TORRENT_4K]))
      }
      return answer(input, init)
    })

    const requestId = await describeMovieRequest(member)
    await fulfilDueRequests(deps, runEnv, Date.now())

    expect(await downloadCount()).toBe(0)
    expect((await transferRows()).map((row) => [row.releaseId, row.status])).toEqual([
      ['share-same', 'failed'],
      ['share-cross', 'completed'],
    ])
    const asked = (await (await api(`/api/requests/${requestId}`, member)).json()) as { status: string }
    expect(asked.status).toBe('completed')
  })

  it('picks one ordinary candidate and dispatches once when every fast path misses', async () => {
    await installIndexer(admin)
    const ws = await connectOnlineNode(admin)
    const assigned = new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Timed out waiting for the node assignment')), 5_000)
      ws.addEventListener(
        'message',
        (event) => {
          clearTimeout(timer)
          resolve(String(event.data))
        },
        { once: true },
      )
    })

    const deps = createDeps(runEnv)
    const quarkGateway = sourceGateway((url) => {
      if (url.endsWith('share-readable')) {
        return [{ id: 'read-file', path: 'Film 9003 2160p.mkv', sizeBytes: 8 * 1024 ** 3 }]
      }
      return []
    })
    Object.assign(quarkGateway, {
      async createShareDownloadRequest() {
        return { url: 'https://dl.quark.cn/read-file', headers: {} }
      },
    })
    deps.storageGateways = {
      ...(deps.storageGateways ?? {}),
      [TARGET_KIND]: targetGateway({
        async transferShare() {
          throw new Error('same-disk transfer failed')
        },
      }),
      [SOURCE_KIND]: quarkGateway,
    }

    const answer = movieUpstream()
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input))
      if (url.origin === INDEX && url.pathname === '/api') {
        if (url.searchParams.get('t') === 'caps') return new Response(caps())
        if (url.searchParams.get('protocol') === 'cloudshare') {
          return new Response(feed([SAME_DISK_SHARE, READABLE_SHARE_4K]))
        }
        return new Response(feed([TORRENT_1080]))
      }
      return answer(input, init)
    })

    const requestId = await describeMovieRequest(member)
    await fulfilDueRequests(deps, runEnv, Date.now())

    const task = JSON.parse(await assigned) as { type: string; resource: { uri: string; sourceType: string } }
    expect(task).toMatchObject({ type: 'task.assign', resource: { sourceType: 'http' } })
    expect(task.resource.uri).toMatch(/\/downloads\/[0-9a-f-]+\/share-source\?token=shs_/)
    expect(task.resource.uri).not.toContain('read-pin')

    expect(await downloadCount()).toBe(1)
    const row = await env.DB.prepare('SELECT spec_json FROM downloads WHERE request_id = ?')
      .bind(requestId)
      .first<{ spec_json: string }>()
    const spec = JSON.parse(row?.spec_json ?? '{}') as { shareSource: { releaseId: string; passcode: string } }
    expect(spec.shareSource.releaseId).toBe('share-readable')
    expect(spec.shareSource.passcode).toBe('read-pin')

    expect((await transferRows()).map((row) => [row.releaseId, row.status])).toEqual([
      ['share-same', 'failed'],
      ['share-readable', 'failed'],
    ])
    ws.close(1000, 'done')
  })
})
