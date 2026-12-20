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

const INDEX = 'https://airindex.test'
const TARGET_KIND = '123pan' as const
const TARGET_ID = 'storage-123pan'
const SOURCE_KIND = 'quark' as const
const SOURCE_ID = 'storage-quark'
const MOVIE_KEY = 'tmdb:movie:9002'
const runEnv = { ...env }

const MD5_PART1 = '11'.repeat(16)
const MD5_PART2 = '22'.repeat(16)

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

const SHARE_BAD = item(
  {
    protocol: 'cloudshare',
    provider: SOURCE_KIND,
    passcode: 'bad-pin',
    tmdbid: '9002',
    size: '4000000000',
    seeders: '100',
  },
  `      <title>Film 9002 (2026) 1080p WEB-DL H.264</title>
      <guid>share-bad</guid>
      <link>https://mock.test/s/share-bad</link>`,
)

const SHARE_GOOD = item(
  {
    protocol: 'cloudshare',
    provider: SOURCE_KIND,
    passcode: 'good-pin',
    tmdbid: '9002',
    size: '4000000000',
    seeders: '50',
  },
  `      <title>Film 9002 (2026) 1080p WEB-DL H.264</title>
      <guid>share-good</guid>
      <link>https://mock.test/s/share-good</link>`,
)

const TORRENT_4K = item(
  {
    protocol: 'torrent',
    magneturl: 'magnet:?xt=urn:btih:0123456789abcdef0123456789abcdef01234567',
    tmdbid: '9002',
    size: '8000000000',
    seeders: '100',
  },
  `      <title>Film 9002 2160p WEB-DL HDR</title>
      <guid>torrent-4k</guid>`,
)

const held = new Set<string>([MD5_PART1])

function targetGateway(seen?: Map<string, number>): StorageGateway {
  return {
    digests: { algorithms: ['md5'] },
    async probe() {},
    async createMultipartUpload(_config, input) {
      const md5 = input.digests?.md5
      if (seen && md5) seen.set(md5, (seen.get(md5) ?? 0) + 1)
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
    shareDigests: ['md5'],
    async listShareFiles(_config, input) {
      return filesFor(input.url)
    },
  }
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
  const itemId = await requestedItemId(MOVIE_KEY, 'Film 9002')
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
      'SELECT request_id, release_id, status, error, filed_at, progress_json FROM share_transfers ORDER BY created_at',
    ).all()
  ).results as Array<{
    request_id: string
    release_id: string
    status: string
    error: string | null
    filed_at: number | null
    progress_json: string | null
  }>
  return rows.map((row) => ({
    requestId: row.request_id,
    releaseId: row.release_id,
    status: row.status,
    error: row.error,
    filedAt: row.filed_at,
    progress: row.progress_json ? (JSON.parse(row.progress_json) as Record<string, unknown>) : {},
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

describe('a film request reuses a cross-drive share by digest [spec: requests/cross-disk-instant]', () => {
  let admin: Session
  let member: Session

  beforeEach(async () => {
    held.clear()
    held.add(MD5_PART1)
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

  it('falls through a cross-drive miss to the next candidate and files it with no download', async () => {
    await installIndexer(admin)
    const deps = createDeps(runEnv)
    deps.storageGateways = {
      ...(deps.storageGateways ?? {}),
      [TARGET_KIND]: targetGateway(),
      [SOURCE_KIND]: sourceGateway((url) => {
        if (url.endsWith('share-bad')) {
          return [
            {
              id: 'bad-file',
              path: 'Film 9002 (2026) 1080p.mkv',
              sizeBytes: 4 * 1024 ** 3,
              digests: [{ algorithm: 'sha256', value: 'ff'.repeat(32) }],
            },
          ]
        }
        return [
          {
            id: 'good-file',
            path: 'Film 9002 (2026) 1080p.mkv',
            sizeBytes: 4 * 1024 ** 3,
            digests: [{ algorithm: 'md5', value: MD5_PART1 }],
          },
        ]
      }),
    }

    const answer = movieUpstream()
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input))
      if (url.origin === INDEX && url.pathname === '/api') {
        if (url.searchParams.get('t') === 'caps') return new Response(caps())
        if (url.searchParams.get('protocol') === 'cloudshare') return new Response(feed([SHARE_BAD, SHARE_GOOD]))
        return new Response(feed([TORRENT_4K]))
      }
      return answer(input, init)
    })

    const requestId = await describeMovieRequest(member)
    await fulfilDueRequests(deps, runEnv, Date.now())

    expect(await downloadCount()).toBe(0)
    expect((await transferRows()).map((row) => [row.releaseId, row.status])).toEqual([
      ['share-bad', 'failed'],
      ['share-good', 'completed'],
    ])
    const asked = (await (await api(`/api/requests/${requestId}`, member)).json()) as { status: string }
    expect(asked.status).toBe('completed')
  })

  it('resumes a partially-transferred cross-drive share on the next search without rewriting the confirmed part', async () => {
    // [spec: requests/cross-disk-instant-resumes]
    await installIndexer(admin)
    const deps = createDeps(runEnv)
    deps.storageGateways = {
      ...(deps.storageGateways ?? {}),
      [TARGET_KIND]: targetGateway(),
      [SOURCE_KIND]: sourceGateway(() => [
        {
          id: 'cd1',
          path: 'Film 9002 (2026) CD1.mkv',
          sizeBytes: 2 * 1024 ** 3,
          digests: [{ algorithm: 'md5', value: MD5_PART1 }],
        },
        {
          id: 'cd2',
          path: 'Film 9002 (2026) CD2.mkv',
          sizeBytes: 2 * 1024 ** 3,
          digests: [{ algorithm: 'md5', value: MD5_PART2 }],
        },
      ]),
    }

    const twoPartShare = item(
      {
        protocol: 'cloudshare',
        provider: SOURCE_KIND,
        passcode: 'parts-pin',
        tmdbid: '9002',
        size: '4000000000',
        seeders: '10',
      },
      `      <title>Film 9002 (2026) 1080p WEB-DL H.264</title>
      <guid>share-parts</guid>
      <link>https://mock.test/s/share-parts</link>`,
    )

    const answer = movieUpstream()
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input))
      if (url.origin === INDEX && url.pathname === '/api') {
        if (url.searchParams.get('t') === 'caps') return new Response(caps())
        if (url.searchParams.get('protocol') === 'cloudshare') return new Response(feed([twoPartShare]))
        return new Response(feed([]))
      }
      return answer(input, init)
    })

    const requestId = await describeMovieRequest(member)

    await fulfilDueRequests(deps, runEnv, Date.now())
    const afterFirst = await transferRows()
    expect(afterFirst).toHaveLength(1)
    expect(afterFirst[0]).toMatchObject({ releaseId: 'share-parts', status: 'failed' })
    expect(Object.keys(afterFirst[0].progress)).toHaveLength(1)
    expect(await downloadCount()).toBe(0)

    held.add(MD5_PART2)
    await env.DB.prepare('UPDATE requests SET next_search_at = ? WHERE id = ?')
      .bind(Date.now() - 1, requestId)
      .run()
    await fulfilDueRequests(deps, runEnv, Date.now())

    const afterRetry = await transferRows()
    expect(afterRetry[0]).toMatchObject({ releaseId: 'share-parts', status: 'completed' })
    expect(Object.keys(afterRetry[0].progress)).toHaveLength(2)
    expect(await downloadCount()).toBe(0)
    const asked = (await (await api(`/api/requests/${requestId}`, member)).json()) as { status: string }
    expect(asked.status).toBe('completed')
  })

  it('keeps a confirmed part and waits instead of downloading the whole film when a later part misses [spec: requests/cross-disk-instant-partial-miss]', async () => {
    await installIndexer(admin)
    const ws = await connectOnlineNode(admin)
    const deps = createDeps(runEnv)
    const seen = new Map<string, number>()
    deps.storageGateways = {
      ...(deps.storageGateways ?? {}),
      [TARGET_KIND]: targetGateway(seen),
      [SOURCE_KIND]: sourceGateway(() => [
        {
          id: 'cd1',
          path: 'Film 9002 (2026) CD1.mkv',
          sizeBytes: 2 * 1024 ** 3,
          digests: [{ algorithm: 'md5', value: MD5_PART1 }],
        },
        {
          id: 'cd2',
          path: 'Film 9002 (2026) CD2.mkv',
          sizeBytes: 2 * 1024 ** 3,
          digests: [{ algorithm: 'md5', value: MD5_PART2 }],
        },
      ]),
    }

    const twoPartShare = item(
      {
        protocol: 'cloudshare',
        provider: SOURCE_KIND,
        passcode: 'parts2-pin',
        tmdbid: '9002',
        size: '4000000000',
        seeders: '10',
      },
      `      <title>Film 9002 (2026) 1080p WEB-DL H.264</title>
      <guid>share-parts2</guid>
      <link>https://mock.test/s/share-parts2</link>`,
    )

    const answer = movieUpstream()
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input))
      if (url.origin === INDEX && url.pathname === '/api') {
        if (url.searchParams.get('t') === 'caps') return new Response(caps())
        if (url.searchParams.get('protocol') === 'cloudshare') return new Response(feed([twoPartShare]))
        return new Response(feed([TORRENT_4K]))
      }
      return answer(input, init)
    })

    const requestId = await describeMovieRequest(member)

    await fulfilDueRequests(deps, runEnv, Date.now())
    const afterFirst = await transferRows()
    expect(afterFirst).toHaveLength(1)
    expect(afterFirst[0]).toMatchObject({ releaseId: 'share-parts2', status: 'failed' })
    expect(Object.keys(afterFirst[0].progress)).toHaveLength(1)
    expect(seen.get(MD5_PART1)).toBe(1)
    expect(await downloadCount()).toBe(0)
    const afterFirstRequest = (await (await api(`/api/requests/${requestId}`, member)).json()) as { status: string }
    expect(afterFirstRequest.status).toBe('approved')

    held.add(MD5_PART2)
    await env.DB.prepare('UPDATE requests SET next_search_at = ? WHERE id = ?')
      .bind(Date.now() - 1, requestId)
      .run()
    await fulfilDueRequests(deps, runEnv, Date.now())

    const afterRetry = await transferRows()
    expect(afterRetry[0]).toMatchObject({ releaseId: 'share-parts2', status: 'completed' })
    expect(Object.keys(afterRetry[0].progress)).toHaveLength(2)
    expect(seen.get(MD5_PART1)).toBe(1)
    expect(await downloadCount()).toBe(0)
    const asked = (await (await api(`/api/requests/${requestId}`, member)).json()) as { status: string }
    expect(asked.status).toBe('completed')
    ws.close(1000, 'done')
  })
})
