import { describe, expect, it, vi } from 'vitest'
import type { StorageConfig } from '../ports'
import { createGoogleDriveStorageGateway } from './google-drive'

const baseConfig: StorageConfig = {
  kind: 'google_drive',
  endpoint: 'https://www.googleapis.com',
  bucket: 'folder_abc',
  region: 'auto',
  prefix: null,
  credentials: {
    clientId: 'gd-client-id',
    clientSecret: 'gd-client-secret',
    refreshToken: 'gd-refresh-token',
    tokenEndpoint: 'https://oauth2.googleapis.com/token',
  },
  options: { forcePathStyle: true },
}

describe('Google Drive storage gateway', () => {
  it('reads the account quota, none for an unlimited account, and fails on an HTTP error', async () => {
    let about: Response = Response.json({ storageQuota: { limit: '5000', usage: '2100' } })
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url === 'https://oauth2.googleapis.com/token') return Response.json({ access_token: 'token' })
      if (url === 'https://www.googleapis.com/drive/v3/about?fields=storageQuota') return about
      return new Response('Not Found', { status: 404 })
    })
    const gateway = createGoogleDriveStorageGateway(fetchMock as typeof fetch)
    expect(await gateway.readQuota?.(baseConfig)).toEqual({ totalBytes: 5_000, usedBytes: 2_100 })
    about = Response.json({ storageQuota: { limit: '10' } })
    expect(await gateway.readQuota?.(baseConfig)).toEqual({ totalBytes: 10, usedBytes: 0 })
    about = Response.json({ storageQuota: { usage: '2100' } })
    expect(await gateway.readQuota?.(baseConfig)).toBeNull()
    about = new Response('denied', { status: 403 })
    await expect(gateway.readQuota?.(baseConfig)).rejects.toThrow('Google Drive quota failed with HTTP 403.')
  })

  it('exchanges refresh token and probes account + target folder', async () => {
    const calls: string[] = []
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      calls.push(`${init?.method ?? 'GET'} ${url}`)
      if (url === 'https://oauth2.googleapis.com/token') {
        expect(String(init?.body)).toContain('grant_type=refresh_token')
        expect(String(init?.body)).toContain('refresh_token=gd-refresh-token')
        return new Response(JSON.stringify({ access_token: 'short-lived-gd-token', expires_in: 3600 }), {
          status: 200,
        })
      }
      if (url.includes('/drive/v3/about')) {
        expect(new Headers(init?.headers).get('Authorization')).toBe('Bearer short-lived-gd-token')
        return new Response(JSON.stringify({ user: { emailAddress: 'u@example.test' } }), { status: 200 })
      }
      if (url.includes('/drive/v3/files/folder_abc')) {
        return new Response(
          JSON.stringify({ id: 'folder_abc', mimeType: 'application/vnd.google-apps.folder', trashed: false }),
          { status: 200 },
        )
      }
      return new Response('Not Found', { status: 404 })
    })

    const gateway = createGoogleDriveStorageGateway(fetchMock as typeof fetch)
    await gateway.probe(baseConfig)
    expect(calls).toHaveLength(3)
  })

  it('opens the smallest remote id when a path has two same-named files', async () => {
    const aFile = { id: 'a-file', name: 'Same.flac', mimeType: 'audio/flac', size: '20' }
    const zFile = { id: 'z-file', name: 'Same.flac', mimeType: 'audio/flac', size: '10' }
    async function downloadUrl(order: 'z-first' | 'a-first') {
      const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input)
        if (url === 'https://oauth2.googleapis.com/token') return Response.json({ access_token: 'token' })
        if (url.startsWith('https://www.googleapis.com/drive/v3/files?')) {
          return Response.json({ files: order === 'z-first' ? [zFile, aFile] : [aFile, zFile] })
        }
        return new Response('Not Found', { status: 404 })
      })
      const gateway = createGoogleDriveStorageGateway(fetchMock as typeof fetch)
      return (await gateway.createDownloadRequest?.(baseConfig, { objectKey: 'Same.flac' }))!.url
    }
    expect(await downloadUrl('z-first')).toBe(
      'https://www.googleapis.com/drive/v3/files/a-file?alt=media&supportsAllDrives=true',
    )
    expect(await downloadUrl('a-first')).toBe(
      'https://www.googleapis.com/drive/v3/files/a-file?alt=media&supportsAllDrives=true',
    )
  })

  it('rejects trashed or non-folder targets during probe', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url.includes('/token')) {
        return new Response(JSON.stringify({ access_token: 'tok' }), { status: 200 })
      }
      if (url.includes('/about')) {
        return new Response(JSON.stringify({}), { status: 200 })
      }
      return new Response(JSON.stringify({ id: 'folder_abc', mimeType: 'text/plain', trashed: false }), {
        status: 200,
      })
    })
    const gateway = createGoogleDriveStorageGateway(fetchMock as typeof fetch)
    await expect(gateway.probe(baseConfig)).rejects.toThrow('not a folder')
  })

  it('initiates resumable upload session and issues Content-Range grants without exposing tokens', async () => {
    const resumableLocation =
      'https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&upload_id=ADPycd123'
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url === 'https://oauth2.googleapis.com/token') {
        return new Response(JSON.stringify({ access_token: 'ephemeral-token' }), { status: 200 })
      }
      if (url === 'https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&supportsAllDrives=true') {
        const headers = new Headers(init?.headers)
        expect(headers.get('Authorization')).toBe('Bearer ephemeral-token')
        expect(headers.get('X-Upload-Content-Length')).toBe('1000')
        expect(JSON.parse(String(init?.body))).toEqual({ name: 'video.mp4', parents: ['folder_new_dl-1'] })
        return new Response(null, { status: 200, headers: { Location: resumableLocation } })
      }
      if (url.startsWith('https://www.googleapis.com/drive/v3/files?') && init?.method === undefined) {
        const query = new URL(url).searchParams.get('q')
        if (
          query ===
          "name = 'video.mp4' and 'folder_new_dl-1' in parents and mimeType != 'application/vnd.google-apps.folder' and trashed = false"
        ) {
          return Response.json({ files: [] })
        }
        expect(query).toBe(
          "name = 'dl-1' and 'folder_abc' in parents and mimeType = 'application/vnd.google-apps.folder' and trashed = false",
        )
        return new Response(JSON.stringify({ files: [] }), { status: 200 })
      }
      if (url.startsWith('https://www.googleapis.com/drive/v3/files?') && init?.method === 'POST') {
        expect(JSON.parse(String(init?.body))).toEqual({
          name: 'dl-1',
          mimeType: 'application/vnd.google-apps.folder',
          parents: ['folder_abc'],
        })
        return new Response(JSON.stringify({ id: 'folder_new_dl-1' }), { status: 200 })
      }
      if (init?.method === 'DELETE' && url === resumableLocation) {
        return new Response(null, { status: 499 })
      }
      return new Response('Not Found', { status: 404 })
    })

    const gateway = createGoogleDriveStorageGateway(fetchMock as typeof fetch, () => new Date('2026-11-30T09:00:00Z'))
    const created = await gateway.createMultipartUpload(baseConfig, {
      objectKey: 'dl-1/video.mp4',
      fileName: 'video.mp4',
      totalBytes: 1000,
      partSizeBytes: 600,
      contentType: 'video/mp4',
    })
    expect(created.providerUploadId).toBe(resumableLocation)

    const part1 = await gateway.presignUploadPart(baseConfig, {
      objectKey: 'dl-1/video.mp4',
      providerUploadId: created.providerUploadId,
      partNumber: 1,
      partSizeBytes: 600,
      totalBytes: 1000,
      expiresInSeconds: 900,
    })
    expect(part1.url).toBe(resumableLocation)
    expect(part1.headers).toEqual({ 'Content-Range': 'bytes 0-599/1000' })
    expect(part1.offset).toBe(0)
    expect(part1.length).toBe(600)
    expect(JSON.stringify(part1)).not.toContain('gd-refresh-token')
    expect(JSON.stringify(part1)).not.toContain('ephemeral-token')

    const part2 = await gateway.presignUploadPart(baseConfig, {
      objectKey: 'dl-1/video.mp4',
      providerUploadId: created.providerUploadId,
      partNumber: 2,
      partSizeBytes: 600,
      totalBytes: 1000,
      expiresInSeconds: 900,
    })
    expect(part2.headers).toEqual({ 'Content-Range': 'bytes 600-999/1000' })
    expect(part2.offset).toBe(600)
    expect(part2.length).toBe(400)

    const completed = await gateway.completeMultipartUpload(baseConfig, {
      objectKey: 'dl-1/video.mp4',
      providerUploadId: created.providerUploadId,
      parts: [
        { partNumber: 1, etag: '308' },
        { partNumber: 2, etag: 'gd-file-id-99' },
      ],
    })
    expect(completed.etag).toBe('gd-file-id-99')
  })

  it('replaces a file at its archived path and keeps it readable during an upload [spec: storages/rearchive-replaces-file]', async () => {
    const folder = { id: 'movie-folder', name: 'Sintel (2010)', mimeType: 'application/vnd.google-apps.folder' }
    const name = 'Sintel (2010).mp4'
    const objectKey = `${folder.name}/${name}`
    const files = new Map<string, string>()
    const sessions = new Map<string, string>()
    let uploadCount = 0
    const fetchDrive: typeof fetch = async (input, init) => {
      const url = new URL(String(input))
      if (url.pathname === '/token') return Response.json({ access_token: 'token' })
      if (url.pathname === '/drive/v3/files') {
        const query = url.searchParams.get('q')
        if (query?.includes("'folder_abc' in parents")) return Response.json({ files: [folder] })
        expect(query).toContain("'movie-folder' in parents")
        if (query?.startsWith('name =') && !url.searchParams.has('pageToken')) {
          return Response.json({ files: [], nextPageToken: 'next' })
        }
        return Response.json({
          files: Array.from(files, ([id, content]) => ({
            id,
            name,
            mimeType: 'video/mp4',
            size: String(content.length),
          })),
        })
      }
      if (url.searchParams.get('uploadType') === 'resumable') {
        uploadCount += 1
        const session = `https://www.googleapis.com/session/${uploadCount}`
        const id =
          init?.method === 'PATCH' ? url.pathname.slice('/upload/drive/v3/files/'.length) : `file-${uploadCount}`
        if (init?.method === 'PATCH') expect(JSON.parse(String(init.body))).toEqual({})
        sessions.set(session, id)
        return new Response(null, { headers: { Location: session } })
      }
      const id = sessions.get(url.href)
      if (id && init?.method === 'PUT') {
        if (init.body === 'bad') return new Response(null, { status: 503 })
        files.set(id, String(init.body))
        return Response.json({ id })
      }
      if (id && init?.method === 'DELETE') {
        sessions.delete(url.href)
        return new Response(null, { status: 204 })
      }
      return new Response(null, { status: 404 })
    }
    const gateway = createGoogleDriveStorageGateway(fetchDrive)
    async function beginUpload() {
      return gateway.createMultipartUpload(baseConfig, {
        objectKey,
        fileName: name,
        totalBytes: 3,
        partSizeBytes: 3,
        contentType: 'video/mp4',
      })
    }
    async function put(providerUploadId: string, content: string) {
      const grant = await gateway.presignUploadPart(baseConfig, {
        objectKey,
        providerUploadId,
        partNumber: 1,
        partSizeBytes: 3,
        totalBytes: 3,
        expiresInSeconds: 900,
      })
      return fetchDrive(grant.url, { method: grant.method, headers: grant.headers, body: content })
    }
    async function archive(content: string) {
      const { providerUploadId } = await beginUpload()
      const response = await put(providerUploadId, content)
      const { id } = (await response.json()) as { id: string }
      await gateway.completeMultipartUpload(baseConfig, {
        objectKey,
        providerUploadId,
        parts: [{ partNumber: 1, etag: id }],
      })
    }

    await archive('old')
    await archive('new')
    const listing = await gateway.listFiles(baseConfig, { path: '', cursor: null })
    expect(listing.files.filter((file) => file.key === objectKey).map((file) => file.objectId)).toEqual(['file-1'])
    expect(files.get('file-1')).toBe('new')

    const interrupted = await beginUpload()
    expect((await put(interrupted.providerUploadId, 'bad')).status).toBe(503)
    expect(files.get('file-1')).toBe('new')
    await gateway.abortMultipartUpload(baseConfig, { objectKey, providerUploadId: interrupted.providerUploadId })
    expect(files.get('file-1')).toBe('new')
  })

  it('throws when required OAuth credentials are missing', async () => {
    const gateway = createGoogleDriveStorageGateway(vi.fn() as typeof fetch)
    await expect(gateway.probe({ ...baseConfig, credentials: { clientId: 'only-id' } })).rejects.toThrow('refreshToken')
  })

  it('reports OAuth, probe, initiate, range, and abort failures clearly', async () => {
    const oauthFail = createGoogleDriveStorageGateway(
      vi.fn(async () => new Response('bad', { status: 400 })) as typeof fetch,
    )
    await expect(oauthFail.probe(baseConfig)).rejects.toThrow('HTTP 400')

    const noToken = createGoogleDriveStorageGateway(
      vi.fn(async () => new Response(JSON.stringify({}), { status: 200 })) as typeof fetch,
    )
    await expect(noToken.probe(baseConfig)).rejects.toThrow('access_token')

    const aboutFail = createGoogleDriveStorageGateway(
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input)
        if (url.includes('/token')) return new Response(JSON.stringify({ access_token: 'tok' }), { status: 200 })
        return new Response('err', { status: 403 })
      }) as typeof fetch,
    )
    await expect(aboutFail.probe(baseConfig)).rejects.toThrow('HTTP 403')

    const trashedFolder = createGoogleDriveStorageGateway(
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input)
        if (url.includes('/token')) return new Response(JSON.stringify({ access_token: 'tok' }), { status: 200 })
        if (url.includes('/about')) return new Response(JSON.stringify({}), { status: 200 })
        return new Response(
          JSON.stringify({ id: 'folder_abc', mimeType: 'application/vnd.google-apps.folder', trashed: true }),
          { status: 200 },
        )
      }) as typeof fetch,
    )
    await expect(trashedFolder.probe(baseConfig)).rejects.toThrow('trash')

    const folderHttpFail = createGoogleDriveStorageGateway(
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input)
        if (url.includes('/token')) return new Response(JSON.stringify({ access_token: 'tok' }), { status: 200 })
        if (url.includes('/about')) return new Response(JSON.stringify({}), { status: 200 })
        return new Response('nope', { status: 404 })
      }) as typeof fetch,
    )
    await expect(folderHttpFail.probe(baseConfig)).rejects.toThrow('HTTP 404')

    const initFail = createGoogleDriveStorageGateway(
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input)
        if (url.includes('/token')) return new Response(JSON.stringify({ access_token: 'tok' }), { status: 200 })
        if (url.includes('/drive/v3/files?') && new URL(url).searchParams.has('q')) {
          return Response.json({ files: [] })
        }
        return new Response('err', { status: 500 })
      }) as typeof fetch,
    )
    await expect(
      initFail.createMultipartUpload(baseConfig, {
        objectKey: 'a',
        fileName: 'a',
        totalBytes: 10,
        partSizeBytes: 10,
      }),
    ).rejects.toThrow('HTTP 500')

    const noLocation = createGoogleDriveStorageGateway(
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input)
        if (url.includes('/token')) return new Response(JSON.stringify({ access_token: 'tok' }), { status: 200 })
        if (url.includes('/drive/v3/files?') && new URL(url).searchParams.has('q')) {
          return Response.json({ files: [] })
        }
        return new Response(null, { status: 200 })
      }) as typeof fetch,
    )
    await expect(
      noLocation.createMultipartUpload(baseConfig, {
        objectKey: 'a',
        fileName: 'a',
        totalBytes: 10,
        partSizeBytes: 10,
      }),
    ).rejects.toThrow('Location URI')

    const abortFail = createGoogleDriveStorageGateway(
      vi.fn(async () => new Response('err', { status: 500 })) as typeof fetch,
    )
    await expect(
      abortFail.abortMultipartUpload(baseConfig, {
        objectKey: 'a',
        providerUploadId: 'https://www.googleapis.com/upload/drive/v3/files?upload_id=1',
      }),
    ).rejects.toThrow('HTTP 500')

    await expect(
      abortFail.presignUploadPart(baseConfig, {
        objectKey: 'a',
        providerUploadId: 'https://www.googleapis.com/upload/drive/v3/files?upload_id=1',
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
      if (url === 'https://oauth2.googleapis.com/token') return Response.json({ access_token: 'token' })
      requested.push(url)
      const page = new URL(url).searchParams.get('pageToken')
      if (!page) {
        return Response.json({
          files: [
            { id: 'f-movies', name: 'Movies', mimeType: 'application/vnd.google-apps.folder' },
            { id: 'x-1', name: 'readme.txt', mimeType: 'text/plain' },
          ],
          nextPageToken: 'page-2',
        })
      }
      return Response.json({
        files: [{ id: 'f-tv', name: 'TV', mimeType: 'application/vnd.google-apps.folder' }],
      })
    })
    const gateway = createGoogleDriveStorageGateway(fetchMock as typeof fetch)

    expect(await gateway.listFolders?.(baseConfig, { parent: 'folder_abc' })).toEqual([
      { name: 'Movies', locator: 'f-movies' },
      { name: 'TV', locator: 'f-tv' },
    ])
    expect(requested).toHaveLength(2)
    expect(new URL(requested[0]!).searchParams.get('q')).toBe(
      "'folder_abc' in parents and mimeType = 'application/vnd.google-apps.folder' and trashed = false",
    )
    expect(new URL(requested[1]!).searchParams.get('pageToken')).toBe('page-2')
  })

  it('lists the root of My Drive, and fails loudly when Google refuses the listing', async () => {
    const requested: string[] = []
    let response = Response.json({ files: [] })
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url === 'https://oauth2.googleapis.com/token') return Response.json({ access_token: 'token' })
      requested.push(url)
      return response
    })
    const gateway = createGoogleDriveStorageGateway(fetchMock as typeof fetch)

    expect(await gateway.listFolders?.(baseConfig, { parent: '' })).toEqual([])
    expect(new URL(requested[0]!).searchParams.get('q')).toContain("'root' in parents")

    response = new Response('denied', { status: 403 })
    await expect(gateway.listFolders?.(baseConfig, { parent: 'folder_abc' })).rejects.toThrow(
      'Google Drive list files failed with HTTP 403.',
    )
  })

  it('A14 trashes the matching file and refuses an ambiguous path', async () => {
    const folderMime = 'application/vnd.google-apps.folder'
    type Entry = { id: string; name: string; mimeType?: string; size?: string }
    function gatewayWith(entries: Record<string, Entry[]>) {
      const calls: Array<{ method: string; url: URL; body?: string }> = []
      const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const request = input instanceof Request ? input : new Request(input, init)
        const url = new URL(request.url)
        calls.push({ method: request.method, url, body: init?.body === undefined ? undefined : String(init.body) })
        if (url.origin === 'https://oauth2.googleapis.com') return Response.json({ access_token: 'token' })
        if (url.pathname === '/drive/v3/files' && request.method === 'GET') {
          const query = url.searchParams.get('q') ?? ''
          const name = /name = '([^']*)'/u.exec(query)?.[1] ?? ''
          const parent = /'([^']*)' in parents/u.exec(query)?.[1] ?? ''
          const folderQuery = query.includes(`mimeType = '${folderMime}'`)
          const matches = (entries[`${parent}/${name}`] ?? []).filter((entry) =>
            folderQuery ? entry.mimeType === folderMime : entry.mimeType !== folderMime,
          )
          return Response.json({ files: matches.map((entry) => ({ mimeType: folderMime, ...entry })) })
        }
        if (url.pathname.startsWith('/drive/v3/files/') && request.method === 'PATCH') {
          return Response.json({ id: url.pathname.split('/').pop(), trashed: true })
        }
        return new Response('unexpected', { status: 500 })
      })
      const gateway = createGoogleDriveStorageGateway(fetchMock as typeof fetch)
      const writes = () =>
        calls.filter((call) => call.method !== 'GET' && call.url.origin !== 'https://oauth2.googleapis.com')
      return { gateway, calls, writes }
    }
    const file = { objectKey: 'Movies/Film.mkv', sizeBytes: 6 }
    const folder = (id: string, name: string): Entry => ({ id, name, mimeType: folderMime })
    const video = (id: string, name: string, size: string): Entry => ({
      id,
      name,
      mimeType: 'video/x-matroska',
      size,
    })
    const movies = [folder('folder-movies', 'Movies')]

    const matched = gatewayWith({
      'folder_abc/Movies': movies,
      'folder-movies/Film.mkv': [video('file-1', 'Film.mkv', '6')],
    })
    await expect(matched.gateway.removeFile?.(baseConfig, file)).resolves.toBeUndefined()
    const patched = matched.writes()
    expect(patched).toHaveLength(1)
    expect(patched[0]?.method).toBe('PATCH')
    expect(patched[0]?.url.pathname).toBe('/drive/v3/files/file-1')
    expect(patched[0]?.url.searchParams.get('supportsAllDrives')).toBe('true')
    expect(patched[0]?.body).toBe('{"trashed":true}')
    expect(matched.calls.some((call) => call.method === 'DELETE')).toBe(false)

    const untouchedCases: Record<string, Entry[]>[] = [
      { 'folder_abc/Movies': movies, 'folder-movies/Film.mkv': [folder('folder-film', 'Film.mkv')] },
      { 'folder_abc/Movies': movies },
      {},
      { 'folder_abc/Movies': movies, 'folder-movies/Film.mkv': [video('file-1', 'Film.mkv', '7')] },
    ]
    for (const entries of untouchedCases) {
      const untouched = gatewayWith(entries)
      await expect(untouched.gateway.removeFile?.(baseConfig, file)).resolves.toBeUndefined()
      expect(untouched.writes()).toEqual([])
    }

    const ambiguous = gatewayWith({
      'folder_abc/Movies': movies,
      'folder-movies/Film.mkv': [video('file-1', 'Film.mkv', '6'), video('file-2', 'Film.mkv', '6')],
    })
    await expect(ambiguous.gateway.removeFile?.(baseConfig, file)).rejects.toThrow(/refusing to delete/u)
    expect(ambiguous.writes()).toEqual([])

    const ambiguousFolder = gatewayWith({
      'folder_abc/Movies': [folder('folder-a', 'Movies'), folder('folder-b', 'Movies')],
    })
    await expect(ambiguousFolder.gateway.removeFile?.(baseConfig, file)).rejects.toThrow(/ambiguous/u)
    expect(ambiguousFolder.writes()).toEqual([])

    const byId = gatewayWith({
      'folder_abc/Movies': movies,
      'folder-movies/Film.mkv': [video('file-1', 'Film.mkv', '9')],
    })
    await expect(
      byId.gateway.removeFile?.(baseConfig, { objectKey: 'Movies/Film.mkv', fileId: 'file-1' }),
    ).resolves.toBeUndefined()
    expect(byId.writes()).toHaveLength(1)
    expect(byId.writes()[0]?.method).toBe('PATCH')
  })

  it('A18 matches file and folder names exactly', async () => {
    const folderMime = 'application/vnd.google-apps.folder'
    type Entry = { id: string; name: string; mimeType?: string; size?: string }
    function gatewayWith(entries: Record<string, Entry[]>) {
      const calls: Array<{ method: string; url: URL; body?: string }> = []
      const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const request = input instanceof Request ? input : new Request(input, init)
        const url = new URL(request.url)
        calls.push({ method: request.method, url, body: init?.body === undefined ? undefined : String(init.body) })
        if (url.origin === 'https://oauth2.googleapis.com') return Response.json({ access_token: 'token' })
        if (url.pathname === '/drive/v3/files' && request.method === 'GET') {
          const query = url.searchParams.get('q') ?? ''
          const name = /name = '([^']*)'/u.exec(query)?.[1] ?? ''
          const parent = /'([^']*)' in parents/u.exec(query)?.[1] ?? ''
          const folderQuery = query.includes(`mimeType = '${folderMime}'`)
          const key = `${parent}/${name.toLowerCase()}`
          const matches = (entries[key] ?? []).filter((entry) =>
            folderQuery ? entry.mimeType === folderMime : entry.mimeType !== folderMime,
          )
          return Response.json({ files: matches.map((entry) => ({ mimeType: folderMime, ...entry })) })
        }
        if (url.pathname.startsWith('/drive/v3/files/') && request.method === 'PATCH') {
          return Response.json({ trashed: true })
        }
        return new Response('unexpected', { status: 500 })
      })
      const gateway = createGoogleDriveStorageGateway(fetchMock as typeof fetch)
      const writes = () =>
        calls.filter((call) => call.method !== 'GET' && call.url.origin !== 'https://oauth2.googleapis.com')
      return { gateway, calls, writes }
    }
    const file = { objectKey: 'Movies/Film.mkv', sizeBytes: 6 }
    const folder = (id: string, name: string): Entry => ({ id, name, mimeType: folderMime })
    const video = (id: string, name: string): Entry => ({ id, name, mimeType: 'video/x-matroska', size: '6' })

    const lowerFile = gatewayWith({
      'folder_abc/movies': [folder('folder-movies', 'Movies')],
      'folder-movies/film.mkv': [video('file-lower', 'film.mkv')],
    })
    await expect(lowerFile.gateway.removeFile?.(baseConfig, file)).resolves.toBeUndefined()
    expect(lowerFile.writes()).toEqual([])

    const lowerFolder = gatewayWith({
      'folder_abc/movies': [folder('folder-movies', 'movies')],
    })
    await expect(lowerFolder.gateway.removeFile?.(baseConfig, file)).resolves.toBeUndefined()
    expect(lowerFolder.writes()).toEqual([])

    const both = gatewayWith({
      'folder_abc/movies': [folder('folder-movies', 'Movies')],
      'folder-movies/film.mkv': [video('file-exact', 'Film.mkv'), video('file-lower', 'film.mkv')],
    })
    await expect(both.gateway.removeFile?.(baseConfig, file)).resolves.toBeUndefined()
    expect(both.writes()).toHaveLength(1)
    expect(both.writes()[0]?.method).toBe('PATCH')
    expect(both.writes()[0]?.url.pathname).toBe('/drive/v3/files/file-exact')
    expect(both.calls.some((call) => call.method === 'DELETE')).toBe(false)
  })

  it('case 1 opens a marked key in its own folder whatever the storage bucket is', async () => {
    const FOLDER = 'application/vnd.google-apps.folder'
    const requests: URL[] = []
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = input instanceof Request ? input : new Request(input, init)
      const url = new URL(request.url)
      if (url.pathname === '/token') return Response.json({ access_token: 'token' })
      requests.push(url)
      if (url.pathname === '/drive/v3/files' && request.method === 'GET') {
        const q = url.searchParams.get('q') ?? ''
        const name = /name = '([^']*)'/u.exec(q)?.[1] ?? ''
        const parent = /'([^']*)' in parents/u.exec(q)?.[1] ?? ''
        const folderQuery = q.includes(`mimeType = '${FOLDER}'`)
        if (folderQuery && name === 'Movies' && parent === 'A')
          return Response.json({ files: [{ id: 'movies-a', name: 'Movies', mimeType: FOLDER }] })
        if (folderQuery && name === 'Movies' && parent === 'B')
          return Response.json({ files: [{ id: 'movies-b', name: 'Movies', mimeType: FOLDER }] })
        if (!folderQuery && name === 'Film.mkv' && parent === 'movies-a')
          return Response.json({ files: [{ id: 'film', name: 'Film.mkv', mimeType: 'video/x-matroska', size: '12' }] })
        if (!folderQuery && name === 'Film.mkv' && parent === 'movies-b')
          return Response.json({ files: [{ id: 'other', name: 'Film.mkv', mimeType: 'video/x-matroska', size: '12' }] })
        return Response.json({ files: [] })
      }
      return new Response('unexpected', { status: 500 })
    })
    const gateway = createGoogleDriveStorageGateway(fetchMock as typeof fetch)
    const marked = 'folder-id:A/Movies/Film.mkv'
    const url = 'https://www.googleapis.com/drive/v3/files/film?alt=media&supportsAllDrives=true'
    expect(await gateway.createDownloadRequest?.({ ...baseConfig, bucket: 'A' }, { objectKey: marked })).toMatchObject({
      url,
    })
    expect(await gateway.createDownloadRequest?.({ ...baseConfig, bucket: 'B' }, { objectKey: marked })).toMatchObject({
      url,
    })
    for (const request of requests) expect(request.search).not.toContain('B')
  })
  it('case 2 looks up a folder-id:root key under root', async () => {
    const FOLDER = 'application/vnd.google-apps.folder'
    const requests: URL[] = []
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = input instanceof Request ? input : new Request(input, init)
      const url = new URL(request.url)
      if (url.pathname === '/token') return Response.json({ access_token: 'token' })
      requests.push(url)
      if (url.pathname === '/drive/v3/files' && request.method === 'GET') {
        const q = url.searchParams.get('q') ?? ''
        if (q.startsWith("name = 'Movies'") && q.includes("'root' in parents"))
          return Response.json({ files: [{ id: 'movies-root', name: 'Movies', mimeType: FOLDER }] })
        if (q.startsWith("name = 'Film.mkv'") && q.includes("'movies-root' in parents"))
          return Response.json({
            files: [{ id: 'film-root', name: 'Film.mkv', mimeType: 'video/x-matroska', size: '12' }],
          })
        return Response.json({ files: [] })
      }
      return new Response('unexpected', { status: 500 })
    })
    const gateway = createGoogleDriveStorageGateway(fetchMock as typeof fetch)
    const request = await gateway.createDownloadRequest?.(
      { ...baseConfig, bucket: 'A' },
      { objectKey: 'folder-id:root/Movies/Film.mkv' },
    )
    expect(request?.url).toBe('https://www.googleapis.com/drive/v3/files/film-root?alt=media&supportsAllDrives=true')
    expect(requests.some((url) => url.searchParams.get('q')?.includes("'root' in parents"))).toBe(true)
    expect(requests.every((url) => !url.searchParams.get('q')?.includes("'A' in parents"))).toBe(true)
  })

  it('case 3 locates a marked upload and names a missing file without the marker', async () => {
    const FOLDER = 'application/vnd.google-apps.folder'
    let present = true
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = input instanceof Request ? input : new Request(input, init)
      const url = new URL(request.url)
      if (url.pathname === '/token') return Response.json({ access_token: 'token' })
      if (url.pathname === '/drive/v3/files' && request.method === 'GET') {
        const q = url.searchParams.get('q') ?? ''
        if (q.startsWith("name = 'Movies'") && q.includes("'A' in parents") && q.includes(`mimeType = '${FOLDER}'`))
          return Response.json({ files: [{ id: 'movies-a', name: 'Movies', mimeType: FOLDER }] })
        if (q.startsWith("name = 'Film.mkv'") && q.includes("'movies-a' in parents"))
          return Response.json({
            files: present ? [{ id: 'film', name: 'Film.mkv', mimeType: 'video/x-matroska', size: '12' }] : [],
          })
        return Response.json({ files: [] })
      }
      return new Response('unexpected', { status: 500 })
    })
    const gateway = createGoogleDriveStorageGateway(fetchMock as typeof fetch)
    const source = { ...baseConfig, bucket: 'A' }
    const marked = 'folder-id:A/Movies/Film.mkv'
    expect(await gateway.locateUpload?.(source, marked)).toBe(marked)
    present = false
    expect(await gateway.locateUpload?.(source, marked)).toBeNull()
    const error = await gateway
      .createDownloadRequest?.(source, { objectKey: 'folder-id:A/Movies/Missing.mkv' })
      .catch((cause: unknown) => cause)
    expect(error).toBeInstanceOf(Error)
    expect((error as Error).message).toBe('Google Drive file not found: Movies/Missing.mkv')
    expect((error as Error).message).not.toContain('folder-id:')
  })

  it('case 4 creates upload folders under the folder in the key', async () => {
    const FOLDER = 'application/vnd.google-apps.folder'
    const created: Array<{ name: string; parents: string[] }> = []
    const queries: string[] = []
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = input instanceof Request ? input : new Request(input, init)
      const url = new URL(request.url)
      if (url.pathname === '/token') return Response.json({ access_token: 'token' })
      if (url.pathname === '/drive/v3/files' && request.method === 'GET') {
        queries.push(url.searchParams.get('q') ?? '')
        return Response.json({ files: [] })
      }
      if (url.pathname === '/drive/v3/files' && request.method === 'POST') {
        const body = (await request.json()) as { name: string; mimeType: string; parents: string[] }
        expect(body.mimeType).toBe(FOLDER)
        created.push({ name: body.name, parents: body.parents })
        return Response.json({ id: `folder-${body.name}` })
      }
      if (url.pathname === '/upload/drive/v3/files' && url.searchParams.get('uploadType') === 'resumable') {
        return new Response(null, { status: 200, headers: { Location: 'https://www.googleapis.com/session/1' } })
      }
      return new Response('unexpected', { status: 500 })
    })
    const gateway = createGoogleDriveStorageGateway(fetchMock as typeof fetch)
    await gateway.createMultipartUpload(
      { ...baseConfig, bucket: 'B' },
      {
        objectKey: 'folder-id:B/Movies/New/New.mkv',
        fileName: 'New.mkv',
        totalBytes: 10,
        partSizeBytes: 10,
        contentType: 'video/x-matroska',
      },
    )
    expect(created).toEqual([
      { name: 'Movies', parents: ['B'] },
      { name: 'New', parents: ['folder-Movies'] },
    ])
    expect(created.every((folder) => !folder.name.includes('folder-id:'))).toBe(true)
    expect(queries.every((query) => !query.includes('folder-id:'))).toBe(true)
  })

  it('case 5 removes a marked file from its own folder and not the same path in the bucket', async () => {
    const FOLDER = 'application/vnd.google-apps.folder'
    const patched: string[] = []
    type Entry = { id: string; name: string; mimeType: string; size?: string }
    const entries: Record<string, Entry[]> = {
      'A/Movies': [{ id: 'movies-a', name: 'Movies', mimeType: FOLDER }],
      'B/Movies': [{ id: 'movies-b', name: 'Movies', mimeType: FOLDER }],
      'movies-a/Film.mkv': [{ id: 'film-a', name: 'Film.mkv', mimeType: 'video/x-matroska', size: '6' }],
      'movies-b/Film.mkv': [{ id: 'film-b', name: 'Film.mkv', mimeType: 'video/x-matroska', size: '6' }],
    }
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = input instanceof Request ? input : new Request(input, init)
      const url = new URL(request.url)
      if (url.pathname === '/token') return Response.json({ access_token: 'token' })
      if (url.pathname === '/drive/v3/files' && request.method === 'GET') {
        const q = url.searchParams.get('q') ?? ''
        const name = /name = '([^']*)'/u.exec(q)?.[1] ?? ''
        const parent = /'([^']*)' in parents/u.exec(q)?.[1] ?? ''
        const folderQuery = q.includes(`mimeType = '${FOLDER}'`)
        const matches = (entries[`${parent}/${name}`] ?? []).filter((entry) =>
          folderQuery ? entry.mimeType === FOLDER : entry.mimeType !== FOLDER,
        )
        return Response.json({ files: matches })
      }
      if (url.pathname.startsWith('/drive/v3/files/') && request.method === 'PATCH') {
        patched.push(url.pathname.split('/').pop() ?? '')
        return Response.json({ trashed: true })
      }
      return new Response('unexpected', { status: 500 })
    })
    const gateway = createGoogleDriveStorageGateway(fetchMock as typeof fetch)
    await gateway.removeFile?.(
      { ...baseConfig, bucket: 'B' },
      { objectKey: 'folder-id:A/Movies/Film.mkv', sizeBytes: 6 },
    )
    expect(patched).toEqual(['film-a'])
  })
})
