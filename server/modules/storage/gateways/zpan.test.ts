import { describe, expect, it, vi } from 'vitest'
import type { StorageConfig } from '../ports'
import { createZpanStorageGateway } from './zpan'

const baseConfig: StorageConfig = {
  kind: 'zpan',
  endpoint: 'https://zpan.example.test',
  bucket: 'default',
  region: 'auto',
  prefix: '/media/movies/',
  credentials: { clientId: 'client-1', clientSecret: 'client-secret-1', refreshToken: 'refresh-1' },
  options: { forcePathStyle: true },
  session: { accessToken: async () => 'zpan-access-token', invalidate: () => undefined },
}

describe('ZPan storage gateway', () => {
  it('probes reachability and the OAuth session via GET /api/objects?pageSize=1', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      expect(url).toBe('https://zpan.example.test/api/objects?pageSize=1')
      expect(new Headers(init?.headers).get('Authorization')).toBe('Bearer zpan-access-token')
      return new Response(JSON.stringify({ items: [], nextPageToken: null }), { status: 200 })
    })
    const gateway = createZpanStorageGateway(fetchMock as typeof fetch)

    await gateway.probe(baseConfig)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('reads the workspace quota from GET /api/quotas/me, returning null when there is no limit [spec: storages/zpan-quota]', async () => {
    let quotaResponse = Response.json({ quota: 5_000, used: 2_100 })
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      expect(url).toBe('https://zpan.example.test/api/quotas/me')
      expect(new Headers(init?.headers).get('Authorization')).toBe('Bearer zpan-access-token')
      return quotaResponse
    })
    const gateway = createZpanStorageGateway(fetchMock as typeof fetch)

    expect(await gateway.readQuota?.(baseConfig)).toEqual({ totalBytes: 5_000, usedBytes: 2_100 })
    quotaResponse = Response.json({ quota: 10 })
    expect(await gateway.readQuota?.(baseConfig)).toEqual({ totalBytes: 10, usedBytes: 0 })
    quotaResponse = Response.json({ quota: 0, used: 2_100 })
    expect(await gateway.readQuota?.(baseConfig)).toBeNull()
    quotaResponse = Response.json({ invalid: true })
    await expect(gateway.readQuota?.(baseConfig)).rejects.toThrow('ZPan quota response is invalid.')
    quotaResponse = new Response('denied', { status: 403 })
    await expect(gateway.readQuota?.(baseConfig)).rejects.toThrow('ZPan quota failed (HTTP 403)')
  })

  it('creates multipart upload session, re-presigns parts, completes, and aborts', async () => {
    const listedFolders: string[] = []
    const createdFolders: string[] = []
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url)
      const method = init?.method ?? 'GET'
      if (method === 'GET' && url.pathname === '/api/objects') {
        listedFolders.push(`${url.searchParams.get('parent')}|${url.searchParams.get('name')}`)
        return new Response(JSON.stringify({ items: [], nextPageToken: null }), { status: 200 })
      }
      if (method === 'POST' && url.pathname === '/api/objects' && JSON.parse(String(init?.body)).dirtype === 1) {
        const folder = JSON.parse(String(init?.body)) as { name: string; parent: string }
        createdFolders.push(`${folder.parent}|${folder.name}`)
        return new Response(JSON.stringify({ id: `dir_${folder.name}`, name: folder.name }), { status: 201 })
      }
      if (method === 'POST' && url.pathname === '/api/objects') {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>
        expect(body).toMatchObject({
          name: 'movie.mkv',
          size: 1024,
          type: 'video/x-matroska',
          parent: 'media/movies/dl-1',
          dirtype: 0,
          onConflict: 'replace',
        })
        return new Response(
          JSON.stringify({
            id: 'obj_123',
            name: 'movie.mkv',
            upload: {
              sessionId: 'sess_456',
              uploadId: 'up_789',
              mode: 'multipart',
              partSize: 512,
              partCount: 2,
              expiresAt: '2026-12-01T00:00:00.000Z',
              presignedExpiresAt: '2026-11-30T10:00:00.000Z',
              requiredHeaders: { 'x-zpan-meta': '1' },
              parts: [
                {
                  partNumber: 1,
                  url: 'https://storage.zpan.test/put/1?sig=abc',
                  expiresAt: '2026-11-30T10:00:00.000Z',
                  headers: { 'x-part': '1' },
                  offset: 0,
                  length: 512,
                },
              ],
            },
          }),
          { status: 201 },
        )
      }
      if (method === 'POST' && url.pathname === '/api/objects/obj_123/uploads/sess_456/parts') {
        const body = JSON.parse(String(init?.body)) as { partNumbers: number[] }
        return new Response(
          JSON.stringify({
            uploadId: 'up_789',
            mode: 'multipart',
            partSize: 512,
            partCount: 2,
            presignedExpiresAt: '2026-11-30T10:15:00.000Z',
            requiredHeaders: {},
            parts: body.partNumbers.map((partNumber) => ({
              partNumber,
              url: `https://storage.zpan.test/put/${partNumber}?sig=renewed`,
              expiresAt: '2026-11-30T10:15:00.000Z',
              headers: {},
              offset: (partNumber - 1) * 512,
              length: 512,
            })),
          }),
          { status: 200 },
        )
      }
      if (method === 'POST' && url.pathname === '/api/objects/obj_123/uploads/sess_456/completions') {
        return new Response(JSON.stringify({ id: 'obj_123', name: 'movie.mkv', etag: '"zpan-etag"' }), { status: 200 })
      }
      if (method === 'DELETE' && url.pathname === '/api/objects/obj_123/uploads/sess_456') {
        return new Response(null, { status: 204 })
      }
      return new Response('Not Found', { status: 404 })
    })

    const gateway = createZpanStorageGateway(fetchMock as typeof fetch, () => new Date('2026-11-30T09:00:00.000Z'))
    const created = await gateway.createMultipartUpload(baseConfig, {
      objectKey: 'media/movies/dl-1/movie.mkv',
      fileName: 'movie.mkv',
      totalBytes: 1024,
      partSizeBytes: 512,
      contentType: 'video/x-matroska',
    })
    expect(listedFolders).toEqual(['|media', 'media|movies', 'media/movies|dl-1'])
    expect(createdFolders).toEqual(['|media', 'media|movies', 'media/movies|dl-1'])
    expect(created.instant).toBeUndefined()
    expect(created.partCount).toBe(2)
    expect(created.initialParts).toEqual([
      {
        partNumber: 1,
        url: 'https://storage.zpan.test/put/1?sig=abc',
        method: 'PUT',
        expiresAt: Date.parse('2026-11-30T10:00:00.000Z'),
        headers: { 'x-zpan-meta': '1', 'x-part': '1' },
        offset: 0,
        length: 512,
      },
    ])

    const singleGrant = await gateway.presignUploadPart(baseConfig, {
      objectKey: 'media/movies/dl-1/movie.mkv',
      providerUploadId: created.providerUploadId,
      partNumber: 2,
      partSizeBytes: 512,
      totalBytes: 1024,
      expiresInSeconds: 900,
    })
    expect(singleGrant.url).toBe('https://storage.zpan.test/put/2?sig=renewed')
    expect(singleGrant.offset).toBe(512)

    const batchGrants = await gateway.presignUploadParts?.(baseConfig, {
      objectKey: 'media/movies/dl-1/movie.mkv',
      providerUploadId: created.providerUploadId,
      partNumbers: [1, 2],
      partSizeBytes: 512,
      totalBytes: 1024,
      expiresInSeconds: 900,
    })
    expect(batchGrants).toHaveLength(2)

    const completed = await gateway.completeMultipartUpload(baseConfig, {
      objectKey: 'media/movies/dl-1/movie.mkv',
      providerUploadId: created.providerUploadId,
      parts: [
        { partNumber: 1, etag: '"e1"' },
        { partNumber: 2, etag: '"e2"' },
      ],
    })
    expect(completed.etag).toBe('"zpan-etag"')

    await gateway.abortMultipartUpload(baseConfig, {
      objectKey: 'media/movies/dl-1/movie.mkv',
      providerUploadId: created.providerUploadId,
    })
  })

  it('handles instant upload (秒传) when ZPan finalizes without an upload session', async () => {
    const fetchMock = vi.fn(async () => {
      return new Response(JSON.stringify({ id: 'obj_instant_1', name: 'same.mkv', etag: '"instant-etag"' }), {
        status: 201,
      })
    })
    const gateway = createZpanStorageGateway(fetchMock as typeof fetch)

    const created = await gateway.createMultipartUpload(baseConfig, {
      objectKey: 'same.mkv',
      fileName: 'same.mkv',
      totalBytes: 256,
      partSizeBytes: 256,
    })
    expect(created.instant).toBe(true)
    expect(created.resultEtag).toBe('"instant-etag"')

    const completed = await gateway.completeMultipartUpload(baseConfig, {
      objectKey: 'same.mkv',
      providerUploadId: created.providerUploadId,
      parts: [],
    })
    expect(completed.etag).toBe('obj_instant_1')
    await gateway.abortMultipartUpload(baseConfig, {
      objectKey: 'same.mkv',
      providerUploadId: created.providerUploadId,
    })
  })

  it('sends a fresh access token once when ZPan refuses the cached one', async () => {
    let token = 'stale-token'
    const invalidate = vi.fn(() => {
      token = 'fresh-token'
    })
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) =>
      new Headers(init?.headers).get('Authorization') === 'Bearer fresh-token'
        ? Response.json({ items: [], nextPageToken: null })
        : new Response(null, { status: 401 }),
    )
    const gateway = createZpanStorageGateway(fetchMock as typeof fetch)
    await gateway.probe({ ...baseConfig, session: { accessToken: async () => token, invalidate } })
    expect(invalidate).toHaveBeenCalledTimes(1)
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('throws when the storage is not authorized or upload reference is invalid', async () => {
    const gateway = createZpanStorageGateway(vi.fn() as typeof fetch)
    await expect(gateway.probe({ ...baseConfig, session: undefined })).rejects.toThrow('not authorized')
    await expect(
      gateway.completeMultipartUpload(baseConfig, {
        objectKey: 'a.bin',
        providerUploadId: 'not-json',
        parts: [],
      }),
    ).rejects.toThrow('Invalid ZPan upload session reference.')
  })

  it('surfaces upstream HTTP and malformed payload errors from ZPan object API', async () => {
    const httpErr = createZpanStorageGateway(
      vi.fn(async () => new Response('plain-error', { status: 502 })) as typeof fetch,
    )
    await expect(httpErr.probe(baseConfig)).rejects.toThrow('502')

    const badObject = createZpanStorageGateway(
      vi.fn(async () => new Response(JSON.stringify({ nope: true }), { status: 201 })) as typeof fetch,
    )
    await expect(
      badObject.createMultipartUpload(baseConfig, {
        objectKey: 'a.bin',
        fileName: 'a.bin',
        totalBytes: 10,
        partSizeBytes: 10,
      }),
    ).rejects.toThrow('ZPan object response is invalid.')

    const badUpload = createZpanStorageGateway(
      vi.fn(
        async () => new Response(JSON.stringify({ id: '1', name: 'a', upload: {} }), { status: 201 }),
      ) as typeof fetch,
    )
    await expect(
      badUpload.createMultipartUpload(baseConfig, {
        objectKey: 'a.bin',
        fileName: 'a.bin',
        totalBytes: 10,
        partSizeBytes: 10,
      }),
    ).rejects.toThrow('ZPan upload session payload is invalid.')

    const badParts = createZpanStorageGateway(
      vi.fn(async () => new Response(JSON.stringify({ bad: true }), { status: 200 })) as typeof fetch,
    )
    await expect(
      badParts.presignUploadPart(baseConfig, {
        objectKey: 'a.bin',
        providerUploadId: JSON.stringify({ objectId: 'o1', sessionId: 's1' }),
        partNumber: 1,
        partSizeBytes: 10,
        totalBytes: 10,
        expiresInSeconds: 600,
      }),
    ).rejects.toThrow('ZPan presigned parts payload is invalid.')
  })

  it('lists the folders of one directory, following every page and leaving files out', async () => {
    const requested: string[] = []
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      requested.push(url)
      if (url.includes('pageToken=page-2')) {
        return Response.json({ items: [{ id: 'o-3', name: 'TV', dirtype: 1 }], nextPageToken: null })
      }
      return Response.json({
        items: [
          { id: 'o-1', name: 'Movies', dirtype: 1 },
          { id: 'o-2', name: 'readme.txt', dirtype: 0 },
        ],
        nextPageToken: 'page-2',
      })
    })
    const gateway = createZpanStorageGateway(fetchMock as typeof fetch)

    expect(await gateway.listFolders?.(baseConfig, { parent: 'media' })).toEqual([
      { name: 'Movies', locator: 'media/Movies' },
      { name: 'TV', locator: 'media/TV' },
    ])
    expect(requested[0]).toBe('https://zpan.example.test/api/objects?parent=media&pageSize=100')
    expect(requested[1]).toBe('https://zpan.example.test/api/objects?parent=media&pageSize=100&pageToken=page-2')
  })

  it('lists the workspace root, and fails loudly when ZPan refuses the listing', async () => {
    let response = Response.json({ items: [{ id: 'o-1', name: 'Movies', dirtype: 1 }] })
    const requested: string[] = []
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      requested.push(url)
      return response
    })
    const gateway = createZpanStorageGateway(fetchMock as typeof fetch)

    expect(await gateway.listFolders?.(baseConfig, { parent: '' })).toEqual([{ name: 'Movies', locator: 'Movies' }])
    expect(requested[0]).toBe('https://zpan.example.test/api/objects?parent=&pageSize=100')

    response = new Response('denied', { status: 403 })
    await expect(gateway.listFolders?.(baseConfig, { parent: '' })).rejects.toThrow('ZPan list objects failed')
  })
})

describe('ZPan change history', () => {
  const root = 'media'
  const object = { parent: 'media/Movies', name: 'A.mkv', kind: 'file' }
  const metadata = { ...object, id: 'a', dirtype: 0, size: 42, updatedAt: '2026-12-01T00:00:00Z' }
  function page(value: unknown) {
    return Response.json({
      items: [{ id: 'a', revision: '1', object: value }],
      nextPageToken: null,
      nextCheckpoint: 'end',
    })
  }
  it('looks up one changed file with the same version as a walk [spec: zpan-scans/incremental]', async () => {
    const calls: URL[] = []
    const gateway = createZpanStorageGateway(async (input) => {
      const url = new URL(String(input))
      calls.push(url)
      if (url.pathname === '/api/object-changes') return page(object)
      return Response.json({ items: [metadata] })
    })
    const { files, folders } = await gateway.listFiles(baseConfig, {
      path: object.parent,
      cursor: null,
      checkpoint: 'start',
    })
    expect(files[0]).toMatchObject({ objectId: 'a', revision: JSON.stringify(['a', metadata.updatedAt, 42]) })
    const changes = await gateway.readChanges!(baseConfig, root, 'start')
    expect(changes).toMatchObject({
      checkpoint: 'end',
      changes: [{ id: 'a', parentId: folders![0]!.id, file: files[0] }],
    })
    expect(calls).toHaveLength(3)
    expect(calls[1]!.searchParams.get('pageToken')).toBe('start')
    expect(calls[2]!.searchParams.get('parent')).toBe(object.parent)
    expect(calls[2]!.searchParams.get('name')).toBe(object.name)
  })
  it('follows the checkpoint across pages and looks up each object only once', async () => {
    const requests: (string | null)[] = []
    const gateway = createZpanStorageGateway(async (input) => {
      const url = new URL(String(input))
      const cursor = url.searchParams.get('pageToken')
      requests.push(cursor)
      if (url.pathname === '/api/objects') return Response.json({ items: [metadata] })
      if (!cursor) return Response.json({ items: [], nextPageToken: null, nextCheckpoint: 'first' })
      if (cursor === 'first')
        return Response.json({
          items: [{ id: 'a', revision: 'old', object: null }],
          nextPageToken: 'second',
          nextCheckpoint: null,
        })
      return page(object)
    })
    const checkpoint = await gateway.startChanges!(baseConfig, root)
    expect(await gateway.readChanges!(baseConfig, root, checkpoint)).toMatchObject({
      checkpoint: 'end',
      changes: [{ id: 'a', removed: false }],
    })
    expect(requests).toEqual([null, 'first', 'second', null])
  })
  it('treats a move beyond the prefix as a possible removal without reading the destination', async () => {
    const request = vi.fn(async () => page({ ...object, parent: 'media-other' }))
    const gateway = createZpanStorageGateway(request)
    expect(await gateway.readChanges!(baseConfig, root, 'start')).toEqual({
      changes: [{ id: 'a', removed: true }],
      checkpoint: 'end',
    })
    expect(request).toHaveBeenCalledOnce()
  })
  it.each([404, 403, 410, 501])('requests a walk on HTTP %i [spec: zpan-scans/rescan]', async (status) => {
    const gateway = createZpanStorageGateway(async () => new Response(null, { status }))
    expect(await gateway.readChanges!(baseConfig, root, 'start')).toBeNull()
    expect(await gateway.startChanges!(baseConfig, root)).toBe('')
  })
  it.each([
    null,
    { ...object, kind: 'folder' },
    object,
  ])('reconciles tombstones, folder changes and replaced files %#', async (value) => {
    const gateway = createZpanStorageGateway(async (input) =>
      String(input).includes('/api/object-changes')
        ? page(value)
        : Response.json({ items: [{ ...metadata, id: 'replacement' }] }),
    )
    expect(await gateway.readChanges!(baseConfig, root, 'start')).toBeNull()
  })
})
