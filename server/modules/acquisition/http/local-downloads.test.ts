import type { Env } from '@server/env'
import type { Deps } from '@server/modules/views/usecases/deps'
import type { IndexerSearchItem, LocalDownload } from '@shared/types/acquisition'
import { Hono } from 'hono'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { issueTorrentResourceRef } from '../usecases/download-resource-ref'
import { issueLocalDownloadTicket } from '../usecases/local-download-ticket'
import { LocalDownloadUnavailableError } from '../usecases/local-downloads'
import { registerDownloadRoutes } from './downloads'
import type { AcquisitionEnv } from './env'
import { registerPublicLocalDownloadRoutes } from './local-downloads'

const secret = 'local-download-source-test-secret'
const env = {
  PUBLIC_APP_ORIGIN: 'https://app.test',
  authSecret: 'unit-test-better-auth-secret-0123456789abcdef',
  settings: { mailFrom: null, trakt: null, stremioLiveStreamLimit: 2 },
  downloadResourceRefSecret: secret,
  connectorCredentialsSecret: secret,
} as Env
const torrent = new TextEncoder().encode('d4:infod4:name4:testee')

afterEach(() => vi.unstubAllGlobals())

function fixture(userId = 'user-1', extraDeps: Partial<Deps> = {}) {
  const gateway = { torrent: vi.fn(async () => torrent) }
  const deps = {
    indexersRepo: { listEnabled: async () => [] },
    downloadSourceContent: gateway,
    ...extraDeps,
  } as unknown as Deps
  const app = new Hono<AcquisitionEnv>()
  app.use('*', async (c, next) => {
    c.set('deps', deps)
    await next()
  })
  registerPublicLocalDownloadRoutes(app)
  app.use('*', async (c, next) => {
    c.set('principal', { userId, role: 'user' })
    await next()
  })
  registerDownloadRoutes(app)
  return {
    gateway,
    request: (path: string, init?: RequestInit) => app.fetch(new Request(`https://app.test${path}`, init), env),
    create: (resourceRef: string) =>
      app.fetch(
        new Request('https://app.test/downloads', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ resourceRef }),
        }),
        env,
      ),
  }
}

describe('local download source HTTP contract', () => {
  it('hands the browser a file release through its own link, keeping the index link out of it [spec: indexing/releases/http-release-to-device]', async () => {
    const link = 'https://airindex.test/dl/flac-token'
    const issued = await issueTorrentResourceRef(secret, 'user-1', 'airmeta:song:am-1', {
      ...release(link),
      title: 'Radiohead - Airbag [FLAC]',
      protocol: 'http',
      seeders: null,
      downloadTarget: 'music',
    })
    expect(issued.sourceType).toBe('http')
    const file = vi.fn(async () => ({
      body: new Response('audio').body as ReadableStream<Uint8Array>,
      contentType: 'audio/flac',
      contentLength: 5,
      filename: '../Radiohead - Airbag.flac',
    }))
    const f = fixture('user-1')
    Object.assign(f.gateway, { file })
    const created = await f.create(issued.resourceRef)
    expect(created.status).toBe(201)
    const source = (await created.json()) as LocalDownload
    expect(source).toMatchObject({ kind: 'file', filename: 'Radiohead - Airbag [FLAC]' })
    expect(JSON.stringify(source)).not.toContain('airindex')
    const response = await f.request(`/downloads/${source.id}/content`)
    expect(response.status).toBe(200)
    expect(await response.text()).toBe('audio')
    expect(response.headers.get('content-type')).toBe('audio/flac')
    expect(response.headers.get('content-length')).toBe('5')
    expect(response.headers.get('content-disposition')).toBe(
      `attachment; filename*=UTF-8''${encodeURIComponent('.._Radiohead - Airbag.flac')}`,
    )
    expect(file).toHaveBeenCalledWith(link)
    expect(f.gateway.torrent).not.toHaveBeenCalled()
    expect((await fixture('other-user').create(issued.resourceRef)).status).toBe(422)
  })

  it('fetches a file release for the device with the key of the indexer that serves it [spec: indexing/releases/http-release-keyed]', async () => {
    const link = 'https://airindex.test/dl/flac-token'
    const issued = await issueTorrentResourceRef(secret, 'user-1', 'airmeta:song:am-1', {
      ...release(link),
      protocol: 'http',
      seeders: null,
      downloadTarget: 'music',
    })
    const file = vi.fn(async () => ({
      body: new Response('audio').body as ReadableStream<Uint8Array>,
      contentType: 'audio/flac',
      contentLength: 5,
      filename: null,
    }))
    const indexer = {
      id: 'airindex',
      kind: 'torznab',
      config: { endpoint: 'https://airindex.test/api', credentials: { apiKey: 'k' } },
    }
    const f = fixture('user-1', {
      indexersRepo: { listEnabled: async () => [indexer] },
      indexerGateways: {
        torznab: { matchesDownloadUrl: () => true, fileUrl: (_config: unknown, uri: string) => `${uri}?apikey=k` },
      },
    } as unknown as Partial<Deps>)
    Object.assign(f.gateway, { file })
    const source = (await (await f.create(issued.resourceRef)).json()) as LocalDownload
    expect(JSON.stringify(source)).not.toContain('apikey')
    expect((await f.request(`/downloads/${source.id}/content`)).status).toBe(200)
    expect(file).toHaveBeenCalledWith(`${link}?apikey=k`)
  })

  it('returns the exact magnet without requiring any configured downloader', async () => {
    const issued = await issueTorrentResourceRef(secret, 'user-1', 'tmdb:movie:550', release('magnet:?xt=urn:btih:abc'))
    const f = fixture()
    const response = await f.create(issued.resourceRef)
    expect(response.status).toBe(201)
    const source = (await response.json()) as LocalDownload
    expect(source).toMatchObject({ kind: 'magnet', href: 'magnet:?xt=urn:btih:abc' })
    expect(response.headers.get('cache-control')).toBe('private, no-store')
    expect(source.links.self).toBe(`https://app.test/api/downloads/${encodeURIComponent(source.id)}`)
    expect(response.headers.get('location')).toBe(source.links.self)
    const read = await f.request(`/downloads/${encodeURIComponent(source.id)}`)
    expect(read.status).toBe(200)
    expect(await read.json()).toEqual(source)
    const content = await f.request(`/downloads/${source.id}/content`)
    expect(content.status).toBe(404)
    expect(f.gateway.torrent).not.toHaveBeenCalled()
  })

  it('validates an explicit downloader instead of silently starting a local download', async () => {
    const f = fixture()
    for (const downloaderId of ['', null, 'not-a-uuid']) {
      const response = await f.request('/downloads', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ resourceRef: 'opaque', downloaderId }),
      })
      expect(response.status).toBe(422)
    }
    const remote = await f.request('/downloads', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ resourceRef: 'opaque', downloaderId: crypto.randomUUID() }),
    })
    expect(remote.status).toBe(400)
    expect(await remote.json()).toMatchObject({ title: 'Idempotency-Key is required for remote downloads' })
    expect(f.gateway.torrent).not.toHaveBeenCalled()
  })

  it('conceals the upstream URL in an encrypted file capability and proxies the file without a session', async () => {
    const original = 'https://private-tracker.test/download?passkey=secret'
    const issued = await issueTorrentResourceRef(secret, 'user-1', 'tmdb:movie:550', release(original))
    const f = fixture()
    const created = await f.create(issued.resourceRef)
    const source = (await created.json()) as LocalDownload
    expect(source.kind).toBe('file')
    expect(source.href).toMatch(/^https:\/\/app.test\/api\/downloads\/.+\/content$/)
    expect(JSON.stringify(source)).not.toContain('private-tracker')
    expect(JSON.stringify(source)).not.toContain('passkey')
    const response = await f.request(`/downloads/${source.id}/content`)
    expect(response.status).toBe(200)
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(torrent)
    expect(response.headers.get('content-type')).toBe('application/x-bittorrent')
    expect(response.headers.get('content-disposition')).toContain(encodeURIComponent('中文电影.torrent'))
    expect(response.headers.has('location')).toBe(false)
    expect(f.gateway.torrent).toHaveBeenCalledWith(original)
    const other = fixture('other-user')
    expect((await other.request(`/downloads/${source.id}`)).status).toBe(404)
  })

  it('rejects another owner, client-supplied URLs, tampered and expired capabilities', async () => {
    const issued = await issueTorrentResourceRef(
      secret,
      'user-1',
      'tmdb:movie:550',
      release('https://tracker.test/file'),
    )
    expect((await fixture('other-user').create(issued.resourceRef)).status).toBe(422)
    expect((await fixture().create('https://arbitrary.test/file')).status).toBe(422)
    expect((await fixture().request('/downloads/modified/content')).status).toBe(410)
    const expired = await issueLocalDownloadTicket(
      secret,
      {
        userId: 'user-1',
        resourceRef: '',
        sourceType: 'torrent_url',
        uri: 'https://tracker.test/file',
        filename: 'file.torrent',
      },
      new Date(Date.now() - 6 * 60_000),
    )
    expect((await fixture().request(`/downloads/${expired.id}/content`)).status).toBe(410)
  })

  it('returns a safe upstream failure without leaking the source URL', async () => {
    const issued = await issueTorrentResourceRef(
      secret,
      'user-1',
      'tmdb:movie:550',
      release('https://tracker.test/file'),
    )
    const f = fixture()
    f.gateway.torrent.mockRejectedValue(
      new LocalDownloadUnavailableError('The torrent file could not be downloaded.', {
        cause: new Error('https://tracker.test/file?secret=passkey'),
      }),
    )
    const source = (await (await f.create(issued.resourceRef)).json()) as LocalDownload
    const response = await f.request(`/downloads/${source.id}/content`)
    expect(response.status).toBe(502)
    expect(await response.text()).not.toContain('tracker.test')
    expect(response.headers.has('location')).toBe(false)
  })
})

function release(uri: string): IndexerSearchItem {
  return {
    id: 'release-1',
    downloadTarget: null,
    title: '中文电影',
    fileName: null,
    indexer: 'test',
    size: 100,
    seeders: 1,
    leechers: 0,
    files: 1,
    protocol: 'torrent',
    publishDate: null,
    downloadUrl: uri.startsWith('magnet:') ? null : uri,
    magnetUrl: uri.startsWith('magnet:') ? uri : null,
    infoUrl: null,
    infoHash: null,
    categories: [],
    categoryIds: [],
    indexerFlags: [],
    imdbId: null,
    tmdbId: 550,
    tvdbId: null,
  }
}
