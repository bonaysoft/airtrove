import { describe, expect, it, vi } from 'vitest'
import type { StorageConfig } from '../ports'
import { createOneDriveStorageGateway } from './onedrive'

const baseConfig: StorageConfig = {
  kind: 'onedrive',
  endpoint: 'https://graph.microsoft.com',
  bucket: 'me/drive',
  region: 'auto',
  prefix: 'media',
  credentials: {
    clientId: 'od-client-id',
    clientSecret: 'od-client-secret',
    refreshToken: 'od-refresh-token',
    tenantId: 'consumers',
  },
  options: { forcePathStyle: true },
}

describe('OneDrive storage gateway', () => {
  it('reads the drive quota, and none for a drive that reports no total', async () => {
    let quota: Record<string, number> | undefined = { total: 1_000, used: 920 }
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('/oauth2/v2.0/token')) return Response.json({ access_token: 'token' })
      if (url === 'https://graph.microsoft.com/v1.0/me/drive?$select=quota') return Response.json({ quota })
      return new Response('Not Found', { status: 404 })
    })
    const gateway = createOneDriveStorageGateway(fetchMock as typeof fetch)
    expect(await gateway.readQuota?.(baseConfig)).toEqual({ totalBytes: 1_000, usedBytes: 920 })
    quota = { total: 50 }
    expect(await gateway.readQuota?.(baseConfig)).toEqual({ totalBytes: 50, usedBytes: 0 })
    quota = undefined
    expect(await gateway.readQuota?.(baseConfig)).toBeNull()
  })

  it('exchanges refresh token against tenant endpoint and probes drive', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url === 'https://login.microsoftonline.com/consumers/oauth2/v2.0/token') {
        expect(String(init?.body)).toContain('grant_type=refresh_token')
        expect(String(init?.body)).toContain('refresh_token=od-refresh-token')
        expect(String(init?.body)).toContain('client_secret=od-client-secret')
        return new Response(JSON.stringify({ access_token: 'ms-graph-access-token' }), { status: 200 })
      }
      if (url === 'https://graph.microsoft.com/v1.0/me/drive?$select=id,driveType') {
        expect(new Headers(init?.headers).get('Authorization')).toBe('Bearer ms-graph-access-token')
        return new Response(JSON.stringify({ id: 'drive-1', driveType: 'personal' }), { status: 200 })
      }
      return new Response('Not Found', { status: 404 })
    })

    const gateway = createOneDriveStorageGateway(fetchMock as typeof fetch)
    await gateway.probe(baseConfig)
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('creates Graph upload session and issues Content-Range part grants without exposing tokens', async () => {
    const uploadUrl = 'https://sn3302.up.1drv.com/up/fe6987415ace7X4e1eF866337'
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url.includes('/oauth2/v2.0/token')) {
        return new Response(JSON.stringify({ access_token: 'ephemeral-od-token' }), { status: 200 })
      }
      if (url === 'https://graph.microsoft.com/v1.0/me/drive/root:/media/dl-1/album.flac:/createUploadSession') {
        expect(new Headers(init?.headers).get('Authorization')).toBe('Bearer ephemeral-od-token')
        expect(JSON.parse(String(init?.body))).toEqual({
          item: {
            '@microsoft.graph.conflictBehavior': 'replace',
            name: 'album.flac',
          },
        })
        return new Response(
          JSON.stringify({
            uploadUrl,
            expirationDateTime: '2026-12-01T12:00:00.000Z',
          }),
          { status: 200 },
        )
      }
      if (init?.method === 'DELETE' && url === uploadUrl) {
        return new Response(null, { status: 204 })
      }
      return new Response('Not Found', { status: 404 })
    })

    const gateway = createOneDriveStorageGateway(fetchMock as typeof fetch, () => new Date('2026-11-30T09:00:00Z'))
    const created = await gateway.createMultipartUpload(baseConfig, {
      objectKey: 'media/dl-1/album.flac',
      fileName: 'album.flac',
      totalBytes: 1200,
      partSizeBytes: 500,
      contentType: 'audio/flac',
    })
    expect(created.providerUploadId).toBe(uploadUrl)
    expect(created.expiresAt).toBe(Date.parse('2026-12-01T12:00:00.000Z'))

    const part1 = await gateway.presignUploadPart(baseConfig, {
      objectKey: 'media/dl-1/album.flac',
      providerUploadId: created.providerUploadId,
      partNumber: 1,
      partSizeBytes: 500,
      totalBytes: 1200,
      expiresInSeconds: 900,
    })
    expect(part1.url).toBe(uploadUrl)
    expect(part1.headers).toEqual({ 'Content-Range': 'bytes 0-499/1200' })
    expect(part1.offset).toBe(0)
    expect(part1.length).toBe(500)
    expect(JSON.stringify(part1)).not.toContain('od-refresh-token')
    expect(JSON.stringify(part1)).not.toContain('ephemeral-od-token')

    const part3 = await gateway.presignUploadPart(baseConfig, {
      objectKey: 'media/dl-1/album.flac',
      providerUploadId: created.providerUploadId,
      partNumber: 3,
      partSizeBytes: 500,
      totalBytes: 1200,
      expiresInSeconds: 900,
    })
    expect(part3.headers).toEqual({ 'Content-Range': 'bytes 1000-1199/1200' })
    expect(part3.length).toBe(200)

    const completed = await gateway.completeMultipartUpload(baseConfig, {
      objectKey: 'media/dl-1/album.flac',
      providerUploadId: created.providerUploadId,
      parts: [
        { partNumber: 1, etag: '202' },
        { partNumber: 2, etag: '202' },
        { partNumber: 3, etag: '"od-etag-final"' },
      ],
    })
    expect(completed.etag).toBe('"od-etag-final"')

    await gateway.abortMultipartUpload(baseConfig, {
      objectKey: 'media/dl-1/album.flac',
      providerUploadId: created.providerUploadId,
    })
  })

  it('throws when required OAuth credentials are missing', async () => {
    const gateway = createOneDriveStorageGateway(vi.fn() as typeof fetch)
    await expect(gateway.probe({ ...baseConfig, credentials: { clientId: 'only-id' } })).rejects.toThrow('refreshToken')
  })

  it('supports custom drive paths and reports OAuth, probe, session, range, and abort failures', async () => {
    const driveUrls: string[] = []
    const driveProbe = createOneDriveStorageGateway(
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input)
        if (url.includes('/token')) return new Response(JSON.stringify({ access_token: 'tok' }), { status: 200 })
        driveUrls.push(url)
        return new Response(JSON.stringify({ id: 'd' }), { status: 200 })
      }) as typeof fetch,
    )
    await driveProbe.probe({ ...baseConfig, bucket: 'drives/abc' })
    await driveProbe.probe({ ...baseConfig, bucket: 'custom-drive-id' })
    expect(driveUrls).toEqual([
      'https://graph.microsoft.com/v1.0/drives/abc?$select=id,driveType',
      'https://graph.microsoft.com/v1.0/drives/custom-drive-id?$select=id,driveType',
    ])

    const oauthFail = createOneDriveStorageGateway(
      vi.fn(async () => new Response('bad', { status: 400 })) as typeof fetch,
    )
    await expect(oauthFail.probe(baseConfig)).rejects.toThrow('HTTP 400')

    const noToken = createOneDriveStorageGateway(
      vi.fn(async () => new Response(JSON.stringify({}), { status: 200 })) as typeof fetch,
    )
    await expect(noToken.probe(baseConfig)).rejects.toThrow('access_token')

    const probeFail = createOneDriveStorageGateway(
      vi.fn(async (input: RequestInfo | URL) => {
        if (String(input).includes('/token'))
          return new Response(JSON.stringify({ access_token: 'tok' }), { status: 200 })
        return new Response('err', { status: 403 })
      }) as typeof fetch,
    )
    await expect(probeFail.probe(baseConfig)).rejects.toThrow('HTTP 403')

    const sessionFail = createOneDriveStorageGateway(
      vi.fn(async (input: RequestInfo | URL) => {
        if (String(input).includes('/token'))
          return new Response(JSON.stringify({ access_token: 'tok' }), { status: 200 })
        return new Response('err', { status: 500 })
      }) as typeof fetch,
    )
    await expect(
      sessionFail.createMultipartUpload(baseConfig, {
        objectKey: 'a',
        fileName: 'a',
        totalBytes: 10,
        partSizeBytes: 10,
      }),
    ).rejects.toThrow('HTTP 500')

    const missingUrl = createOneDriveStorageGateway(
      vi.fn(async (input: RequestInfo | URL) => {
        if (String(input).includes('/token'))
          return new Response(JSON.stringify({ access_token: 'tok' }), { status: 200 })
        return new Response(JSON.stringify({}), { status: 200 })
      }) as typeof fetch,
    )
    await expect(
      missingUrl.createMultipartUpload(baseConfig, {
        objectKey: 'a',
        fileName: 'a',
        totalBytes: 10,
        partSizeBytes: 10,
      }),
    ).rejects.toThrow('uploadUrl')

    const abortFail = createOneDriveStorageGateway(
      vi.fn(async () => new Response('err', { status: 500 })) as typeof fetch,
    )
    await expect(
      abortFail.abortMultipartUpload(baseConfig, {
        objectKey: 'a',
        providerUploadId: 'https://sn3302.up.1drv.com/up/1',
      }),
    ).rejects.toThrow('HTTP 500')

    await expect(
      abortFail.presignUploadPart(baseConfig, {
        objectKey: 'a',
        providerUploadId: 'https://sn3302.up.1drv.com/up/1',
        partNumber: 5,
        partSizeBytes: 10,
        totalBytes: 10,
        expiresInSeconds: 600,
      }),
    ).rejects.toThrow('outside totalBytes')
  })

  it('lists the folders of one directory, following every page and leaving files out', async () => {
    const requested: string[] = []
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('/oauth2/v2.0/token')) return Response.json({ access_token: 'token' })
      requested.push(url)
      if (url.startsWith('https://graph.microsoft.com/v1.0/me/drive/root:/media:/children')) {
        return Response.json({ value: [{ name: 'Movies', folder: { childCount: 2 } }, { name: 'a.mkv' }] })
      }
      if (url.startsWith('https://graph.microsoft.com/v1.0/me/drive/root/children?$select=')) {
        return Response.json({
          value: [{ name: 'Photos', folder: {} }],
          '@odata.nextLink': 'https://graph.microsoft.com/v1.0/me/drive/root/children?$skiptoken=2',
        })
      }
      if (url === 'https://graph.microsoft.com/v1.0/me/drive/root/children?$skiptoken=2') {
        return Response.json({ value: [{ name: 'Archive', folder: {} }, { name: 'b.mkv' }] })
      }
      return new Response('Not Found', { status: 404 })
    })
    const gateway = createOneDriveStorageGateway(fetchMock as typeof fetch)

    expect(await gateway.listFolders?.(baseConfig, { parent: 'media' })).toEqual([
      { name: 'Movies', locator: 'media/Movies' },
    ])
    expect(await gateway.listFolders?.(baseConfig, { parent: '' })).toEqual([
      { name: 'Photos', locator: 'Photos' },
      { name: 'Archive', locator: 'Archive' },
    ])
  })

  it('fails loudly when the drive refuses the listing', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('/oauth2/v2.0/token')) return Response.json({ access_token: 'token' })
      return new Response('denied', { status: 403 })
    })
    const gateway = createOneDriveStorageGateway(fetchMock as typeof fetch)
    await expect(gateway.listFolders?.(baseConfig, { parent: '' })).rejects.toThrow(
      'OneDrive list folders failed with HTTP 403.',
    )
  })

  it('A15 deletes the matching item and leaves folders, missing items and other sizes alone', async () => {
    function gatewayWith(answer: () => Response | Promise<Response>, deleteStatus = 204) {
      const calls: Array<{ method: string; url: URL }> = []
      const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const request = input instanceof Request ? input : new Request(input, init)
        const url = new URL(request.url)
        calls.push({ method: request.method, url })
        if (url.origin === 'https://login.microsoftonline.com') return Response.json({ access_token: 'token' })
        if (request.method === 'GET' && url.pathname.includes('/root:/')) return answer()
        if (request.method === 'DELETE' && url.pathname.includes('/items/')) {
          return deleteStatus === 204
            ? new Response(null, { status: 204 })
            : new Response('refused', { status: deleteStatus })
        }
        return new Response('unexpected', { status: 500 })
      })
      const gateway = createOneDriveStorageGateway(fetchMock as typeof fetch)
      const deletes = () => calls.filter((call) => call.method === 'DELETE')
      return { gateway, calls, deletes }
    }
    const file = { objectKey: 'media/dl-1/album.flac', sizeBytes: 6 }
    const item = (body: unknown) => () => Response.json(body)

    const matched = gatewayWith(item({ id: 'item-1', size: 6, file: {} }))
    await expect(matched.gateway.removeFile?.(baseConfig, file)).resolves.toBeUndefined()
    const get = matched.calls.find((call) => call.method === 'GET' && call.url.origin === 'https://graph.microsoft.com')
    expect(get?.url.pathname).toBe('/v1.0/me/drive/root:/media/dl-1/album.flac')
    expect(get?.url.searchParams.get('$select')).toBe('id,size,file,folder')
    expect(matched.deletes()).toHaveLength(1)
    expect(matched.deletes()[0]?.url.pathname).toBe('/v1.0/me/drive/items/item-1')

    const folder = gatewayWith(item({ id: 'folder-1', size: 0, folder: {} }))
    await expect(folder.gateway.removeFile?.(baseConfig, file)).resolves.toBeUndefined()
    expect(folder.deletes()).toEqual([])

    const missing = gatewayWith(() => new Response('not found', { status: 404 }))
    await expect(missing.gateway.removeFile?.(baseConfig, file)).resolves.toBeUndefined()
    expect(missing.deletes()).toEqual([])

    const differentSize = gatewayWith(item({ id: 'item-1', size: 7, file: {} }))
    await expect(differentSize.gateway.removeFile?.(baseConfig, file)).resolves.toBeUndefined()
    expect(differentSize.deletes()).toEqual([])

    const refused = gatewayWith(item({ id: 'item-1', size: 6, file: {} }), 403)
    await expect(refused.gateway.removeFile?.(baseConfig, file)).rejects.toThrow('HTTP 403')
    expect(refused.deletes()).toHaveLength(1)

    const byId = gatewayWith(item({ id: 'item-1', size: 9, file: {} }))
    await expect(
      byId.gateway.removeFile?.(baseConfig, { objectKey: 'media/dl-1/album.flac', fileId: 'item-1' }),
    ).resolves.toBeUndefined()
    expect(byId.deletes()).toHaveLength(1)
  })

  it('A21 refuses a lookup error, a non-JSON answer and an item without an id', async () => {
    function gatewayWith(answer: () => Response | Promise<Response>) {
      const calls: Array<{ method: string; url: URL }> = []
      const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const request = input instanceof Request ? input : new Request(input, init)
        const url = new URL(request.url)
        calls.push({ method: request.method, url })
        if (url.origin === 'https://login.microsoftonline.com') return Response.json({ access_token: 'token' })
        if (request.method === 'GET' && url.pathname.includes('/root:/')) return answer()
        if (request.method === 'DELETE' && url.pathname.includes('/items/')) {
          return new Response(null, { status: 204 })
        }
        return new Response('unexpected', { status: 500 })
      })
      const gateway = createOneDriveStorageGateway(fetchMock as typeof fetch)
      const deletes = () => calls.filter((call) => call.method === 'DELETE')
      return { gateway, deletes }
    }
    const file = { objectKey: 'media/dl-1/album.flac', sizeBytes: 6 }

    const lookupFailed = gatewayWith(() => new Response('failed', { status: 500 }))
    await expect(lookupFailed.gateway.removeFile?.(baseConfig, file)).rejects.toThrow('HTTP 500')
    expect(lookupFailed.deletes()).toEqual([])

    const invalidJson = gatewayWith(() => new Response('not json', { status: 200 }))
    await expect(invalidJson.gateway.removeFile?.(baseConfig, file)).rejects.toThrow('not valid JSON')
    expect(invalidJson.deletes()).toEqual([])

    const noId = gatewayWith(() => Response.json({ size: 6, file: {} }))
    await expect(noId.gateway.removeFile?.(baseConfig, file)).rejects.toThrow('did not include an id')
    expect(noId.deletes()).toEqual([])
  })
})
