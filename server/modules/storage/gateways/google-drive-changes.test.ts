import { describe, expect, it } from 'vitest'
import type { StorageConfig } from '../ports'
import { createGoogleDriveStorageGateway } from './google-drive'

const config: StorageConfig = {
  kind: 'google_drive',
  endpoint: 'https://drive.example.test',
  bucket: 'base',
  region: 'auto',
  prefix: null,
  credentials: { clientId: 'client', clientSecret: 'secret', refreshToken: 'refresh' },
  options: { forcePathStyle: true },
}

const folder = { id: 'movies', name: 'Movies', mimeType: 'application/vnd.google-apps.folder' }
const movie = { id: 'film', name: 'Film.mp4', mimeType: 'video/mp4', size: '12', version: '9007199254740993' }

function drive(response: (url: URL) => unknown) {
  const requests: URL[] = []
  const gateway = createGoogleDriveStorageGateway(async (input, init) => {
    const url = new URL(String(input))
    if (url.pathname === '/token') return Response.json({ access_token: 'access-token' })
    requests.push(url)
    expect(url.origin).toBe(config.endpoint)
    expect(new Headers(init?.headers).get('Authorization')).toBe('Bearer access-token')
    const result = response(url)
    return result instanceof Response ? result : Response.json(result)
  })
  return { gateway, requests }
}

describe('Google Drive scan', () => {
  it('rejects a partial directory listing even with valid JSON', async () => {
    const { gateway } = drive(() => Response.json({ files: [] }, { status: 206 }))
    await expect(gateway.listFiles(config, { path: '', cursor: null })).rejects.toThrow(
      'Storage listing request failed',
    )
  })

  it.each([
    ['mimeType', undefined],
    ['id', undefined],
    ['name', undefined],
    ['name', ' '],
    ['id', 42],
  ] as const)('rejects %s = %s even on a later page [spec: library/scan-removes-after-a-full-listing]', async (field, value) => {
    const { gateway } = drive((url) =>
      url.searchParams.has('pageToken')
        ? { files: [{ ...folder, [field]: value }] }
        : { files: [movie], nextPageToken: '2' },
    )
    await expect(gateway.listFiles(config, { path: '', cursor: null })).rejects.toThrow('incomplete')
  })

  it('refuses to pick the first of two folders with the same path', async () => {
    const { gateway } = drive(() => ({ files: [folder, { ...folder, id: 'another' }] }))
    await expect(gateway.listFiles(config, { path: 'Movies', cursor: null })).rejects.toThrow('ambiguous')
  })

  it('checks the path lookup for scans while downloads can still resolve a file by id alone', async () => {
    const { gateway } = drive(() => ({ files: [{ id: 'by-id' }] }))
    await expect(gateway.listFiles(config, { path: 'Movies', cursor: null })).rejects.toThrow('incomplete')
    expect(await gateway.createDownloadRequest?.(config, { objectKey: 'Movies/Film.mp4' })).toMatchObject({
      url: 'https://drive.example.test/drive/v3/files/by-id?alt=media&supportsAllDrives=true',
    })
  })

  it('records visited and discovered folders once per batch in file key coordinates', async () => {
    const sub = { ...folder, id: 'sub', name: 'Sub' }
    const { gateway } = drive((url) => {
      const q = url.searchParams.get('q')
      if (q?.startsWith('name = ')) return { files: [folder] }
      if (q?.startsWith("'movies'"))
        return { files: [sub], nextPageToken: url.searchParams.has('pageToken') ? undefined : 'continue' }
      if (q?.startsWith("'sub'")) return { files: [movie] }
      throw new Error('Unexpected query')
    })
    const batch = await gateway.listFiles(config, { path: '/Movies/', cursor: null })
    expect(batch.folders).toEqual([
      { id: 'movies', path: 'Movies' },
      { id: 'sub', path: 'Movies/Sub' },
    ])
    expect(batch.files).toMatchObject([{ objectId: movie.id, key: 'Movies/Sub/Film.mp4' }])
  })

  it('resolves the My Drive root alias and reports children even before they are visited', async () => {
    const { gateway } = drive((url) => {
      if (url.pathname === '/drive/v3/files/root') return { ...folder, id: 'my-drive-id', trashed: false }
      if (url.searchParams.get('q')?.startsWith("'my-drive-id'")) {
        return {
          files: [folder, ...Array.from({ length: 100 }, (_, i) => ({ ...movie, id: String(i), name: String(i) }))],
        }
      }
      return { files: [movie] }
    })
    const source = { ...config, bucket: '' }
    const first = await gateway.listFiles(source, { path: '', cursor: null })
    expect(first.folders).toEqual([
      { id: 'my-drive-id', path: '' },
      { id: 'movies', path: 'Movies' },
    ])
    expect(first.pendingFolders).toBe(1)
    const rest = await gateway.listFiles(source, { path: '', cursor: first.cursor })
    expect(rest.folders).toEqual([{ id: 'movies', path: 'Movies' }])
    expect(rest.files[0].key).toBe('Movies/Film.mp4')
  })
})

const removed = { changeType: 'file', fileId: 'lost', removed: true }
const active = {
  changeType: 'file',
  removed: false,
  fileId: movie.id,
  file: { ...movie, trashed: false, parents: ['destination'] },
}

function feed(page: (token: string) => unknown) {
  const state = {
    rootId: folder.id,
    driveId: undefined as string | undefined,
    permissionId: 'account',
    trashed: false,
    startPageToken: 'start+/=',
  }
  const { gateway, requests } = drive((url) => {
    switch (url.pathname) {
      case '/drive/v3/files':
        expect(url.searchParams.get('q')).toContain("name = 'Movies' and 'base' in parents")
        return { files: [{ ...folder, id: state.rootId }] }
      case `/drive/v3/files/${state.rootId}`:
        expect(url.searchParams.get('supportsAllDrives')).toBe('true')
        return { id: state.rootId, driveId: state.driveId, mimeType: folder.mimeType, trashed: state.trashed }
      case '/drive/v3/about':
        expect(url.searchParams.get('fields')).toContain('permissionId')
        return { user: { permissionId: state.permissionId, emailAddress: 'private@example.test' } }
      case '/drive/v3/changes/startPageToken':
        return { startPageToken: state.startPageToken }
      case '/drive/v3/changes':
        return page(url.searchParams.get('pageToken') ?? '')
      default:
        throw new Error('Unexpected path')
    }
  })
  return {
    state,
    requests,
    start: () => gateway.startChanges!(config, '/Movies/'),
    read: (checkpoint: string) => gateway.readChanges!(config, 'Movies', checkpoint),
  }
}

describe('Google Drive Changes API', () => {
  it('uses the shared drive log through the last page and resumes with only the new token and identity', async () => {
    const { state, requests, start, read } = feed((token) => {
      if (token === 'start+/=') return { changes: [removed], nextPageToken: 'more&1' }
      if (token === 'more&1')
        return {
          changes: [
            { ...active, file: { ...active.file, videoMediaMetadata: { width: 800, durationMillis: '2500' } } },
            { ...active, fileId: 'sub', file: { ...folder, id: 'sub', trashed: false, parents: ['movies'] } },
            { ...active, fileId: 'trash', file: { ...movie, id: 'trash', trashed: true } },
          ],
          newStartPageToken: 'final',
        }
      expect(token).toBe('final')
      return { changes: [], newStartPageToken: 'final' }
    })
    state.driveId = 'shared'
    const first = await start()
    expect(requests.at(-1)?.pathname).toBe('/drive/v3/changes/startPageToken')
    const batch = await read(first)
    expect(batch?.changes).toEqual([
      { id: 'lost', removed: true },
      {
        id: movie.id,
        removed: false,
        parentId: 'destination',
        name: movie.name,
        folder: false,
        file: {
          key: movie.name,
          objectId: movie.id,
          name: movie.name,
          sizeBytes: 12,
          revision: JSON.stringify(['google_drive', movie.id, movie.version]),
          media: expect.objectContaining({ width: 800, durationSeconds: 3 }),
        },
      },
      { id: 'sub', removed: false, parentId: 'movies', name: folder.name, folder: true },
      { id: 'trash', removed: true },
    ])
    expect(batch?.checkpoint).not.toMatch(/Film|Movies|private|secret|access-token|refresh|destination|lost|more&1/u)
    expect(await read(batch!.checkpoint)).toEqual({ changes: [], checkpoint: batch!.checkpoint })
    const log = requests.filter((url) => url.pathname.includes('/changes'))
    expect(log.map((url) => url.searchParams.get('pageToken'))).toEqual([null, 'start+/=', 'more&1', 'final'])
    for (const url of log) {
      expect(Object.fromEntries(url.searchParams)).toMatchObject({ supportsAllDrives: 'true', driveId: 'shared' })
      if (url.pathname.endsWith('/changes')) {
        expect(Object.fromEntries(url.searchParams)).toMatchObject({
          includeRemoved: 'true',
          includeCorpusRemovals: 'true',
          includeItemsFromAllDrives: 'true',
        })
        expect(url.searchParams.get('fields')).toContain('trashed,parents')
      }
    }
  })

  it('uses the user log without restricting moves to My Drive', async () => {
    const { requests, start, read } = feed(() => ({ changes: [active], newStartPageToken: 'done' }))
    expect((await read(await start()))?.changes[0]).toMatchObject({ parentId: 'destination', removed: false })
    for (const url of requests.filter((url) => url.pathname.includes('/changes'))) {
      expect(url.searchParams.has('driveId')).toBe(false)
      expect(url.searchParams.get('restrictToMyDrive')).not.toBe('true')
    }
  })

  it.each([
    { permissionId: 'other' },
    { permissionId: '' },
    { driveId: 'shared' },
    { rootId: 'replacement' },
    { trashed: true },
  ])('does not send the saved token after a scope change %j', async (update) => {
    const { state, start, read, requests } = feed(() => ({ changes: [], newStartPageToken: 'done' }))
    const old = await start()
    Object.assign(state, update)
    expect(await read(old)).toBeNull()
    expect(requests.some((url) => url.pathname.endsWith('/changes'))).toBe(false)
  })

  it('rejects an invalid start token and never sends a malformed checkpoint', async () => {
    const { state, start, read, requests } = feed(() => ({ changes: [], newStartPageToken: 'done' }))
    state.startPageToken = ' '
    await expect(start()).rejects.toThrow('invalid start page token')
    for (const bad of ['broken', '{}', 'null']) expect(await read(bad)).toBeNull()
    expect(requests.some((url) => url.pathname.endsWith('/changes'))).toBe(false)
  })

  it.each([
    ['expired cursor', () => new Response(null, { status: 410 })],
    ['permission loss', () => new Response(null, { status: 403 })],
    ['partial response', () => Response.json({ changes: [], newStartPageToken: 'end' }, { status: 206 })],
    [
      'lost connection',
      () => {
        throw new TypeError('Failed to fetch a private URL')
      },
    ],
    ['invalid JSON', () => new Response('{')],
    ['no terminal token', () => ({ changes: [] })],
    ['two tokens', () => ({ changes: [], nextPageToken: '3', newStartPageToken: 'end' })],
    ['cyclic continuation', () => ({ changes: [], nextPageToken: 'start+/=' })],
    ['non-advancing log', () => ({ changes: [], newStartPageToken: 'start+/=' })],
    ['missing list', () => ({ newStartPageToken: 'end' })],
    ['too many changes', () => ({ changes: Array(1000).fill(removed), newStartPageToken: 'end' })],
  ] as const)('discards earlier pages on %s', async (_, last) => {
    const { start, read } = feed((token) =>
      token === 'start+/=' ? { changes: [removed], nextPageToken: 'second' } : last(),
    )
    expect(await read(await start())).toBeNull()
  })

  it.each([
    { ...removed, fileId: 'movies' },
    { ...removed, changeType: 'drive' },
    { ...active, fileId: 'other' },
    { ...active, file: undefined },
    { ...active, file: { ...active.file, mimeType: undefined } },
    { ...active, file: { ...active.file, parents: [] } },
    { ...active, file: { ...active.file, parents: ['a', 'b'] } },
  ])('requires a full scan for an unverifiable change %j', async (entry) => {
    const { start, read } = feed(() => ({ changes: [removed, entry], newStartPageToken: 'end' }))
    expect(await read(await start())).toBeNull()
  })

  it('bounds empty pages even with distinct continuations', async () => {
    let pages = 0
    const { start, read } = feed(() => ({ changes: [], nextPageToken: String(++pages) }))
    expect(await read(await start())).toBeNull()
    expect(pages).toBe(10)
  })
  it('case 6 lists and follows changes from the folder marker path', async () => {
    const FOLDER = 'application/vnd.google-apps.folder'
    const queries: string[] = []
    const fetchImpl: typeof fetch = async (input, init) => {
      const request = input instanceof Request ? input : new Request(input, init)
      const url = new URL(request.url)
      if (url.pathname === '/token') return Response.json({ access_token: 'access-token' })
      if (url.pathname === '/drive/v3/about') return Response.json({ user: { permissionId: 'account' } })
      if (url.pathname === '/drive/v3/files/A') return Response.json({ id: 'A', mimeType: FOLDER, trashed: false })
      if (url.pathname === '/drive/v3/files/root')
        return Response.json({ id: 'my-drive-id', mimeType: FOLDER, trashed: false })
      if (url.pathname === '/drive/v3/changes/startPageToken') return Response.json({ startPageToken: 'start' })
      if (url.pathname === '/drive/v3/changes') return Response.json({ changes: [], newStartPageToken: 'start' })
      if (url.pathname === '/drive/v3/files' && request.method === 'GET') {
        const q = url.searchParams.get('q') ?? ''
        queries.push(q)
        if (q === "'A' in parents and trashed = false")
          return Response.json({ files: [{ id: 'movies-a', name: 'Movies', mimeType: FOLDER }] })
        if (q === "'movies-a' in parents and trashed = false")
          return Response.json({
            files: [{ id: 'film', name: 'Film.mkv', mimeType: 'video/x-matroska', size: '12' }],
          })
        if (q === "'my-drive-id' in parents and trashed = false")
          return Response.json({ files: [{ id: 'movies-root', name: 'Movies', mimeType: FOLDER }] })
        return Response.json({ files: [] })
      }
      return new Response('unexpected', { status: 500 })
    }
    const gateway = createGoogleDriveStorageGateway(fetchImpl)
    const source = { ...config, bucket: 'bucket-ignored' }
    const marked = await gateway.listFiles(source, { path: 'folder-id:A', cursor: null })
    expect(marked.folders).toEqual([
      { id: 'A', path: 'folder-id:A' },
      { id: 'movies-a', path: 'folder-id:A/Movies' },
    ])
    expect(marked.files).toMatchObject([{ key: 'folder-id:A/Movies/Film.mkv' }])

    const rootList = await gateway.listFiles(source, { path: 'folder-id:root', cursor: null })
    expect(rootList.folders).toContainEqual({ id: 'my-drive-id', path: 'folder-id:root' })
    expect(rootList.folders).toContainEqual({ id: 'movies-root', path: 'folder-id:root/Movies' })

    const checkpoint = await gateway.startChanges!(source, 'folder-id:A')
    expect(JSON.parse(checkpoint)).toMatchObject({ rootId: 'A' })
    const changes = await gateway.readChanges!(source, 'folder-id:A', checkpoint)
    expect(changes).toMatchObject({ changes: [] })
    expect(changes?.checkpoint).toContain('"rootId":"A"')
    expect(queries.every((query) => !query.includes('bucket-ignored'))).toBe(true)
  })
})
