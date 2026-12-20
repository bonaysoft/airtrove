import { env } from 'cloudflare:test'
import { app } from '@server/app'
import { createDeps } from '@server/composition'
import { encryptConnectorPayload } from '@server/modules/platform'
import { fulfilDueRequests, requestedItem } from '@server/modules/requests'
import type { ShareFile, StorageGateway } from '@server/modules/storage'
import { testMediaKinds } from '@server/test-support/media-kinds'
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { connectNode } from './node-session'
import { sessionCookie, sessionInsert } from './sessions'
import { addTmdbSource } from './tmdb-source'

const INDEX = 'https://airindex-season.test'
const TARGET_KIND = 'quark' as const
const TARGET_ID = 'storage-quark'
const SOURCE_KIND = '123pan' as const
const SOURCE_ID = 'storage-123pan'
const TMDB_ID = 7001
const SERIES = 'Series 7001'
const GB = 1024 ** 3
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
    <tv-search available="yes" supportedParams="q,season,ep" />
  </searching>
</caps>`
}

function item(attrs: Record<string, string>, title: string, guid: string, link?: string): string {
  const lines = Object.entries(attrs)
    .map(([name, value]) => `      <torznab:attr name="${name}" value="${value}" />`)
    .join('\n')
  return `    <item>
${lines}
      <title>${title}</title>
      <guid>${guid}</guid>${link ? `\n      <link>${link}</link>` : ''}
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

const episodeName = (episode: number, season = 1) =>
  `Series.7001.S${String(season).padStart(2, '0')}E${String(episode).padStart(2, '0')}.1080p.WEB-DL.H.264.mkv`
const md5Of = (episode: number) => episode.toString(16).padStart(2, '0').repeat(16)

const SAME_DISK_SHARE = item(
  { protocol: 'cloudshare', provider: TARGET_KIND, passcode: 'own-pin', tmdbid: String(TMDB_ID), size: String(6 * GB) },
  `${SERIES} S01 1080p WEB-DL H.264`,
  'share-own',
  'https://mock.test/s/share-own',
)
const OTHER_DISK_SHARE = item(
  {
    protocol: 'cloudshare',
    provider: SOURCE_KIND,
    passcode: 'other-pin',
    tmdbid: String(TMDB_ID),
    size: String(4 * GB),
  },
  `${SERIES} S01 1080p WEB-DL H.264`,
  'share-other',
  'https://mock.test/s/share-other',
)
const PACK_TORRENT = item(
  {
    protocol: 'torrent',
    magneturl: 'magnet:?xt=urn:btih:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    tmdbid: String(TMDB_ID),
    size: String(10 * GB),
    seeders: '500',
  },
  `${SERIES} S01 1080p WEB-DL H.264`,
  'torrent-pack',
)
const E10_TORRENT = item(
  {
    protocol: 'torrent',
    magneturl: 'magnet:?xt=urn:btih:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
    tmdbid: String(TMDB_ID),
    size: String(GB),
    seeders: '100',
  },
  `${SERIES} S01E10 1080p WEB-DL H.264`,
  'torrent-e10',
)

const OWN_FILES: ShareFile[] = [
  ...[1, 2, 3, 4, 5, 6].map((episode) => ({
    id: `own-${episode}`,
    path: `${SERIES}/${episodeName(episode)}`,
    sizeBytes: GB,
  })),
  { id: 'own-s2', path: `${SERIES}/${episodeName(1, 2)}`, sizeBytes: GB },
  { id: 'own-sample', path: `${SERIES}/Sample/${episodeName(1)}`, sizeBytes: 10_000 },
  { id: 'own-nfo', path: `${SERIES}/${SERIES}.nfo`, sizeBytes: 100 },
]
const OTHER_FILES: ShareFile[] = [1, 7, 8, 9].map((episode) => ({
  id: `other-${episode}`,
  path: episodeName(episode),
  sizeBytes: GB,
  digests: [{ algorithm: 'md5' as const, value: md5Of(episode) }],
}))

function targetGateway(state: { failOnce: Set<string>; copies: string[]; instants: string[] }): StorageGateway {
  return {
    digests: { algorithms: ['md5'] },
    async probe() {},
    async createMultipartUpload(_config, input) {
      const md5 = input.digests?.md5
      if (md5) state.instants.push(input.objectKey)
      return md5
        ? { providerUploadId: 'up', instant: true, resultEtag: md5 }
        : { providerUploadId: 'up', partSizeBytes: 1, partCount: 1 }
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
    shareDigests: ['md5'],
    async listShareFiles(_config, input) {
      return input.url.endsWith('share-own') ? OWN_FILES : []
    },
    async transferShare(_config, input) {
      if (state.failOnce.delete(input.source.id)) throw new Error('drive busy')
      state.copies.push(input.source.id)
      await input.checkpoint({ phase: 'verified', id: `copy-${input.source.id}` })
    },
  }
}

function sourceGateway(): StorageGateway {
  return {
    async probe() {},
    async createMultipartUpload() {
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
    shareDigests: ['md5'],
    async listShareFiles(_config, input) {
      return input.url.endsWith('share-other') ? OTHER_FILES : []
    },
  }
}

function swapSharedGatewaysUntilTestEnds(gateways: Record<string, StorageGateway>): void {
  const registry = createDeps(runEnv).storageGateways as Record<string, StorageGateway>
  for (const [kind, gateway] of Object.entries(gateways)) {
    const original = registry[kind]
    registry[kind] = gateway
    onTestFinished(() => {
      registry[kind] = original
    })
  }
}

function tmdb(url: URL): Response | null {
  if (url.origin !== 'https://api.themoviedb.org') return null
  if (url.pathname === `/3/tv/${TMDB_ID}/season/1`) {
    return Response.json({
      id: 1,
      season_number: 1,
      name: 'Season 1',
      episodes: Array.from({ length: 10 }, (_, index) => ({
        id: 9000 + index,
        season_number: 1,
        episode_number: index + 1,
        name: `Episode ${index + 1}`,
        air_date: `2026-0${1 + Math.floor(index / 5)}-${String(1 + (index % 5) * 7).padStart(2, '0')}`,
      })),
    })
  }
  if (url.pathname === `/3/tv/${TMDB_ID}`) {
    return Response.json({ id: TMDB_ID, name: SERIES, original_name: SERIES, first_air_date: '2026-01-01' })
  }
  if (url.pathname === `/3/tv/${TMDB_ID}/external_ids`) return Response.json({ imdb_id: null })
  return new Response(null, { status: 404 })
}

async function insertStorage(input: { id: string; name: string; kind: string; isDefault: boolean }) {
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
      JSON.stringify({}),
      input.isDefault ? 1 : 0,
      Date.now(),
      Date.now(),
    )
    .run()
}

async function installIndexer(admin: Session) {
  const indexer = await api('/api/indexers', admin, {
    method: 'POST',
    body: JSON.stringify({
      description: 'AirIndex',
      kind: 'torznab',
      endpoint: INDEX,
      enabled: true,
      credentials: { apiKey: 'season-key' },
      options: {},
      mediaKinds: ['video'],
    }),
  })
  expect(indexer.status).toBe(201)
}

async function insertSeasonRequest(member: Session): Promise<string> {
  const named = requestedItem(testMediaKinds.request, { mediaKey: `tmdb:tv:${TMDB_ID}`, seasonNumber: 1 })
  if (named?.key.type !== 'Season') throw new Error('Not a season')
  const { series } = named.key
  const id = crypto.randomUUID()
  const at = Date.now() - 1
  await env.DB.prepare(
    `INSERT INTO requests (id, requested_by_user_id, item_id, work_key, media_key, season_number, status,
       next_search_at, created_at, updated_at)
     VALUES (?, ?, NULL, ?, ?, 1, 'approved', ?, ?, ?)`,
  )
    .bind(id, member.userId, `Season:${series.provider}:${series.externalId}:1`, `tmdb:tv:${TMDB_ID}`, at, at, at)
    .run()
  return id
}

async function connectOnlineNode(admin: Session) {
  const downloader = await api('/api/downloaders', admin, {
    method: 'POST',
    body: JSON.stringify({ description: 'Agent', kind: 'agent', credentials: {}, options: {}, enabled: true }),
  })
  expect(downloader.status).toBe(201)
  const downloaderId = ((await downloader.json()) as { id: string }).id
  const session = await connectNode((path, init) => api(path, admin, init), admin.cookie, downloaderId)
  const ws = session.webSocket as WebSocket
  ws.accept()
  const messages: string[] = []
  ws.addEventListener('message', (event) => messages.push(String(event.data)))
  ws.send(JSON.stringify({ type: 'worker.hello', agentVersion: '1.0.0' }))
  await vi.waitFor(() => expect(messages.length).toBeGreaterThan(0))
  return { ws, messages }
}

async function heldEpisodes(): Promise<number[]> {
  const rows = (
    await env.DB.prepare(
      `SELECT DISTINCT episode.index_number AS n
         FROM jf_media_files file
         JOIN jf_media_items episode ON episode.id = file.item_id
        WHERE file.deleted_at IS NULL AND episode.type = 'Episode'
        ORDER BY n`,
    ).all<{ n: number }>()
  ).results
  return rows.map((row) => row.n)
}

async function downloadRows() {
  return (
    await env.DB.prepare('SELECT id, status, resource_ref, spec_json FROM downloads ORDER BY created_at').all<{
      id: string
      status: string
      resource_ref: string
      spec_json: string
    }>()
  ).results
}

describe('a season gathered from shares and a download [spec: requests/season-mixed-routes]', () => {
  let admin: Session
  let member: Session

  beforeEach(async () => {
    await addTmdbSource()
    await insertStorage({ id: TARGET_ID, name: 'Quark', kind: TARGET_KIND, isDefault: true })
    await insertStorage({ id: SOURCE_ID, name: '123 Pan', kind: SOURCE_KIND, isDefault: false })
    admin = await signIn('Admin', 'admin')
    member = await signIn('Member', 'user')
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('moves six episodes on the own drive, reuses three from another drive, downloads one, and moves nothing twice', async () => {
    const state = { failOnce: new Set(['own-6']), copies: [] as string[], instants: [] as string[] }
    swapSharedGatewaysUntilTestEnds({ [TARGET_KIND]: targetGateway(state), [SOURCE_KIND]: sourceGateway() })
    const asked: string[] = []
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, _init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input))
      const answer = tmdb(url)
      if (answer) return answer
      if (url.origin === INDEX && url.pathname === '/api') {
        if (url.searchParams.get('t') === 'caps') return new Response(caps())
        url.searchParams.delete('apikey')
        asked.push(url.search)
        if (url.searchParams.get('protocol') === 'cloudshare') {
          return new Response(feed(url.searchParams.get('batch') === '0' ? [SAME_DISK_SHARE, OTHER_DISK_SHARE] : []))
        }
        if (url.searchParams.get('batch') !== '0') return new Response(feed([]))
        return new Response(feed(url.searchParams.get('ep') === '10' ? [E10_TORRENT, PACK_TORRENT] : [PACK_TORRENT]))
      }
      return new Response(null, { status: 404 })
    })
    await installIndexer(admin)
    const { ws, messages } = await connectOnlineNode(admin)
    const requestId = await insertSeasonRequest(member)

    await fulfilDueRequests(createDeps(runEnv), runEnv, Date.now())

    expect(state.copies.sort()).toEqual(['own-1', 'own-2', 'own-3', 'own-4', 'own-5'])
    expect(state.instants.filter((key) => /S01E0[1-9]/.test(key))).toHaveLength(3)
    expect(await heldEpisodes()).toEqual([1, 2, 3, 4, 5, 7, 8, 9])
    const [download, ...others] = await downloadRows()
    expect(others).toEqual([])
    expect(download.resource_ref).toContain('bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb')
    expect(JSON.parse(download.spec_json).episodes).toEqual({ seasonNumber: 1, episodeNumbers: [10] })
    expect(new Set(asked).size).toBe(asked.length)

    await vi.waitFor(() => expect(messages.some((message) => message.includes('task.assign'))).toBe(true))
    const task = JSON.parse(messages.find((message) => message.includes('task.assign')) as string) as {
      downloadId: string
      uploadToken: string
    }
    const manifest = await app.fetch(
      new Request(`https://app.test/api/downloads/${task.downloadId}/manifest`, {
        method: 'PUT',
        headers: { Authorization: `Bearer ${task.uploadToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          files: [
            { path: episodeName(10), sizeBytes: GB, fileIdx: 0, digests: { md5: md5Of(10) } },
            { path: episodeName(3), sizeBytes: GB, fileIdx: 1, digests: { md5: md5Of(3) } },
            { path: `Sample/${episodeName(10)}`, sizeBytes: 10_000, fileIdx: 2, digests: { md5: md5Of(11) } },
          ],
        }),
      }),
      runEnv,
    )
    expect(manifest.status).toBe(200)
    expect(((await manifest.json()) as { files: unknown[] }).files).toHaveLength(1)
    expect(await heldEpisodes()).toEqual([1, 2, 3, 4, 5, 7, 8, 9, 10])
    expect((await (await api(`/api/requests/${requestId}`, member)).json()) as { status: string }).toMatchObject({
      status: 'approved',
    })

    state.copies.length = 0
    state.instants.length = 0
    await env.DB.prepare('UPDATE requests SET next_search_at = ? WHERE id = ?')
      .bind(Date.now() - 1, requestId)
      .run()
    await fulfilDueRequests(createDeps(runEnv), runEnv, Date.now())

    expect(state.copies).toEqual(['own-6'])
    expect(state.instants).toEqual([])
    expect(await downloadRows()).toHaveLength(1)
    expect(await heldEpisodes()).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10])
    expect((await (await api(`/api/requests/${requestId}`, member)).json()) as { status: string }).toMatchObject({
      status: 'completed',
    })
    ws.close(1000, 'done')
  })
})
