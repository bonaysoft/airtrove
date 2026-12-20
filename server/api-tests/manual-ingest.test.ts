import { env } from 'cloudflare:test'
import { app } from '@server/app'
import { createDeps } from '@server/composition'
import { encryptConnectorPayload } from '@server/modules/platform'
import type { ShareFile, StorageGateway } from '@server/modules/storage'
import type { IngestAttempt, IngestDestinationSummary, ReleaseFull } from '@shared/types/acquisition'
import type { TitleAvailability } from '@shared/types/views'
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { connectNode } from './node-session'
import { insertRequest, requestedItemId } from './request-rows'
import { sessionCookie, sessionInsert } from './sessions'
import { addTmdbSource } from './tmdb-source'

const INDEX = 'https://airindex-manual.test'
const QUARK_ID = '7a000000-0000-4000-8000-000000000001'
const PAN_ID = '7a000000-0000-4000-8000-000000000002'
const MOVIE_KEY = 'tmdb:movie:9003'
const HELD_MD5 = 'aa'.repeat(16)
const MISSING_MD5 = 'bb'.repeat(16)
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

function share(guid: string, title: string): string {
  return `    <item>
      <torznab:attr name="protocol" value="cloudshare" />
      <torznab:attr name="provider" value="quark" />
      <torznab:attr name="passcode" value="pin-${guid}" />
      <torznab:attr name="tmdbid" value="9003" />
      <torznab:attr name="size" value="4000000000" />
      <title>${title}</title>
      <guid>${guid}</guid>
      <link>https://pan.quark.cn/s/${guid}</link>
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

const SHARES = [
  share('share-transfer', 'Film 9003 (2026) 1080p WEB-DL H.264'),
  share('share-instant', 'Film 9003 (2026) 1080p BluRay x264'),
  share('share-read', 'Film 9003 (2026) 720p WEB-DL'),
]

function file(url: string): ShareFile {
  return {
    id: `${url}-file`,
    path: 'Film 9003 (2026).mkv',
    sizeBytes: 4 * 1024 ** 3,
    ...(url.endsWith('share-read')
      ? {}
      : { digest: { algorithm: 'md5' as const, value: url.endsWith('share-instant') ? MISSING_MD5 : HELD_MD5 } }),
  }
}

function baseGateway(): StorageGateway {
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
  }
}

function useGateways(transfers: string[]): void {
  const registry = createDeps(runEnv).storageGateways as Record<string, StorageGateway>
  const original = { quark: registry.quark, pan: registry['123pan'] }
  registry.quark = {
    ...baseGateway(),
    shareDigest: 'md5',
    async listShareFiles(_config, input) {
      return [file(input.url)]
    },
    async transferShare(_config, input) {
      transfers.push(input.url)
    },
    async createShareDownloadRequest() {
      return { url: 'https://quark.mock.test/file', headers: {} }
    },
  }
  registry['123pan'] = {
    ...baseGateway(),
    digests: { algorithms: ['md5'] },
    async createMultipartUpload(_config, input) {
      if (input.digests?.md5 === HELD_MD5) return { providerUploadId: 'up', instant: true, resultEtag: HELD_MD5 }
      return { providerUploadId: 'up', partSizeBytes: 1, partCount: 1 }
    },
  }
  onTestFinished(() => {
    registry.quark = original.quark
    registry['123pan'] = original.pan
  })
}

function upstream(searches: string[], providers: Array<string | null> = []) {
  return async (input: RequestInfo | URL) => {
    const url = new URL(input instanceof Request ? input.url : String(input))
    if (url.origin === INDEX && url.pathname === '/api') {
      if (url.searchParams.get('t') === 'caps') return new Response(caps())
      searches.push(url.searchParams.get('protocol') ?? 'torrent')
      if (url.searchParams.get('protocol') === 'cloudshare') providers.push(url.searchParams.get('provider'))
      return new Response(feed(url.searchParams.get('protocol') === 'cloudshare' ? SHARES : []))
    }
    if (url.origin === 'https://api.themoviedb.org' && /^\/3\/movie\/\d+$/.test(url.pathname)) {
      return Response.json({
        id: 9003,
        title: 'Film 9003',
        original_title: 'Film 9003',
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

async function insertStorage(id: string, name: string, kind: 'quark' | '123pan', isDefault: boolean) {
  const sealed = await encryptConnectorPayload(runEnv.connectorCredentialsSecret, { driveSession: 'test-token' })
  await env.DB.prepare(
    `INSERT INTO storages
       (id, name, kind, endpoint, bucket, region, prefix, capacity_bytes, credentials_encrypted, options_json,
        is_default, is_enabled, health_status, health_message, health_checked_at, failed_check_count,
        is_failure_alerted, created_at, updated_at, deleted_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 'online', NULL, NULL, 0, 0, ?, ?, NULL)`,
  )
    .bind(
      id,
      name,
      kind,
      `https://${kind}.mock.test`,
      'media',
      'auto',
      null,
      null,
      sealed,
      JSON.stringify({ directories: { movie: 'Movies' } }),
      isDefault ? 1 : 0,
      Date.now(),
      Date.now(),
    )
    .run()
}

async function approvedRequest(member: Session): Promise<string> {
  const itemId = await requestedItemId(MOVIE_KEY, 'Film 9003')
  const id = crypto.randomUUID()
  await insertRequest({
    id,
    userId: member.userId,
    itemId,
    status: 'approved',
    nextSearchAt: Date.now() + 3_600_000,
    at: Date.now() - 1,
  }).run()
  return id
}

async function installIndexer(admin: Session) {
  const indexer = await api('/api/indexers', admin, {
    method: 'POST',
    body: JSON.stringify({
      description: 'AirIndex',
      kind: 'torznab',
      endpoint: INDEX,
      enabled: true,
      credentials: { apiKey: 'manual-key' },
      options: {},
      mediaKinds: ['video'],
    }),
  })
  expect(indexer.status).toBe(201)
}

async function searchShares(admin: Session): Promise<{ items: ReleaseFull[]; text: string }> {
  const response = await api(
    `/api/torrents?mediaKey=${encodeURIComponent(MOVIE_KEY)}&q=${encodeURIComponent('Film 9003 2026')}&view=full&protocol=cloudshare`,
    admin,
  )
  expect(response.status).toBe(200)
  const text = await response.text()
  return { items: (JSON.parse(text) as { items: ReleaseFull[] }).items, text }
}

function attempt(admin: Session, requestId: string, body: { releaseId: string; storageId: string; method: string }) {
  return api(`/api/requests/${requestId}/attempts`, admin, {
    method: 'POST',
    headers: { 'Idempotency-Key': crypto.randomUUID() },
    body: JSON.stringify(body),
  })
}

async function attemptsOf(session: Session, requestId: string) {
  return api(`/api/requests/${requestId}/attempts`, session)
}

async function count(table: 'downloads' | 'share_transfers') {
  return (await env.DB.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first<{ n: number }>())?.n ?? 0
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

describe('a release picked by hand is brought in only the way chosen', () => {
  let admin: Session
  let member: Session
  let transfers: string[]
  let searches: string[]
  let providers: Array<string | null>

  beforeEach(async () => {
    transfers = []
    searches = []
    providers = []
    vi.stubGlobal('fetch', upstream(searches, providers))
    await addTmdbSource()
    await insertStorage(QUARK_ID, 'Quark', 'quark', true)
    await insertStorage(PAN_ID, '123 Pan', '123pan', false)
    admin = await signIn('Admin', 'admin')
    member = await signIn('Member', 'user')
    useGateways(transfers)
    await installIndexer(admin)
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('lists shares and how each drive takes them without writing, and transfers or misses only the picked share [spec: requests/manual-ingest-chosen-only]', async () => {
    const requestId = await approvedRequest(member)

    const found = await searchShares(admin)
    expect(found.items.map((item) => [item.title, item.sourceType])).toEqual(
      expect.arrayContaining([
        ['Film 9003 (2026) 1080p WEB-DL H.264', 'share'],
        ['Film 9003 (2026) 1080p BluRay x264', 'share'],
      ]),
    )
    expect(found.text).not.toContain('pin-')
    expect(found.text).not.toContain('pan.quark.cn')
    expect(searches).toEqual(['cloudshare'])
    // [spec: requests/share-search-scope]
    expect(providers).toEqual(['quark'])
    expect((await api(`/api/torrents?q=Film&protocol=cloudshare`, admin)).status).toBe(422)

    const destinations = (await (await api('/api/ingest-destinations', admin)).json()) as {
      items: IngestDestinationSummary[]
    }
    expect(destinations.items.find((item) => item.storageId === PAN_ID)?.capabilities).toMatchObject({
      reusesDigests: true,
      shareSources: ['quark'],
    })
    expect((await api('/api/ingest-destinations', member)).status).toBe(403)
    expect(await count('share_transfers')).toBe(0)
    expect(await count('downloads')).toBe(0)

    const id = (title: string) => found.items.find((item) => item.title === title)?.id ?? ''
    const missed = await attempt(admin, requestId, {
      releaseId: id('Film 9003 (2026) 1080p BluRay x264'),
      storageId: PAN_ID,
      method: 'instant',
    })
    expect(missed.status).toBe(409)
    expect(await missed.json()).toMatchObject({ reason: 'not-on-target' })
    expect(transfers).toEqual([])
    expect(await count('share_transfers')).toBe(1)
    expect(await count('downloads')).toBe(0)
    expect(((await (await api(`/api/requests/${requestId}`, member)).json()) as { status: string }).status).toBe(
      'approved',
    )

    const refused = await attempt(admin, requestId, {
      releaseId: id('Film 9003 (2026) 1080p WEB-DL H.264'),
      storageId: QUARK_ID,
      method: 'instant',
    })
    expect(refused.status).toBe(422)

    // [spec: requests/cross-disk-instant-refused]
    const undigested = await attempt(admin, requestId, {
      releaseId: id('Film 9003 (2026) 720p WEB-DL'),
      storageId: PAN_ID,
      method: 'instant',
    })
    expect(undigested.status).toBe(409)
    expect(await undigested.json()).toMatchObject({ reason: 'no-digest' })

    const transferred = await attempt(admin, requestId, {
      releaseId: id('Film 9003 (2026) 1080p WEB-DL H.264'),
      storageId: QUARK_ID,
      method: 'transfer',
    })
    expect(transferred.status).toBe(201)
    expect(await transferred.json()).toMatchObject({ kind: 'share', status: 'completed', storageName: 'Quark' })
    expect(transfers).toEqual(['https://pan.quark.cn/s/share-transfer'])
    expect(await count('downloads')).toBe(0)
    expect(((await (await api(`/api/requests/${requestId}`, member)).json()) as { status: string }).status).toBe(
      'completed',
    )
  })

  it('shows an administrator each attempt and why it failed, and a member none of it [spec: requests/manual-ingest-attempts]', async () => {
    const node = await connectOnlineNode(admin)
    onTestFinished(() => node.close())
    const requestId = await approvedRequest(member)
    const found = await searchShares(admin)
    const id = (title: string) => found.items.find((item) => item.title === title)?.id ?? ''

    expect(
      (
        await attempt(admin, requestId, {
          releaseId: id('Film 9003 (2026) 1080p BluRay x264'),
          storageId: PAN_ID,
          method: 'instant',
        })
      ).status,
    ).toBe(409)
    const read = await attempt(admin, requestId, {
      releaseId: id('Film 9003 (2026) 720p WEB-DL'),
      storageId: PAN_ID,
      method: 'download',
    })
    expect(read.status).toBe(201)
    expect(await read.json()).toMatchObject({ kind: 'share-download', storageName: '123 Pan' })
    expect(transfers).toEqual([])

    const listed = await attemptsOf(admin, requestId)
    expect(listed.status).toBe(200)
    const text = await listed.text()
    expect(text).not.toContain('pin-')
    expect(text).not.toContain('pan.quark.cn')
    const items = (JSON.parse(text) as { items: IngestAttempt[] }).items
    expect(items.map((item) => [item.kind, item.releaseTitle, item.storageName, item.status, item.reason])).toEqual([
      ['share-download', 'Film 9003 (2026) 720p WEB-DL', '123 Pan', 'active', null],
      ['share', 'Film 9003 (2026) 1080p BluRay x264', '123 Pan', 'failed', 'not-on-target'],
    ])

    expect((await attemptsOf(member, requestId)).status).toBe(403)
    const own = await (await api(`/api/requests/${requestId}?include=download`, member)).text()
    expect(own).not.toContain('pin-')
    expect(own).not.toContain('pan.quark.cn')
    expect(own).not.toContain('not-on-target')
    expect(own).not.toContain('AirIndex')
  })
})

describe('a share found on a title page is brought in without a request', () => {
  let admin: Session
  let member: Session
  let transfers: string[]

  beforeEach(async () => {
    transfers = []
    vi.stubGlobal('fetch', upstream([]))
    await addTmdbSource()
    await insertStorage(QUARK_ID, 'Quark', 'quark', true)
    await insertStorage(PAN_ID, '123 Pan', '123pan', false)
    admin = await signIn('Admin', 'admin')
    member = await signIn('Member', 'user')
    useGateways(transfers)
    await installIndexer(admin)
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  function ingest(session: Session, body: Record<string, string>) {
    return api('/api/ingest-attempts', session, {
      method: 'POST',
      headers: { 'Idempotency-Key': crypto.randomUUID() },
      body: JSON.stringify(body),
    })
  }

  it('transfers only the picked share, files the film and touches no request [spec: requests/manual-ingest-without-request]', async () => {
    const found = await searchShares(admin)
    const id = (title: string) => found.items.find((item) => item.title === title)?.id ?? ''

    const missed = await ingest(admin, {
      releaseId: id('Film 9003 (2026) 1080p BluRay x264'),
      storageId: PAN_ID,
      method: 'instant',
      mediaKey: MOVIE_KEY,
    })
    expect(missed.status).toBe(409)
    expect(await missed.json()).toMatchObject({ reason: 'not-on-target' })
    expect(transfers).toEqual([])

    expect(
      (
        await ingest(member, {
          releaseId: id('Film 9003 (2026) 1080p WEB-DL H.264'),
          storageId: QUARK_ID,
          method: 'transfer',
          mediaKey: MOVIE_KEY,
        })
      ).status,
    ).toBe(403)
    expect((await ingest(member, {})).status).toBe(403)

    const transferred = await ingest(admin, {
      releaseId: id('Film 9003 (2026) 1080p WEB-DL H.264'),
      storageId: QUARK_ID,
      method: 'transfer',
      mediaKey: MOVIE_KEY,
    })
    expect(transferred.status).toBe(201)
    const attempt = (await transferred.json()) as IngestAttempt
    expect(attempt).toMatchObject({ kind: 'share', status: 'completed', storageName: 'Quark' })
    expect(transferred.headers.get('Location')).toBe(`https://app.test/api/ingest-attempts/${attempt.id}`)
    expect(transfers).toEqual(['https://pan.quark.cn/s/share-transfer'])
    expect(await count('downloads')).toBe(0)
    expect((await env.DB.prepare('SELECT COUNT(*) AS n FROM requests').first<{ n: number }>())?.n ?? 0).toBe(0)

    const read = await api(`/api/ingest-attempts/${attempt.id}`, admin)
    expect(read.status).toBe(200)
    expect(await read.json()).toEqual(attempt)
    expect((await api(`/api/ingest-attempts/${attempt.id}`, member)).status).toBe(403)

    const availability = (await (
      await api(`/api/availability?mediaKeys=${encodeURIComponent(MOVIE_KEY)}`, admin)
    ).json()) as { items: TitleAvailability[] }
    expect(availability.items[0]?.versions.length).toBe(1)
  })

  it('refuses a key that is not a film or series', async () => {
    const found = await searchShares(admin)
    const response = await ingest(admin, {
      releaseId: found.items[0]?.id ?? '',
      storageId: QUARK_ID,
      method: 'transfer',
      mediaKey: 'airmeta:album:x',
    })
    expect(response.status).toBe(422)
  })
})

describe('a share search for a series or with no share indexer', () => {
  let admin: Session

  beforeEach(async () => {
    vi.stubGlobal('fetch', upstream([]))
    await addTmdbSource()
    admin = await signIn('Admin', 'admin')
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('searches shares for a season and says when no indexer serves them', async () => {
    const series = `/api/torrents?mediaKey=${encodeURIComponent('tmdb:tv:9004')}&q=${encodeURIComponent('Show S01')}&protocol=cloudshare`
    const unconfigured = await api(series, admin)
    expect(unconfigured.status).toBe(503)
    expect(((await unconfigured.json()) as { type: string }).type).toMatch(/\/share-indexers-not-configured$/)

    await installIndexer(admin)
    expect((await api(series, admin)).status).toBe(200)
  })
})
