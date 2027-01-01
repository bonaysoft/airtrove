import { describe, expect, it, vi } from 'vitest'
import type { StorageConfig, StorageGateway, StoredFile, StoredFilePage } from '../ports'
import { walkFolders } from './folder-walk'
import { createGoogleDriveStorageGateway } from './google-drive'
import { createOneDriveStorageGateway } from './onedrive'
import { createS3StorageGateway } from './s3'
import { createZpanStorageGateway } from './zpan'

type Route = (url: URL, init: RequestInit | undefined) => Response | undefined

function fakeFetch(...routes: Route[]) {
  const calls: Array<{ url: URL; init?: RequestInit }> = []
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input))
    calls.push({ url, init })
    for (const route of routes) {
      const response = route(url, init)
      if (response) return response
    }
    return new Response('unexpected', { status: 500 })
  })
  return { fetchMock: fetchMock as unknown as typeof fetch, calls }
}

async function listAll(gateway: StorageGateway, config: StorageConfig, path: string) {
  const files: StoredFile[] = []
  let cursor: string | null = null
  do {
    const page = await gateway.listFiles(config, { path, cursor })
    files.push(...page.files)
    cursor = page.cursor
  } while (cursor)
  return files
}

const token: Route = (url) =>
  url.pathname.endsWith('/token') ? Response.json({ access_token: 'access-token' }) : undefined

describe('folder walk', () => {
  it('visits subfolders after the pages of the current folder', async () => {
    const tree: Record<string, { files: string[]; folders: string[] }> = {
      '': { files: ['a'], folders: ['x', 'y'] },
      x: { files: ['x/b'], folders: [] },
      y: { files: [], folders: [] },
    }
    const visited: string[] = []
    let cursor: string | null = null
    do {
      const page: StoredFilePage = await walkFolders('', cursor, async (folder: string, pageToken) => {
        visited.push(`${folder}:${pageToken ?? 'first'}`)
        const node = tree[folder]
        const firstPage = pageToken === null && folder === ''
        return {
          files: (firstPage ? node.files : []).map((key) => ({ key, name: key, sizeBytes: 1 })),
          folders: firstPage ? node.folders : [],
          next: firstPage ? 'second' : null,
        }
      })
      cursor = page.cursor
    } while (cursor)
    expect(visited).toEqual([':first', ':second', 'x:first', 'y:first'])
  })

  it('bounds the page count and parallel requests even for a wide tree of empty folders', async () => {
    const folders = Array.from({ length: 30 }, (_, index) => `folder-${index}`)
    const visited: string[] = []
    let active = 0
    let peak = 0
    const list = async (folder: string) => {
      visited.push(folder)
      peak = Math.max(peak, ++active)
      await Promise.resolve()
      active--
      return { files: [], folders: folder === '' ? folders : [], next: null }
    }
    const first = await walkFolders('', null, list)
    expect(peak).toBe(2)
    expect(visited).toHaveLength(12)
    expect(first).toMatchObject({ foldersVisited: 12, pendingFolders: 19, currentFolder: 'folder-10' })
    const second = await walkFolders('', first.cursor, list)
    const last = await walkFolders('', second.cursor, list)
    expect(last).toMatchObject({ foldersVisited: 7, pendingFolders: 0, cursor: null })
    expect(visited).toEqual(['', ...folders])
  })

  it('saves both sibling continuations and their children without counting a folder twice', async () => {
    const list = async (folder: string, page: string | null) => {
      if (folder === '') return { files: [], folders: ['a', 'b'], next: null }
      if (folder.endsWith('/child')) return { files: [], folders: [], next: null }
      if (page === null) {
        const files = Array.from({ length: 50 }, (_, i) => ({ key: `${folder}/${i}`, name: String(i), sizeBytes: 1 }))
        return { files, folders: [`${folder}/child`], next: `private-${folder}` }
      }
      expect(page).toBe(`private-${folder}`)
      return { files: [{ key: `${folder}/last`, name: 'last', sizeBytes: 2 }], folders: [], next: null }
    }
    const first = await walkFolders('', null, list)
    expect(first.files).toHaveLength(100)
    expect(first).toMatchObject({ foldersVisited: 3, pendingFolders: 4, currentFolder: 'b' })
    expect(first.cursor).not.toContain('sizeBytes')
    const last = await walkFolders('', first.cursor, list)
    expect(last.files.map((file) => file.key)).toEqual(['a/last', 'b/last'])
    expect(last).toMatchObject({ foldersVisited: 2, pendingFolders: 0, currentFolder: 'b/child', cursor: null })
  })

  it('stops scheduling work after a slow page and rejects a stuck continuation', async () => {
    let millis = 0
    const list = async () => {
      millis += 5_000
      return { files: [], folders: [], next: 'private' }
    }
    const first = await walkFolders('Shows', null, list, () => new Date(millis))
    expect(first).toMatchObject({ currentFolder: 'Shows', pendingFolders: 1, foldersVisited: 1 })
    await expect(walkFolders('Shows', first.cursor, list)).rejects.toThrow('repeated page token')
  })

  it.each([
    'private-broken-cursor',
    JSON.stringify({ pages: [], pending: [] }),
    JSON.stringify({ pages: [{ folder: 'Shows', page: '' }], pending: [] }),
    JSON.stringify({ current: 'Shows', page: 0, pending: [] }),
  ])('does not complete a scan from a damaged saved cursor %s', async (cursor) => {
    const list = vi.fn(async () => ({ files: [], folders: [], next: null }))
    await expect(walkFolders('Shows', cursor, list)).rejects.toThrow(/^Storage listing cursor is invalid\.$/)
    expect(list).not.toHaveBeenCalled()
  })

  it('rejects pagination that cycles through multiple tokens within a batch', async () => {
    await expect(
      walkFolders('Shows', null, async (_, page) => ({
        files: [],
        folders: [],
        next: page === 'a' ? 'b' : 'a',
      })),
    ).rejects.toThrow('repeated page token')
  })
})

describe('S3 listing and links', () => {
  const config: StorageConfig = {
    kind: 's3',
    endpoint: 'https://s3.example.test',
    bucket: 'media',
    region: 'us-east-1',
    prefix: null,
    credentials: { accessKeyId: 'AKIA', secretAccessKey: 'SECRET' },
    options: { forcePathStyle: true },
  }

  it('lists the objects under a folder page by page, skipping folder markers', async () => {
    const { fetchMock, calls } = fakeFetch((url) => {
      if (url.searchParams.get('list-type') !== '2') return undefined
      return url.searchParams.get('continuation-token')
        ? new Response(
            '<ListBucketResult><IsTruncated>false</IsTruncated><Contents><Key>Movies/B &amp; C.mkv</Key><Size>7</Size></Contents></ListBucketResult>',
          )
        : new Response(
            '<ListBucketResult><IsTruncated>true</IsTruncated><NextContinuationToken>t2</NextContinuationToken><Contents><Key>Movies/A.mkv</Key><Size>5</Size></Contents><Contents><Key>Movies/</Key><Size>0</Size></Contents></ListBucketResult>',
          )
    })
    const files = await listAll(createS3StorageGateway(fetchMock), config, '/Movies/')
    expect(files).toEqual([
      { key: 'Movies/A.mkv', name: 'A.mkv', sizeBytes: 5 },
      { key: 'Movies/B & C.mkv', name: 'B & C.mkv', sizeBytes: 7 },
    ])
    expect(calls[0].url.searchParams.get('prefix')).toBe('Movies/')
    expect(calls[0].url.searchParams.get('max-keys')).toBe('200')
    expect(calls[1].url.searchParams.get('continuation-token')).toBe('t2')
  })

  it('fails loudly when listing fails', async () => {
    const { fetchMock } = fakeFetch(() => new Response('denied', { status: 403 }))
    await expect(createS3StorageGateway(fetchMock).listFiles(config, { path: '', cursor: null })).rejects.toThrow(
      'S3 ListObjectsV2 failed with HTTP 403.',
    )
  })

  it('uses the decoded S3 ETag for same-size changes and omits weak or missing tags', async () => {
    let tag = '&quot;first-2&quot;'
    const { fetchMock } = fakeFetch(
      () =>
        new Response(
          `<ListBucketResult><IsTruncated>false</IsTruncated><Contents><Key>a</Key><ETag>${tag}</ETag><Size>5</Size></Contents></ListBucketResult>`,
        ),
    )
    const gateway = createS3StorageGateway(fetchMock)
    const revision = async () => (await listAll(gateway, config, ''))[0].revision
    const first = await revision()
    expect(first).toContain('"first-2"')
    tag = '"first-2"'
    expect(await revision()).toBe(first)
    tag = '"replacement"'
    expect(await revision()).not.toBe(first)
    tag = 'W/"weak"'
    expect(await revision()).toBeUndefined()
    tag = ''
    expect(await revision()).toBeUndefined()
  })

  it('does not treat a truncated page without a continuation as the end of S3', async () => {
    const { fetchMock } = fakeFetch(
      () => new Response('<ListBucketResult><IsTruncated>true</IsTruncated></ListBucketResult>'),
    )
    await expect(createS3StorageGateway(fetchMock).listFiles(config, { path: '', cursor: null })).rejects.toThrow(
      'incomplete',
    )
  })

  it.each([
    '<KeyCount>1</KeyCount><Contents><Size>3</Size></Contents>',
    '<Contents><Key/><Size>3</Size></Contents>',
    '<Contents><Key>movie</Key><Size>NaN</Size></Contents>',
    '<Contents><Key>movie</Key><Key>other</Key><Size>3</Size></Contents>',
    '<KeyCount>2</KeyCount><Contents><Key>movie</Key><Size>3</Size></Contents>',
    '<KeyCount>invalid</KeyCount>',
    '<Prefix>another-library/</Prefix>',
    '<ContinuationToken>another-page</ContinuationToken>',
    '<Key>unwrapped</Key><Size>3</Size>',
    '<Contents><Key>movie</Key><Size>3</Size>',
    '<CommonPrefixes><Prefix>Shows/</Prefix></CommonPrefixes>',
    '<NextContinuationToken>unread</NextContinuationToken>',
    '<IsTruncated>true</IsTruncated>',
  ])('rejects an unreliable final S3 page containing %s', async (content) => {
    const { fetchMock } = fakeFetch(
      () => new Response(`<ListBucketResult><IsTruncated>false</IsTruncated>${content}</ListBucketResult>`),
    )
    await expect(createS3StorageGateway(fetchMock).listFiles(config, { path: '', cursor: 'second' })).rejects.toThrow(
      'incomplete',
    )
  })

  it('accepts a complete empty S3 page when the echoed prefix and cursor match', async () => {
    const { fetchMock } = fakeFetch(
      () =>
        new Response(`<ListBucketResult>
      <IsTruncated>false</IsTruncated><Prefix>Movies/</Prefix><KeyCount>0</KeyCount>
      <ContinuationToken>second</ContinuationToken></ListBucketResult>`),
    )
    await expect(
      createS3StorageGateway(fetchMock).listFiles(config, { path: 'Movies', cursor: 'second' }),
    ).resolves.toEqual({
      files: [],
      cursor: null,
    })
  })

  it('rejects a partial HTTP response even when its contents look complete', async () => {
    const { fetchMock } = fakeFetch(
      () => new Response('<ListBucketResult><IsTruncated>false</IsTruncated></ListBucketResult>', { status: 206 }),
    )
    await expect(createS3StorageGateway(fetchMock).listFiles(config, { path: '', cursor: null })).rejects.toThrow(
      'HTTP 206',
    )
  })

  it('reads XML entities and counts folder markers before filtering a namespaced S3 page', async () => {
    const { fetchMock } = fakeFetch(
      () =>
        new Response(`<?xml version="1.0"?>
      <ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">
        <KeyCount>2</KeyCount><IsTruncated>true</IsTruncated>
        <Contents><Key>Movies/</Key><Size>0</Size></Contents>
        <Contents><Key>Movies/A&#39;s.mkv</Key><Size>7</Size></Contents>
        <NextContinuationToken>a&amp;b</NextContinuationToken>
      </ListBucketResult>`),
    )
    expect(await createS3StorageGateway(fetchMock).listFiles(config, { path: 'Movies', cursor: null })).toEqual({
      files: [{ key: "Movies/A's.mkv", name: "A's.mkv", sizeBytes: 7 }],
      cursor: 'a&b',
    })
  })

  it('rejects S3 documents that declare external entities', async () => {
    const { fetchMock, calls } = fakeFetch(
      () =>
        new Response(`<!DOCTYPE ListBucketResult SYSTEM "https://other.test/dtd">
      <ListBucketResult><IsTruncated>false</IsTruncated></ListBucketResult>`),
    )
    await expect(createS3StorageGateway(fetchMock).listFiles(config, { path: '', cursor: null })).rejects.toThrow(
      'incomplete',
    )
    expect(calls).toHaveLength(1)
  })

  it('locates an upload at its objectKey when the object exists', async () => {
    const { fetchMock } = fakeFetch((url, init) => {
      if (init?.method !== 'HEAD') return undefined
      if (url.pathname.includes('gone')) return new Response(null, { status: 404 })
      if (url.pathname.includes('denied')) return new Response(null, { status: 403 })
      return new Response(null, { status: 200 })
    })
    const gateway = createS3StorageGateway(fetchMock)
    expect(await gateway.locateUpload(config, 'lib/dl/A.mkv')).toBe('lib/dl/A.mkv')
    expect(await gateway.locateUpload(config, 'lib/dl/gone.mkv')).toBeNull()
    await expect(gateway.locateUpload(config, 'lib/dl/denied.mkv')).rejects.toThrow('HeadObject failed with HTTP 403')
  })
})

describe('ZPan listing and links', () => {
  const config: StorageConfig = {
    kind: 'zpan',
    endpoint: 'https://zpan.example.test',
    bucket: 'default',
    region: 'auto',
    prefix: '/media/',
    credentials: { clientId: 'client-1', clientSecret: 'client-secret-1', refreshToken: 'refresh-1' },
    options: { forcePathStyle: true },
    session: { accessToken: async () => 'zpan-access-token', invalidate: () => undefined },
  }
  const objects: Route = (url) => {
    if (url.pathname === '/api/objects/obj-a')
      return Response.json({ id: 'obj-a', downloadUrl: 'https://cdn.zpan.test/a' })
    if (url.pathname === '/api/objects/obj-nolink') return Response.json({ id: 'obj-nolink' })
    if (url.pathname !== '/api/objects') return undefined
    const parent = url.searchParams.get('parent')
    const name = url.searchParams.get('name')
    const entry = (id: string, entryName: string, dirtype: number, size: number) => ({
      id,
      name: entryName,
      parent,
      size,
      dirtype,
    })
    if (name) {
      return Response.json({
        items:
          name === 'A.mkv' && (parent === 'media' || parent === 'media/Movies')
            ? [entry('obj-a', 'A.mkv', 0, 5)]
            : name === 'NoLink.mkv'
              ? [entry('obj-nolink', 'NoLink.mkv', 0, 1)]
              : [],
        nextPageToken: null,
      })
    }
    if (parent === 'Movies' && !url.searchParams.get('pageToken')) {
      return Response.json({ items: [entry('obj-a', 'A.mkv', 0, 5), entry('dir-x', 'X', 1, 0)], nextPageToken: 'p2' })
    }
    if (parent === 'Movies') return Response.json({ items: [entry('obj-b', 'B.mkv', 0, 6)], nextPageToken: null })
    if (parent === 'Movies/X') return Response.json({ items: [entry('obj-c', 'C.mkv', 0, 7)], nextPageToken: null })
    return Response.json({ items: 'invalid' })
  }

  it('lists a folder tree by path', async () => {
    const { fetchMock } = fakeFetch(objects)
    expect(await listAll(createZpanStorageGateway(fetchMock), config, 'Movies')).toEqual([
      { key: 'Movies/A.mkv', name: 'A.mkv', sizeBytes: 5 },
      { key: 'Movies/B.mkv', name: 'B.mkv', sizeBytes: 6 },
      { key: 'Movies/X/C.mkv', name: 'C.mkv', sizeBytes: 7 },
    ])
  })

  it('shares one ZPan refresh across concurrent 401s and versions files by identity, timestamp and size', async () => {
    const session = {
      accessToken: vi.fn().mockResolvedValueOnce('stale').mockResolvedValue('fresh'),
      invalidate: vi.fn(),
    }
    const { fetchMock, calls } = fakeFetch((url, init) => {
      const parent = url.searchParams.get('parent')
      if (!parent) return Response.json({ items: ['a', 'b'].map((name) => ({ id: name, name, dirtype: 1 })) })
      if (new Headers(init?.headers).get('Authorization') === 'Bearer stale') return new Response(null, { status: 401 })
      return Response.json({
        items: [
          { id: `id-${parent}`, name: 'movie', object: 'key', updatedAt: '2026-01-01T00:00:00Z', size: 1, dirtype: 0 },
        ],
      })
    })
    const page = await createZpanStorageGateway(fetchMock).listFiles({ ...config, session }, { path: '', cursor: null })
    expect(page).toMatchObject({ cursor: null, pendingFolders: 0, foldersVisited: 3, currentFolder: 'b' })
    expect(page.files.map((file) => file.key)).toEqual(['a/movie', 'b/movie'])
    expect(page.files.map((file) => file.revision)).toEqual(
      ['id-a', 'id-b'].map((id) => JSON.stringify([id, '2026-01-01T00:00:00Z', 1])),
    )
    expect(session.accessToken).toHaveBeenCalledTimes(2)
    expect(session.invalidate).toHaveBeenCalledOnce()
    expect(calls).toHaveLength(5)
  })

  it('stops at a rate-limited wave and retries the same legacy cursor without losing a sibling', async () => {
    const input = { path: '', cursor: JSON.stringify({ current: 'a', page: null, pending: ['b', 'c'] }) }
    let throttled = true
    const { fetchMock, calls } = fakeFetch((url) => {
      const parent = url.searchParams.get('parent')
      if (throttled && parent === 'b') return new Response(null, { status: 429 })
      return Response.json({ items: [{ id: parent, name: 'movie', dirtype: 0 }] })
    })
    const gateway = createZpanStorageGateway(fetchMock)
    await expect(gateway.listFiles(config, input)).rejects.toThrow('HTTP 429')
    expect(calls).toHaveLength(2)
    throttled = false
    const page = await gateway.listFiles(config, input)
    expect(page.files.map((file) => file.key)).toEqual(['a/movie', 'b/movie', 'c/movie'])
    expect(page).toMatchObject({ foldersVisited: 3, pendingFolders: 0, cursor: null })
  })

  it('rejects a malformed listing', async () => {
    const { fetchMock } = fakeFetch(objects)
    await expect(
      createZpanStorageGateway(fetchMock).listFiles(config, { path: 'Other', cursor: null }),
    ).rejects.toThrow('ZPan object list response is invalid.')
  })

  it('does not silently drop a malformed ZPan continuation', async () => {
    const { fetchMock } = fakeFetch(() => Response.json({ items: [], nextPageToken: 123 }))
    await expect(createZpanStorageGateway(fetchMock).listFiles(config, { path: '', cursor: null })).rejects.toThrow(
      'ZPan object list response is invalid.',
    )
  })

  it.each([
    { items: [{ id: '1', name: 'Videos' }] },
    { items: [{ id: '1', name: 'Videos', dirtype: 3 }] },
    { items: [{ id: '1', name: '', dirtype: 1 }] },
    { items: [{ id: '', name: 'movie', dirtype: 0 }] },
    { items: [], nextPageToken: ' ' },
  ])('rejects a ZPan page with invalid entries or pagination %j', async (payload) => {
    const { fetchMock } = fakeFetch(() => Response.json(payload))
    await expect(createZpanStorageGateway(fetchMock).listFiles(config, { path: '', cursor: null })).rejects.toThrow(
      'ZPan object list response is invalid.',
    )
  })

  it('visits ZPan system folders and never publishes an echoed page token if a later page fails', async () => {
    const { fetchMock, calls } = fakeFetch((url) => {
      if (!url.searchParams.get('parent')) return Response.json({ items: [{ id: '1', name: 'Videos', dirtype: 2 }] })
      const page = url.searchParams.get('pageToken')
      if (!page) return Response.json({ items: [], nextPageToken: 'private-page' })
      return Response.json({ error: { message: `Invalid pageToken: ${page}` } }, { status: 400 })
    })
    await expect(createZpanStorageGateway(fetchMock).listFiles(config, { path: '', cursor: null })).rejects.toThrow(
      /^ZPan list objects failed \(HTTP 400\)$/,
    )
    expect(calls[2].url.searchParams.get('pageToken')).toBe('private-page')
  })

  it('does not publish a continuation URL from a transport failure', async () => {
    const { fetchMock } = fakeFetch((url) => {
      if (url.searchParams.has('pageToken')) throw new Error(`Failed to fetch ${url}`)
      return Response.json({ items: [], nextPageToken: 'private-page' })
    })
    await expect(createZpanStorageGateway(fetchMock).listFiles(config, { path: '', cursor: null })).rejects.toThrow(
      /^Storage listing request failed\.$/,
    )
  })

  it('locates an upload at its object key and links it by path', async () => {
    const { fetchMock, calls } = fakeFetch(objects)
    const gateway = createZpanStorageGateway(fetchMock)
    expect(await gateway.locateUpload(config, 'media/Movies/A.mkv')).toBe('media/Movies/A.mkv')
    expect(calls[0].url.searchParams.get('parent')).toBe('media/Movies')
    expect(calls[0].url.searchParams.get('name')).toBe('A.mkv')
    expect(await gateway.locateUpload(config, 'media/Movies/missing.mkv')).toBeNull()

    expect(await gateway.createDownloadLink?.(config, { objectKey: 'media/A.mkv', expiresInSeconds: 60 })).toBe(
      'https://cdn.zpan.test/a',
    )
    await expect(
      gateway.createDownloadLink?.(config, { objectKey: 'missing.mkv', expiresInSeconds: 60 }),
    ).rejects.toThrow('ZPan file not found: missing.mkv')
    await expect(
      gateway.createDownloadLink?.(config, { objectKey: 'NoLink.mkv', expiresInSeconds: 60 }),
    ).rejects.toThrow('did not include a downloadUrl')
  })
})

describe('OneDrive listing and links', () => {
  const config: StorageConfig = {
    kind: 'onedrive',
    endpoint: 'https://graph.example.test',
    bucket: 'me/drive',
    region: 'auto',
    prefix: 'media',
    credentials: { clientId: 'id', refreshToken: 'refresh', tokenEndpoint: 'https://login.example.test/token' },
    options: { forcePathStyle: true },
  }
  const graph: Route = (url) => {
    const path = decodeURIComponent(url.pathname)
    if (path === '/v1.0/me/drive/root/children') {
      return Response.json({
        value: [
          { id: 'i1', name: 'A.mkv', size: 5, file: {} },
          { id: 'f1', name: 'Shows', folder: {} },
        ],
        '@odata.nextLink': 'https://graph.example.test/v1.0/me/drive/root/children?page=2',
      })
    }
    if (path === '/v1.0/me/drive/root:/Shows:/children')
      return Response.json({ value: [{ id: 'i3', name: 'S01E01.mkv', file: {} }] })
    if (path === '/v1.0/me/drive/root:/media/A.mkv') {
      return Response.json({ id: 'i1', '@microsoft.graph.downloadUrl': 'https://dl.example.test/a' })
    }
    if (path === '/v1.0/me/drive/root:/media/nolink.mkv') return Response.json({ id: 'i9' })
    if (path === '/v1.0/me/drive/root:/media/denied.mkv') return new Response(null, { status: 403 })
    return new Response(null, { status: 404 })
  }
  const nextPage: Route = (url) =>
    url.searchParams.get('page') === '2'
      ? Response.json({
          value: [
            {
              id: 'i2',
              name: 'B.mkv',
              size: 6,
              file: {},
              video: {
                width: 1920,
                height: 800,
                duration: 7_500_000,
                fourCC: 'H264',
                audioFormat: 'DTS',
                audioChannels: 6,
              },
            },
            { id: 'i4', name: 'C.mkv', size: 7, file: {}, video: {} },
          ],
        })
      : undefined

  it('lists the drive tree by path, following next links', async () => {
    const { fetchMock, calls } = fakeFetch(token, nextPage, graph)
    expect(await listAll(createOneDriveStorageGateway(fetchMock), config, '')).toEqual([
      { objectId: 'i1', key: 'A.mkv', name: 'A.mkv', sizeBytes: 5 },
      {
        objectId: 'i2',
        key: 'B.mkv',
        name: 'B.mkv',
        sizeBytes: 6,
        media: {
          width: 1920,
          height: 800,
          durationSeconds: 7500,
          videoCodec: 'H264',
          audioCodec: 'DTS',
          audioChannels: 6,
        },
      },
      {
        objectId: 'i4',
        key: 'C.mkv',
        name: 'C.mkv',
        sizeBytes: 7,
        media: {
          width: null,
          height: null,
          durationSeconds: null,
          videoCodec: null,
          audioCodec: null,
          audioChannels: null,
        },
      },
      { objectId: 'i3', key: 'Shows/S01E01.mkv', name: 'S01E01.mkv', sizeBytes: 0 },
    ])
    expect(calls.filter(({ url }) => url.pathname.endsWith('/token'))).toHaveLength(1)
    expect(calls[0].init?.signal).toBeInstanceOf(AbortSignal)
    expect(calls.every(({ init }) => init?.signal === calls[0].init?.signal)).toBe(true)
  })

  it('requests OneDrive tags and distinguishes content changes and replacement items at the same path', async () => {
    const item = { id: '1', name: 'file', file: {}, size: 5, eTag: '"one"', cTag: 'content' }
    const { fetchMock } = fakeFetch(token, (url) => {
      expect(url.searchParams.get('$select')?.split(',')).toEqual(expect.arrayContaining(['eTag', 'cTag']))
      return Response.json({ value: [item] })
    })
    const gateway = createOneDriveStorageGateway(fetchMock)
    const revision = async () => (await listAll(gateway, config, ''))[0].revision
    const first = await revision()
    expect(first).toBeTruthy()
    expect(await revision()).toBe(first)
    item.eTag = '"two"'
    expect(await revision()).not.toBe(first)
    item.eTag = ''
    const contentOnly = await revision()
    expect(contentOnly).toBeTruthy()
    item.id = '2'
    expect(await revision()).not.toBe(contentOnly)
    item.cTag = ' '
    expect(await revision()).toBeUndefined()
  })

  it('never sends a OneDrive bearer token to another origin via a continuation', async () => {
    const { fetchMock, calls } = fakeFetch(token, () =>
      Response.json({ value: [], '@odata.nextLink': 'https://other.test/next' }),
    )
    await expect(createOneDriveStorageGateway(fetchMock).listFiles(config, { path: '', cursor: null })).rejects.toThrow(
      'invalid pagination',
    )
    expect(calls.map(({ url }) => url.host)).toEqual(['login.example.test', 'graph.example.test'])
  })

  it('fails a malformed OneDrive page instead of completing an empty scan', async () => {
    const { fetchMock } = fakeFetch(token, () => Response.json({}))
    await expect(createOneDriveStorageGateway(fetchMock).listFiles(config, { path: '', cursor: null })).rejects.toThrow(
      'invalid file listing',
    )
  })

  it.each([
    { id: '1', name: 'Shows' },
    { id: '1', name: 'Shows', folder: {}, file: {} },
    { id: '1', name: 'Shows', folder: false },
    { id: '1', name: 'Shows', file: [] },
    { id: '1', name: ' ', file: {} },
    { name: 'Shows', folder: {} },
  ])('rejects an unidentifiable OneDrive item %j even alongside a valid file', async (item) => {
    const { fetchMock } = fakeFetch(token, () => Response.json({ value: [{ id: '0', name: 'a', file: {} }, item] }))
    await expect(createOneDriveStorageGateway(fetchMock).listFiles(config, { path: '', cursor: null })).rejects.toThrow(
      'invalid file listing',
    )
  })

  it.each(['', ' ', 'invalid-private-link', 123])('rejects an invalid OneDrive continuation %j', async (next) => {
    const { fetchMock } = fakeFetch(token, () => Response.json({ value: [], '@odata.nextLink': next }))
    await expect(createOneDriveStorageGateway(fetchMock).listFiles(config, { path: '', cursor: null })).rejects.toThrow(
      'invalid pagination',
    )
  })

  it('locates an upload at its objectKey and links it with its pre-authenticated URL', async () => {
    const { fetchMock } = fakeFetch(token, graph)
    const gateway = createOneDriveStorageGateway(fetchMock)
    expect(await gateway.locateUpload(config, 'media/A.mkv')).toBe('media/A.mkv')
    expect(await gateway.locateUpload(config, 'media/gone.mkv')).toBeNull()
    await expect(gateway.locateUpload(config, 'media/denied.mkv')).rejects.toThrow('get item failed with HTTP 403')
    expect(await gateway.createDownloadLink?.(config, { objectKey: 'media/A.mkv', expiresInSeconds: 60 })).toBe(
      'https://dl.example.test/a',
    )
    await expect(
      gateway.createDownloadLink?.(config, { objectKey: 'media/nolink.mkv', expiresInSeconds: 60 }),
    ).rejects.toThrow('did not include a download URL')
    await expect(
      gateway.createDownloadLink?.(config, { objectKey: 'media/denied.mkv', expiresInSeconds: 60 }),
    ).rejects.toThrow('OneDrive get item failed with HTTP 403.')
  })
})

describe('Google Drive listing', () => {
  const config: StorageConfig = {
    kind: 'google_drive',
    endpoint: 'https://drive.example.test',
    bucket: 'folder-root',
    region: 'auto',
    prefix: null,
    credentials: {
      clientId: 'id',
      clientSecret: 'secret',
      refreshToken: 'refresh',
      tokenEndpoint: 'https://oauth.example.test/token',
    },
    options: { forcePathStyle: true },
  }
  const files: Route = (url) => {
    if (url.pathname !== '/drive/v3/files') return undefined
    const q = url.searchParams.get('q') ?? ''
    const folder = 'application/vnd.google-apps.folder'
    if (q.startsWith("name = 'Movies'"))
      return Response.json({ files: [{ id: 'folder-movies', name: 'Movies', mimeType: folder }] })
    if (q.startsWith("name = 'Nope'") || q.startsWith("name = 'dl-1'")) return Response.json({ files: [] })
    if (q.startsWith("name = 'A.mkv'"))
      return Response.json({ files: [{ id: 'file-a', name: 'A.mkv', mimeType: 'video/x-matroska' }] })
    if (q.startsWith("name = 'O\\'Brien.mkv'")) return Response.json({ files: [] })
    if (q === "'folder-movies' in parents and trashed = false") {
      return url.searchParams.get('pageToken')
        ? Response.json({ files: [{ id: 'sub', name: 'Sub', mimeType: folder }] })
        : Response.json({
            files: [
              {
                id: 'file-a',
                name: 'A.mkv',
                mimeType: 'video/x-matroska',
                size: '5',
                videoMediaMetadata: { width: 1920, height: 800, durationMillis: '7500000' },
              },
              { id: 'file-c', name: 'C.mkv', mimeType: 'video/x-matroska', size: '6', videoMediaMetadata: {} },
            ],
            nextPageToken: 't2',
          })
    }
    if (q === "'sub' in parents and trashed = false")
      return Response.json({ files: [{ id: 'file-b', name: 'B.mkv', mimeType: 'video/mp4' }] })
    return new Response('denied', { status: 403 })
  }

  it('resolves the folder path, then lists its tree by path', async () => {
    const { fetchMock, calls } = fakeFetch(token, files)
    const gateway = createGoogleDriveStorageGateway(fetchMock)
    expect(await listAll(gateway, config, 'Movies')).toEqual([
      {
        key: 'Movies/A.mkv',
        objectId: 'file-a',
        name: 'A.mkv',
        sizeBytes: 5,
        media: {
          width: 1920,
          height: 800,
          durationSeconds: 7500,
          videoCodec: null,
          audioCodec: null,
          audioChannels: null,
        },
      },
      {
        key: 'Movies/C.mkv',
        objectId: 'file-c',
        name: 'C.mkv',
        sizeBytes: 6,
        media: {
          width: null,
          height: null,
          durationSeconds: null,
          videoCodec: null,
          audioCodec: null,
          audioChannels: null,
        },
      },
      { key: 'Movies/Sub/B.mkv', objectId: 'file-b', name: 'B.mkv', sizeBytes: 0 },
    ])
    expect(calls.filter(({ url }) => url.pathname.endsWith('/token'))).toHaveLength(1)
    await expect(gateway.listFiles(config, { path: 'Nope', cursor: null })).rejects.toThrow(
      'Google Drive folder not found: Nope',
    )
    await expect(gateway.listFiles(config, { path: '', cursor: null })).rejects.toThrow(
      'list files failed with HTTP 403',
    )
  })

  it('uses the full Google Drive version and file id even for same-size changes', async () => {
    const file = { id: 'id-1', name: 'a', mimeType: 'video/mp4', size: '5', version: '9007199254740992' }
    const { fetchMock } = fakeFetch(token, (url) => {
      expect(url.searchParams.get('fields')).toContain('version')
      return Response.json({ files: [file] })
    })
    const gateway = createGoogleDriveStorageGateway(fetchMock)
    const revision = async () => (await listAll(gateway, config, ''))[0].revision
    const first = await revision()
    expect(first).toBeTruthy()
    expect(await revision()).toBe(first)
    file.version = '9007199254740993'
    expect(await revision()).not.toBe(first)
    file.version = '9007199254740992'
    file.id = 'id-2'
    expect(await revision()).not.toBe(first)
    file.version = ''
    expect(await revision()).toBeUndefined()
  })

  it('resumes an old Google Drive page without exposing the id or token as folder progress', async () => {
    const cursor = JSON.stringify({
      current: { id: 'folder-movies', path: 'Movies' },
      page: 'private-page',
      pending: [],
    })
    const { fetchMock, calls } = fakeFetch(token, files)
    const page = await createGoogleDriveStorageGateway(fetchMock).listFiles(config, { path: 'Movies', cursor })
    expect(calls[1].url.searchParams.get('pageToken')).toBe('private-page')
    expect(page).toMatchObject({ currentFolder: 'Movies/Sub', pendingFolders: 0, foldersVisited: 1, cursor: null })
    expect(page.files.map((file) => file.key)).toEqual(['Movies/Sub/B.mkv'])
  })

  it('rejects incomplete Google Drive searches before a scan can remove unseen files', async () => {
    const { fetchMock } = fakeFetch(token, () => Response.json({ files: [], incompleteSearch: true }))
    await expect(
      createGoogleDriveStorageGateway(fetchMock).listFiles(config, { path: '', cursor: null }),
    ).rejects.toThrow('incomplete')
  })

  it('reads a file by path with an authorized request instead of a link', async () => {
    const { fetchMock } = fakeFetch(token, files)
    const gateway = createGoogleDriveStorageGateway(fetchMock)
    expect(gateway.createDownloadLink).toBeUndefined()
    expect(await gateway.createDownloadRequest?.(config, { objectKey: '/Movies/A.mkv' })).toEqual({
      url: 'https://drive.example.test/drive/v3/files/file-a?alt=media&supportsAllDrives=true',
      headers: { Authorization: 'Bearer access-token' },
    })
    await expect(gateway.createDownloadRequest?.(config, { objectKey: "O'Brien.mkv" })).rejects.toThrow(
      "Google Drive file not found: O'Brien.mkv",
    )
  })

  it('locates an upload at its object key', async () => {
    const { fetchMock } = fakeFetch(token, files)
    const gateway = createGoogleDriveStorageGateway(fetchMock)
    expect(await gateway.locateUpload(config, 'Movies/A.mkv')).toBe('Movies/A.mkv')
    expect(await gateway.locateUpload(config, 'dl-1/A.mkv')).toBeNull()
    expect(await gateway.locateUpload(config, "O'Brien.mkv")).toBeNull()
  })
})
