import type { Deps } from '@server/modules/views/usecases/deps'
import { Hono } from 'hono'
import { describe, expect, it } from 'vitest'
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
        resourceKind: 'release',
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
