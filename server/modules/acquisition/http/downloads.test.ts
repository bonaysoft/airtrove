import type { Env } from '@server/env'
import type { Deps } from '@server/modules/views/usecases/deps'
import { Hono } from 'hono'
import { describe, expect, it, vi } from 'vitest'
import { issueTorrentResourceRef } from '../usecases/download-resource-ref'
import { registerDownloadRoutes } from './downloads'
import type { AcquisitionEnv } from './env'

describe('safe download representations', () => {
  it('omits private source URIs and sanitizes upstream result names and failures', async () => {
    const upstream = 'https://private-tracker.test/download?passkey=private'
    const record = {
      id: 'download-1',
      userId: 'owner',
      resourceKey: 'tmdb:movie:550',
      downloaderId: 'downloader-1',
      status: 'completed',
      spec: { sourceType: 'torrent_url', uri: upstream, title: 'Movie' },
      resultName: upstream,
      error: `Upstream failed: ${upstream}`,
    }
    const deps = {
      downloadsRepo: { get: async () => record },
      downloadersRepo: { get: async () => ({ kind: 'agent' }) },
      downloaderGateways: { agent: { supportsIdempotentSubmission: true } },
    } as unknown as Deps
    const app = new Hono<AcquisitionEnv>()
    app.use('*', async (c, next) => {
      c.set('deps', deps)
      c.set('principal', { userId: 'owner', role: 'user' })
      await next()
    })
    registerDownloadRoutes(app)
    const response = await app.request('/downloads/download-1')
    expect(response.status).toBe(200)
    const body = (await response.json()) as { links: Record<string, string> }
    expect(body).not.toHaveProperty('sourceUri')
    expect(JSON.stringify(body)).not.toContain('private-tracker')
    expect(JSON.stringify(body)).not.toContain('passkey')
    expect(body).toHaveProperty('error', 'Upstream failed: <url>')
    expect(body).toMatchObject({
      monitoringSupported: false,
      pollingRequired: false,
      result: { name: 'Movie' },
      links: { self: expect.any(String) },
    })
    expect(body.links).not.toHaveProperty('suspension')
  })

  it('keeps a download that is pausing or resuming polled until the node confirms it', async () => {
    for (const status of ['pausing', 'resuming'] as const) {
      const record = {
        id: 'download-1',
        userId: 'owner',
        resourceKey: 'tmdb:movie:550',
        downloaderId: 'downloader-1',
        status,
        spec: { sourceType: 'magnet', uri: 'magnet:?xt=urn:btih:0', title: 'Movie' },
      }
      const deps = {
        downloadsRepo: { get: async () => record },
        downloadersRepo: { get: async () => ({ kind: 'agent' }) },
        downloaderGateways: { agent: { supportsIdempotentSubmission: true } },
      } as unknown as Deps
      const app = new Hono<AcquisitionEnv>()
      app.use('*', async (c, next) => {
        c.set('deps', deps)
        c.set('principal', { userId: 'owner', role: 'user' })
        await next()
      })
      registerDownloadRoutes(app)
      const body = (await (await app.request('/downloads/download-1')).json()) as { pollingRequired: boolean }
      expect(body.pollingRequired, status).toBe(true)
    }
  })
})

describe('download refusals for a full storage', () => {
  const SECRET = '0123456789abcdef0123456789abcdef'
  const GB = 1024 ** 3
  const DOWNLOADER_ID = '11111111-1111-4111-8111-111111111111'
  const STORAGE_ID = '22222222-2222-4222-8222-222222222222'
  const RELEASE_SIZE = 3_573_558_811

  function storage() {
    return {
      id: STORAGE_ID,
      name: 'Quark',
      kind: 's3',
      endpoint: 'https://example.test',
      bucket: 'media',
      region: 'auto',
      prefix: null,
      capacityBytes: 10 * GB,
      credentialsEncrypted: 'sealed',
      options: {},
      isDefault: true,
      isEnabled: true,
      healthStatus: 'online',
      healthMessage: null,
      healthCheckedAt: null,
      createdAt: 0,
      updatedAt: 0,
      deletedAt: null,
    }
  }

  function appWith(deps: Deps, env: Env) {
    const app = new Hono<AcquisitionEnv>()
    app.use('*', async (c, next) => {
      c.set('deps', deps)
      c.set('principal', { userId: 'owner', role: 'user' })
      await next()
    })
    registerDownloadRoutes(app)
    return { app, env }
  }

  function env(): Env {
    return {
      PUBLIC_APP_ORIGIN: 'https://app.test',
      downloadResourceRefSecret: SECRET,
      connectorCredentialsSecret: SECRET,
    } as Env
  }

  function baseDeps(overrides: object = {}) {
    const bucket = storage()
    return {
      storagesRepo: { getEnabled: async () => bucket, getDefault: async () => bucket },
      libraryVideoItems: {
        usage: async () => ({
          storages: [{ storageId: STORAGE_ID, movie: 8 * GB, series: 0, music: 0, book: 0, unidentified: 0 }],
          library: { movies: 0, series: 0, episodes: 0 },
        }),
      },
      downloadersRepo: { getEnabled: async () => ({ id: DOWNLOADER_ID, kind: 'agent' }) },
      downloaderGateways: { agent: { supportedSourceTypes: ['magnet'] } },
      ...overrides,
    } as unknown as Deps
  }

  async function resourceRef() {
    return (
      await issueTorrentResourceRef(SECRET, 'owner', 'tmdb:movie:872585', {
        id: 'candidate-1',
        downloadTarget: null,
        title: 'Oppenheimer',
        fileName: null,
        indexer: 'test',
        size: RELEASE_SIZE,
        seeders: 1,
        leechers: 0,
        files: 1,
        protocol: 'torrent',
        publishDate: null,
        downloadUrl: null,
        magnetUrl: 'magnet:?xt=urn:btih:abc',
        infoUrl: null,
        infoHash: 'abc',
        categories: [],
        categoryIds: [],
        indexerFlags: [],
        imdbId: null,
        tmdbId: 872585,
        tvdbId: null,
      })
    ).resourceRef
  }

  it('[spec: downloads/tasks/routing/refused-when-storage-full] answers POST /downloads with a 409 storage-full problem', async () => {
    const create = vi.fn(async () => true)
    const deps = baseDeps({
      downloadsRepo: { findByIdempotency: async () => null, create },
    })
    const { app, env: requestEnv } = appWith(deps, env())
    const response = await app.request(
      '/downloads',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'key-1' },
        body: JSON.stringify({ resourceRef: await resourceRef(), downloaderId: DOWNLOADER_ID }),
      },
      requestEnv,
    )
    expect(response.status).toBe(409)
    expect(response.headers.get('content-type')).toContain('application/problem+json')
    const body = (await response.json()) as Record<string, unknown>
    expect(body).toMatchObject({
      type: 'https://app.test/problems/storage-full',
      status: 409,
      title: 'Storage is full',
      detail: 'Storage "Quark" does not have enough free space for this download.',
      storageName: 'Quark',
      usedBytes: 8 * GB,
      totalBytes: 10 * GB,
      releaseBytes: RELEASE_SIZE,
    })
    expect(create).not.toHaveBeenCalled()
  })

  it('[spec: downloads/tasks/routing/refused-when-storage-full] answers POST /downloads/:id/retries with a 409 storage-full problem', async () => {
    const failed = {
      id: 'download-1',
      userId: 'owner',
      idempotencyKey: 'key-1',
      requestHash: 'hash-1',
      resourceRef: 'torrent-ref:v1:opaque',
      resourceKey: 'tmdb:movie:872585',
      downloaderId: DOWNLOADER_ID,
      storageId: STORAGE_ID,
      infoHash: null,
      spec: { sourceType: 'magnet', uri: 'magnet:?xt=urn:btih:abc' },
      status: 'failed',
      totalBytes: RELEASE_SIZE,
      updatedAt: '2026-12-01T00:00:00.000Z',
      forUserId: null,
      isAutoRouted: false,
    }
    const create = vi.fn(async () => true)
    const remove = vi.fn(async () => true)
    const deps = baseDeps({
      downloadsRepo: {
        get: async (_userId: string, id: string) => (id === failed.id ? failed : null),
        create,
        delete: remove,
      },
    })
    const { app, env: requestEnv } = appWith(deps, env())
    const response = await app.request(
      `/downloads/${failed.id}/retries`,
      { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' },
      requestEnv,
    )
    expect(response.status).toBe(409)
    const body = (await response.json()) as Record<string, unknown>
    expect(body).toMatchObject({
      type: 'https://app.test/problems/storage-full',
      status: 409,
      title: 'Storage is full',
      detail: 'Storage "Quark" does not have enough free space for this download.',
      storageName: 'Quark',
      usedBytes: 8 * GB,
      totalBytes: 10 * GB,
      releaseBytes: RELEASE_SIZE,
    })
    expect(create).not.toHaveBeenCalled()
    expect(remove).not.toHaveBeenCalled()
  })
})
