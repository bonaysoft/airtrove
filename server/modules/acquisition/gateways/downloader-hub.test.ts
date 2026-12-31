import { describe, expect, it, vi } from 'vitest'
import { createDownloaderHubGateway } from './downloader-hub'

function mockNamespace(handler: (request: Request) => Promise<Response>) {
  const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(input, init)
    return handler(request)
  })
  return {
    fetch,
    namespace: {
      idFromName: (name: string) => ({ toString: () => name }),
      get: () => ({ fetch }),
    } as unknown as DurableObjectNamespace,
  }
}

describe('createDownloaderHubGateway', () => {
  it('reads status, assigns tasks, cancels, and aborts over DO stub fetch', async () => {
    const { namespace } = mockNamespace(async (request) => {
      const { pathname } = new URL(request.url)
      if (pathname === '/status') {
        return Response.json({
          online: true,
          connectionCount: 1,
          connectedAt: '2026-11-30T00:00:00.000Z',
          lastSeenAt: '2026-11-30T00:01:00.000Z',
          agentVersion: '1.0.0',
        })
      }
      if (pathname === '/dispatch') return Response.json({ delivered: true, queued: false })
      if (pathname === '/cancel' || pathname === '/abort' || pathname === '/pause') {
        return Response.json({ delivered: true })
      }
      return new Response('not found', { status: 404 })
    })

    const hub = createDownloaderHubGateway(namespace)
    expect(await hub.getStatus('dl-1')).toMatchObject({ online: true, agentVersion: '1.0.0' })
    expect(
      await hub.assignTask('dl-1', {
        type: 'task.assign',
        downloadId: 'd-1',
        storageId: 's-1',
        uploadToken: 'tok',
        manifestUrl: 'https://app.test/api/downloads/d-1/manifest',
        uploadChallengeUrl: 'https://app.test/api/downloads/d-1/upload-challenges',
        uploadBaseUrl: 'https://app.test/api/downloads/d-1/uploads',
        resource: { sourceType: 'magnet', uri: 'magnet:?xt=urn:btih:123' },
        acceptsTags: true,
        issuedAt: 1,
      }),
    ).toEqual({ delivered: true, queued: false })
    expect(await hub.cancelTask('dl-1', 'd-1', 'stop')).toEqual({ delivered: true })
    expect(await hub.abortTask('dl-1', 'd-1', 'abort')).toEqual({ delivered: true })
    expect(await hub.pauseTask('dl-1', 'd-1')).toEqual({ delivered: true })
  })

  it('handles non-ok DO responses', async () => {
    const { namespace } = mockNamespace(async () => new Response('boom', { status: 500 }))
    const hub = createDownloaderHubGateway(namespace)

    expect(await hub.getStatus('dl-1')).toMatchObject({ online: false, connectionCount: 0 })
    await expect(
      hub.assignTask('dl-1', {
        type: 'task.assign',
        downloadId: 'd-1',
        storageId: 's-1',
        uploadToken: 'tok',
        manifestUrl: 'https://app.test/api/downloads/d-1/manifest',
        uploadChallengeUrl: 'https://app.test/api/downloads/d-1/upload-challenges',
        uploadBaseUrl: 'https://app.test/api/downloads/d-1/uploads',
        resource: { sourceType: 'magnet', uri: 'magnet:?xt=urn:btih:123' },
        acceptsTags: true,
        issuedAt: 1,
      }),
    ).rejects.toThrow('DownloaderHub dispatch failed')
    await expect(hub.cancelTask('dl-1', 'd-1')).rejects.toThrow('DownloaderHub cancel failed')
    await expect(hub.abortTask('dl-1', 'd-1')).rejects.toThrow('DownloaderHub abort failed')
  })

  it('reads stream layouts, waits for pieces, and records and releases streams', async () => {
    const layout = { pieceLength: 16, pieceCount: 1, totalLength: 16, files: [] }
    const bodies: Record<string, unknown> = {}
    const { namespace } = mockNamespace(async (request) => {
      const url = new URL(request.url)
      if (url.pathname === '/stream/layout') {
        return url.searchParams.get('downloadId') === 'd-1'
          ? Response.json(layout)
          : new Response(null, { status: 404 })
      }
      bodies[url.pathname] = await request.json()
      if (url.pathname === '/stream/wait') return Response.json({ result: 'stored' })
      return Response.json({ ok: true })
    })
    const hub = createDownloaderHubGateway(namespace)
    expect(await hub.getStreamLayout('dl-1', 'd-1')).toEqual(layout)
    expect(await hub.getStreamLayout('dl-1', 'd-2')).toBeNull()
    const wait = { downloadId: 'd-1', fileIdx: 0, offset: 0, piece: 0, timeoutMs: 10 }
    expect(await hub.waitForPiece('dl-1', wait)).toBe('stored')
    await hub.pieceStored('dl-1', 'd-1', 3)
    await hub.releaseStream('dl-1', 'd-1')
    expect(bodies).toEqual({
      '/stream/wait': wait,
      '/stream/piece': { downloadId: 'd-1', piece: 3 },
      '/stream/release': { downloadId: 'd-1' },
    })

    const failing = createDownloaderHubGateway(
      mockNamespace(async () => new Response('down', { status: 500 })).namespace,
    )
    await expect(failing.getStreamLayout('dl-1', 'd-1')).rejects.toThrow('stream layout failed')
    await expect(failing.releaseStream('dl-1', 'd-1')).rejects.toThrow('/stream/release failed')
  })
})

describe('callNode', () => {
  it('posts the calls for a download, or for the node, to the hub and returns its answer', async () => {
    const bodies: unknown[] = []
    const { namespace } = mockNamespace(async (request) => {
      if (new URL(request.url).pathname !== '/rpc') return new Response('not found', { status: 404 })
      bodies.push(await request.json())
      return Response.json({ answered: true, results: [['ok']] })
    })
    const hub = createDownloaderHubGateway(namespace)
    const calls = [{ method: 'aria2.getPeers', params: ['bd58049c015e70db'] }]
    expect(await hub.callNode('dl-1', 'd-1', calls)).toEqual({ answered: true, results: [['ok']] })
    expect(await hub.callNode('dl-1', null, calls, 2_000)).toEqual({ answered: true, results: [['ok']] })
    expect(bodies).toEqual([
      { downloadId: 'd-1', calls },
      { downloadId: null, calls, timeoutMs: 2_000 },
    ])
  })
})

describe('lookUpTorrentFile', () => {
  it('has the hub look one file up in a request of its own, and says whether to go on', async () => {
    const bodies: unknown[] = []
    const { namespace } = mockNamespace(async (request) => {
      if (new URL(request.url).pathname !== '/torrent/look-up') return new Response('not found', { status: 404 })
      bodies.push(await request.json())
      return Response.json({ goesOn: bodies.length === 1 })
    })
    const hub = createDownloaderHubGateway(namespace)
    const placement = {
      sourcePath: 'a.mkv',
      path: 'Films/a.mkv',
      fileName: 'a.mkv',
      contentType: 'video/x-matroska',
      sizeBytes: 9,
      fileIdx: 0,
    }
    const file = { placement, fileCount: 1, pieces: [] }
    expect(await hub.lookUpTorrentFile('dl-1', 'd-1', file)).toBe(true)
    expect(await hub.lookUpTorrentFile('dl-1', 'd-1', file)).toBe(false)
    expect(bodies[0]).toEqual({ downloadId: 'd-1', file })
  })
})

describe('closeSessions', () => {
  it('asks the hub to close every session, or only those of one node key', async () => {
    const bodies: unknown[] = []
    const { namespace } = mockNamespace(async (request) => {
      if (new URL(request.url).pathname !== '/close') return new Response('not found', { status: 404 })
      bodies.push(await request.json())
      return Response.json({ closed: 1 })
    })
    const hub = createDownloaderHubGateway(namespace)
    await hub.closeSessions('dl-1')
    await hub.closeSessions('dl-1', 'thumb')
    expect(bodies).toEqual([{}, { keyThumbprint: 'thumb' }])
  })
})

describe('testUpload', () => {
  const input = { seed: '01'.repeat(32), size: 1024, url: 'https://app.test/part', headers: {} }

  it('returns a valid node measurement [spec: upload-lines/measure]', async () => {
    const { namespace } = mockNamespace(async (request) => {
      expect(new URL(request.url).pathname).toBe('/test-upload')
      expect(await request.json()).toEqual(input)
      return Response.json({ result: { elapsedMs: 104, colo: 'HKG' } })
    })
    expect(await createDownloaderHubGateway(namespace).testUpload?.('dl-1', input)).toEqual({
      elapsedMs: 104,
      colo: 'HKG',
    })
  })

  it.each([
    { reason: 'unsupported' },
    { result: { elapsedMs: 0, colo: null } },
    { result: { elapsedMs: 2, colo: 'Bogus' } },
  ])('rejects a failed or malformed measurement %o', async (reply) => {
    const { namespace } = mockNamespace(async () => Response.json(reply))
    await expect(createDownloaderHubGateway(namespace).testUpload?.('dl-1', input)).rejects.toThrow()
  })
})
