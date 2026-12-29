import type { Env } from '@server/env'
import { ResourceConflictError, ResourceNotFoundError } from '@server/kernel/errors'
import { createMemorySiteSettings } from '@server/modules/platform'
import { encryptConnectorPayload } from '@server/modules/platform/domain/connector-credentials'
import { describe, expect, it, vi } from 'vitest'
import type { DownloadRecord } from '../domain/download'
import type { StreamLayout } from '../domain/download-stream'
import {
  type DownloadUploadRecord,
  NoDownloaderSetUpError,
  StorageFullError,
  type StreamPieceWaitResult,
} from '../ports'
import type { Deps } from './deps'
import { listStreamableFiles, openDownloadStream, startStreamingDownload, storeStreamPiece } from './download-streams'
import { UploadTokenScopeMismatchError } from './download-upload-token'

const layout: StreamLayout = {
  pieceLength: 16,
  pieceCount: 5,
  totalLength: 70,
  files: [
    { fileIdx: 0, path: 'poster.jpg', offset: 0, length: 10 },
    { fileIdx: 1, path: 'Sintel.mp4', offset: 10, length: 60 },
  ],
}
const claims = {
  downloadId: 'download-1',
  storageId: 'storage-1',
  downloaderId: 'downloader-1',
  userId: 'user-1',
  exp: 0,
}
const secret = '0123456789abcdef0123456789abcdef'
const user1 = { userId: 'user-1', isAdmin: false }

function fixture(
  overrides: { download?: Partial<DownloadRecord>; wait?: StreamPieceWaitResult; forUserId?: string } = {},
) {
  let download: DownloadRecord = { ...record(), forUserId: overrides.forUserId ?? null, ...overrides.download }
  const uploads: DownloadUploadRecord[] = []
  const hub = {
    getStreamLayout: vi.fn(async () => layout as StreamLayout | null),
    waitForPiece: vi.fn(async () => overrides.wait ?? 'timeout'),
    pieceStored: vi.fn(async () => undefined),
    releaseStream: vi.fn(async () => undefined),
    getStatus: vi.fn(async () => ({ online: false })),
  }
  const streamBuffer = {
    putPiece: vi.fn(async () => undefined),
    readPiece: vi.fn(async () => null),
    hasPiece: vi.fn(async () => false),
    deleteDownload: vi.fn(async () => undefined),
  }
  const deps = {
    downloadsRepo: {
      get: async (userId: string, id: string) => (userId === download.userId && id === download.id ? download : null),
      findById: async (id: string) => (id === download.id ? download : null),
      getAssigned: async (downloaderId: string, id: string) =>
        downloaderId === download.downloaderId && id === download.id ? download : null,
    },
    downloadUploadsRepo: { listByDownload: async () => uploads },
    downloadersRepo: { listEnabled: async () => [{ id: 'downloader-1', kind: 'agent' }] },
    storagesRepo: { getDefault: async () => ({ id: 'storage-1' }) },
    siteSettings: createMemorySiteSettings(),
    downloaderHub: hub,
    streamBuffer,
  } as unknown as Deps
  return {
    deps,
    hub,
    streamBuffer,
    uploads,
    setDownload: (patch: Partial<DownloadRecord>) => {
      download = { ...download, ...patch }
    },
  }
}

const open = (deps: Deps, input: { fileIdx?: number; range?: string; userId?: string; isAdmin?: boolean } = {}) =>
  openDownloadStream(
    deps,
    secret,
    {
      viewer: { userId: input.userId ?? 'user-1', isAdmin: input.isAdmin ?? false },
      downloadId: 'download-1',
      fileIdx: input.fileIdx ?? 1,
      range: input.range,
    },
    { pieceWaitMs: 10, layoutWaitMs: 0, layoutPollMs: 0 },
  )

describe('opening a stream', () => {
  it('rings the agent from the start of the missing piece and gives up after the wait limit', async () => {
    vi.useFakeTimers({ now: 1_000_000, toFake: ['Date'] })
    try {
      const f = fixture()
      f.hub.waitForPiece.mockImplementation(async () => {
        vi.advanceTimersByTime(1)
        return 'timeout'
      })
      await expect(open(f.deps, { range: 'bytes=20-45' })).rejects.toMatchObject({ reason: 'piece-timeout' })
      expect(f.hub.waitForPiece).toHaveBeenCalledWith('downloader-1', {
        downloadId: 'download-1',
        readerId: expect.any(String),
        fileIdx: 1,
        offset: 6,
        piece: 1,
        timeoutMs: 10,
      })
    } finally {
      vi.useRealTimers()
    }
  })

  it('carries the budget minus the elapsed time when it rings the agent again', async () => {
    vi.useFakeTimers({ now: 1_000_000, toFake: ['Date'] })
    try {
      const f = fixture()
      const elapsedMs = 4
      let rings = 0
      f.hub.waitForPiece.mockImplementation(async () => {
        vi.advanceTimersByTime(elapsedMs)
        rings += 1
        return rings === 1 ? 'timeout' : 'offline'
      })
      await expect(open(f.deps, { range: 'bytes=20-45' })).rejects.toMatchObject({ reason: 'agent-offline' })
      expect(f.hub.waitForPiece).toHaveBeenNthCalledWith(1, 'downloader-1', expect.objectContaining({ timeoutMs: 10 }))
      expect(f.hub.waitForPiece).toHaveBeenNthCalledWith(
        2,
        'downloader-1',
        expect.objectContaining({ timeoutMs: 10 - elapsedMs }),
      )
    } finally {
      vi.useRealTimers()
    }
  })

  it('reports an offline agent and an ended stream', async () => {
    await expect(open(fixture({ wait: 'offline' }).deps)).rejects.toMatchObject({ reason: 'agent-offline' })
    await expect(open(fixture({ wait: 'released' }).deps)).rejects.toMatchObject({ reason: 'not-streamable' })
  })

  it('refuses what cannot stream', async () => {
    await expect(open(fixture().deps, { userId: 'user-2' })).rejects.toBeInstanceOf(ResourceNotFoundError)
    await expect(open(fixture({ download: { status: 'failed' } }).deps)).rejects.toMatchObject({
      reason: 'not-streamable',
    })
    const http = fixture({ download: { spec: { sourceType: 'http', uri: 'https://example.test/a.mp4' } } })
    await expect(open(http.deps)).rejects.toMatchObject({ reason: 'not-streamable' })
    await expect(open(fixture().deps, { fileIdx: 7 })).rejects.toMatchObject({ reason: 'file-not-found' })
    await expect(open(fixture().deps, { range: 'bytes=60-' })).rejects.toMatchObject({
      reason: 'range-not-satisfiable',
      size: 60,
    })
  })

  it("plays someone else's download only for an administrator or the member whose request it fulfils [spec: downloads/streaming/requester-may-play]", async () => {
    await expect(open(fixture({ forUserId: 'user-3' }).deps, { userId: 'user-2' })).rejects.toBeInstanceOf(
      ResourceNotFoundError,
    )
    await expect(
      open(fixture({ forUserId: 'user-2', wait: 'offline' }).deps, { userId: 'user-2' }),
    ).rejects.toMatchObject({ reason: 'agent-offline' })
    await expect(open(fixture({ wait: 'offline' }).deps, { userId: 'admin', isAdmin: true })).rejects.toMatchObject({
      reason: 'agent-offline',
    })
    const requested = fixture({ forUserId: 'user-2' })
    expect(await listStreamableFiles(requested.deps, { userId: 'user-2', isAdmin: false }, 'download-1')).toEqual([
      { fileIdx: 1, path: 'Sintel.mp4', sizeBytes: 60 },
    ])
  })

  it('waits for the torrent metadata no longer than its limit', async () => {
    const f = fixture()
    f.hub.getStreamLayout.mockResolvedValue(null)
    await expect(open(f.deps)).rejects.toMatchObject({ reason: 'piece-timeout' })
  })

  it('says when an archived file sits on a storage that cannot hand out a link', async () => {
    const f = fixture({ download: { status: 'completed' } })
    await expect(open(f.deps)).rejects.toMatchObject({ reason: 'file-not-found' })
    f.uploads.push(upload())
    const storage = {
      id: 'storage-1',
      kind: 's3',
      endpoint: 'https://s3.example.test',
      bucket: 'media',
      region: 'auto',
      prefix: 'library',
      credentialsEncrypted: await encryptConnectorPayload(secret, { accessKeyId: 'AKIA', secretAccessKey: 'SECRET' }),
      options: {},
    }
    const locateUpload = async (_config: unknown, objectKey: string) => objectKey
    const deps = {
      ...f.deps,
      storagesRepo: { getEnabled: async () => storage },
      storageGateways: { s3: { locateUpload } },
    } as unknown as Deps
    await expect(
      openDownloadStream(deps, secret, { viewer: user1, downloadId: 'download-1', fileIdx: 1 }),
    ).rejects.toMatchObject({ reason: 'link-unsupported' })
    const createDownloadLink = vi.fn(async () => 'https://s3.example.test/media/signed')
    const linked = { ...deps, storageGateways: { s3: { locateUpload, createDownloadLink } } } as unknown as Deps
    expect(await openDownloadStream(linked, secret, { viewer: user1, downloadId: 'download-1', fileIdx: 1 })).toEqual({
      kind: 'redirect',
      location: 'https://s3.example.test/media/signed',
    })
    expect(createDownloadLink).toHaveBeenCalledWith(expect.objectContaining({ bucket: 'media' }), {
      objectKey: 'library/download-1/Sintel (2010).mp4',
      expiresInSeconds: 3600,
    })
  })

  it('links an archived file where its storage keeps it, and says when it is gone', async () => {
    const f = fixture({ download: { status: 'completed' } })
    f.uploads.push(upload())
    const storage = {
      id: 'storage-1',
      kind: 'zpan',
      endpoint: 'https://zpan.example.test',
      bucket: 'default',
      region: 'auto',
      prefix: 'library',
      credentialsEncrypted: await encryptConnectorPayload(secret, {
        clientId: 'client-1',
        clientSecret: 'client-secret-1',
        refreshToken: 'refresh-1',
      }),
      options: {},
    }
    const createDownloadLink = vi.fn(async () => 'https://cdn.zpan.test/signed')
    const located = {
      ...f.deps,
      storagesRepo: { getEnabled: async () => storage },
      storageGateways: { zpan: { locateUpload: async () => 'library/Sintel (2010).mp4', createDownloadLink } },
    } as unknown as Deps
    expect(await openDownloadStream(located, secret, { viewer: user1, downloadId: 'download-1', fileIdx: 1 })).toEqual({
      kind: 'redirect',
      location: 'https://cdn.zpan.test/signed',
    })
    expect(createDownloadLink).toHaveBeenCalledWith(expect.anything(), {
      objectKey: 'library/Sintel (2010).mp4',
      expiresInSeconds: 3600,
    })
    const gone = {
      ...located,
      storageGateways: { zpan: { locateUpload: async () => null, createDownloadLink } },
    } as unknown as Deps
    await expect(
      openDownloadStream(gone, secret, { viewer: user1, downloadId: 'download-1', fileIdx: 1 }),
    ).rejects.toMatchObject({ reason: 'file-not-found' })
  })

  it('reads an archived file through the Worker on a storage without links, passing the range on', async () => {
    const f = fixture({ download: { status: 'completed' } })
    f.uploads.push(upload())
    const storage = {
      id: 'storage-1',
      kind: 'google_drive',
      endpoint: 'https://drive.example.test',
      bucket: 'folder-1',
      region: 'auto',
      prefix: null,
      credentialsEncrypted: await encryptConnectorPayload(secret, {
        clientId: 'id',
        clientSecret: 's',
        refreshToken: 'r',
      }),
      options: {},
    }
    const request = { url: 'https://drive.example.test/file?alt=media', headers: { Authorization: 'Bearer t' } }
    const proxied = new Response('abcd', { status: 206 })
    const proxyFetch = vi.fn(async () => proxied)
    const deps = {
      ...f.deps,
      storagesRepo: { getEnabled: async () => storage },
      storageGateways: {
        google_drive: { locateUpload: async () => 'Sintel (2010).mp4', createDownloadRequest: async () => request },
      },
      storedFileProxy: { fetch: proxyFetch },
    } as unknown as Deps
    expect(
      await openDownloadStream(deps, secret, {
        viewer: user1,
        downloadId: 'download-1',
        fileIdx: 1,
        range: 'bytes=0-3',
        method: 'GET',
      }),
    ).toEqual({ kind: 'proxied', response: proxied })
    expect(proxyFetch).toHaveBeenCalledWith(request, { method: 'GET', range: 'bytes=0-3' })
  })

  it('lists the video files of a running torrent and of an archived download', async () => {
    const f = fixture()
    expect(await listStreamableFiles(f.deps, user1, 'download-1')).toEqual([
      { fileIdx: 1, path: 'Sintel.mp4', sizeBytes: 60 },
    ])
    f.setDownload({ status: 'completed' })
    f.uploads.push(upload(), { ...upload(), id: 'upload-2', fileIdx: null })
    expect(await listStreamableFiles(f.deps, user1, 'download-1')).toEqual([
      { fileIdx: 1, path: 'Sintel (2010).mp4', sizeBytes: 60 },
    ])
    f.setDownload({ status: 'canceled' })
    expect(await listStreamableFiles(f.deps, user1, 'download-1')).toEqual([])
  })
})

describe('without the stream buffer', () => {
  const withoutBuffer = () => {
    const f = fixture()
    return { ...f, deps: { ...f.deps, streamBuffer: undefined } as Deps }
  }

  it('plays a download only once it is stored [spec: downloads/streaming/off-without-buffer]', async () => {
    const f = withoutBuffer()
    await expect(open(f.deps)).rejects.toMatchObject({ reason: 'not-streamable' })
    expect(f.hub.waitForPiece).not.toHaveBeenCalled()
    expect(await listStreamableFiles(f.deps, user1, 'download-1')).toEqual([])

    f.setDownload({ status: 'completed' })
    f.uploads.push(upload())
    expect(await listStreamableFiles(f.deps, user1, 'download-1')).toEqual([
      { fileIdx: 1, path: 'Sintel (2010).mp4', sizeBytes: 60 },
    ])
  })

  it('takes no pieces from the node [spec: downloads/streaming/off-without-buffer]', async () => {
    const f = withoutBuffer()
    await expect(
      storeStreamPiece(f.deps, claims, {
        downloadId: 'download-1',
        piece: 4,
        length: 6,
        body: new ReadableStream<Uint8Array>(),
      }),
    ).rejects.toBeInstanceOf(ResourceConflictError)
    expect(f.hub.pieceStored).not.toHaveBeenCalled()
  })
})

describe('storing a piece', () => {
  const body = () => new ReadableStream<Uint8Array>()

  it('stores a whole piece and wakes the waiting responses', async () => {
    const f = fixture()
    await storeStreamPiece(f.deps, claims, { downloadId: 'download-1', piece: 4, length: 6, body: body() })
    expect(f.streamBuffer.putPiece).toHaveBeenCalledWith('download-1', 4, expect.anything(), 6)
    expect(f.hub.pieceStored).toHaveBeenCalledWith('downloader-1', 'download-1', 4)
  })

  it('refuses a piece outside the task, the torrent or its size', async () => {
    const f = fixture()
    await expect(
      storeStreamPiece(
        f.deps,
        { ...claims, downloadId: 'other' },
        { downloadId: 'download-1', piece: 0, length: 16, body: body() },
      ),
    ).rejects.toBeInstanceOf(UploadTokenScopeMismatchError)
    await expect(
      storeStreamPiece(f.deps, claims, { downloadId: 'download-1', piece: 5, length: 16, body: body() }),
    ).rejects.toMatchObject({ reason: 'invalid-piece' })
    await expect(
      storeStreamPiece(f.deps, claims, { downloadId: 'download-1', piece: 0, length: 15, body: body() }),
    ).rejects.toMatchObject({ reason: 'invalid-piece' })
    f.hub.getStreamLayout.mockResolvedValue(null)
    await expect(
      storeStreamPiece(f.deps, claims, { downloadId: 'download-1', piece: 0, length: 16, body: body() }),
    ).rejects.toMatchObject({ reason: 'not-ready' })
    expect(f.streamBuffer.putPiece).not.toHaveBeenCalled()
  })

  it('refuses pieces of a finished download and deletes one that lands as it finishes', async () => {
    const done = fixture({ download: { status: 'completed' } })
    await expect(
      storeStreamPiece(done.deps, claims, { downloadId: 'download-1', piece: 0, length: 16, body: body() }),
    ).rejects.toBeInstanceOf(ResourceConflictError)

    const racing = fixture()
    racing.streamBuffer.putPiece.mockImplementation(async () => {
      racing.setDownload({ status: 'completed' })
      return undefined
    })
    await expect(
      storeStreamPiece(racing.deps, claims, { downloadId: 'download-1', piece: 0, length: 16, body: body() }),
    ).rejects.toBeInstanceOf(ResourceConflictError)
    expect(racing.streamBuffer.deleteDownload).toHaveBeenCalledWith('download-1')
    expect(racing.hub.pieceStored).not.toHaveBeenCalled()
  })
})

describe('starting a stream', () => {
  const env = {
    PUBLIC_APP_ORIGIN: 'https://app.test',
    authSecret: 'unit-test-better-auth-secret-0123456789abcdef',
    downloadResourceRefSecret: secret,
    settings: { downloaderOrder: [], pauseLimitMinutes: 30 } as unknown as Env['settings'],
  } as Env
  const actor = { userId: 'user-1', isAdmin: false }

  it('needs a connected Airtrove downloader and a BitTorrent v1 torrent', async () => {
    const f = fixture()
    const deps = { ...f.deps, downloadsRepo: { findByIdempotency: async () => null } } as unknown as Deps
    await expect(startStreamingDownload(deps, env, actor, 'key', { infoHash: 'abc', fileIdx: 0 })).rejects.toThrow(
      'info hash is invalid',
    )
    await expect(
      startStreamingDownload(deps, env, actor, 'key', { magnet: 'https://example.test', fileIdx: 0 }),
    ).rejects.toThrow('magnet link is invalid')
    await expect(
      startStreamingDownload(deps, env, actor, 'key', { magnet: 'magnet:?dn=x', fileIdx: 0 }),
    ).rejects.toThrow('no BitTorrent v1 info hash')
    await expect(
      startStreamingDownload(deps, env, actor, 'key', { infoHash: 'a'.repeat(40), fileIdx: 0 }),
    ).rejects.toBeInstanceOf(NoDownloaderSetUpError)
    const offline = { id: 'own-1', kind: 'agent', enabled: true, node: { id: 'node-1' } }
    Object.assign(deps.downloadersRepo, { listEnabled: async () => [offline] as never })
    await expect(
      startStreamingDownload(deps, env, actor, 'key', { infoHash: 'a'.repeat(40), fileIdx: 0 }),
    ).rejects.toMatchObject({ reason: 'agent-offline' })
  })
})

function record(): DownloadRecord {
  return {
    id: 'download-1',
    userId: 'user-1',
    idempotencyKey: 'key-1',
    requestHash: 'hash-1',
    resourceRef: 'torrent-ref:v1:opaque',
    resourceKey: 'tmdb:movie:45745',
    downloaderId: 'downloader-1',
    storageId: 'storage-1',
    infoHash: null,
    spec: { sourceType: 'magnet', uri: 'magnet:?xt=urn:btih:test' },
    status: 'running',
    stage: 'downloading',
    downloadedBytes: 0,
    storageUploadedBytes: 0,
    checkedBytes: null,
    totalBytes: 70,
    downloadBps: 0,
    storageUploadBps: 0,
    connections: null,
    seeders: null,
    failureCode: null,
    resultObjectId: null,
    resultName: null,
    resultTargetFolder: null,
    leftOutFiles: [],
    error: null,
    suspensionCreatedAt: null,
    cancellationCreatedAt: null,
    downloaderNodeId: null,
    queueReason: null,
    isAutoRouted: false,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
    completedAt: null,
    requestId: null,
    forUserId: null,
    indexerId: null,
  }
}

function upload(): DownloadUploadRecord {
  return {
    id: 'upload-1',
    downloadId: 'download-1',
    storageId: 'storage-1',
    idempotencyKey: null,
    requestHash: null,
    objectKey: 'library/download-1/Sintel (2010).mp4',
    fileName: 'Sintel (2010).mp4',
    contentType: 'video/mp4',
    fileIdx: 1,
    fileCount: 1,
    totalBytes: 60,
    partSizeBytes: 60,
    partCount: 1,
    providerUploadId: 'up-1',
    status: 'completed',
    completedParts: [],
    resultEtag: null,
    expiresAt: 0,
    createdAt: 0,
    updatedAt: 0,
    completedAt: 0,
    canceledAt: null,
    deletedAt: null,
  }
}

class TestFixedLengthStream extends TransformStream<Uint8Array, Uint8Array> {
  constructor(_length: number) {
    super()
  }
}

describe('streaming bytes', () => {
  const torrent = Uint8Array.from({ length: 70 }, (_, i) => i)
  const slice = (piece: number, offset: number, length: number) =>
    new Response(torrent.slice(piece * 16 + offset, piece * 16 + offset + length)).body

  it('pipes the file range from its pieces, waiting for a piece that arrives late', async () => {
    vi.stubGlobal('FixedLengthStream', TestFixedLengthStream)
    const f = fixture({ wait: 'stored' })
    f.hub.getStreamLayout.mockResolvedValueOnce(null)
    let pieceTwoArrived = false
    f.streamBuffer.hasPiece.mockResolvedValue(true)
    f.streamBuffer.readPiece.mockImplementation((async (
      _id: string,
      piece: number,
      s: { offset: number; length: number },
    ) => {
      if (piece === 2 && !pieceTwoArrived) {
        pieceTwoArrived = true
        return null
      }
      return slice(piece, s.offset, s.length)
    }) as never)
    f.streamBuffer.hasPiece.mockImplementation((async (_id: string, piece: number) => piece !== 2) as never)

    const stream = await openDownloadStream(
      f.deps,
      secret,
      { viewer: user1, downloadId: 'download-1', fileIdx: 1, range: 'bytes=20-45' },
      { pieceWaitMs: 10, layoutWaitMs: 1_000, layoutPollMs: 1 },
    )
    expect(stream).toMatchObject({ kind: 'bytes', size: 60, range: { start: 20, end: 45 }, partial: true })
    if (stream.kind !== 'bytes') throw new Error('expected bytes')
    expect(stream.contentType).toBe('video/mp4')
    const bytes = new Uint8Array(await new Response(stream.body).arrayBuffer())
    await stream.done
    expect(bytes).toEqual(torrent.slice(30, 56))
    expect(f.hub.waitForPiece).toHaveBeenCalledWith('downloader-1', expect.objectContaining({ piece: 2, offset: 22 }))
    vi.unstubAllGlobals()
  })

  it('ends the body with an error when a piece never reaches the buffer', async () => {
    vi.stubGlobal('FixedLengthStream', TestFixedLengthStream)
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const f = fixture({ wait: 'stored' })
    f.streamBuffer.hasPiece.mockResolvedValue(true)
    const stream = await open(f.deps)
    if (stream.kind !== 'bytes') throw new Error('expected bytes')
    await expect(new Response(stream.body).arrayBuffer()).rejects.toThrow()
    await stream.done
    expect(errors).toHaveBeenCalledWith(expect.stringContaining('download.stream.read_failed'))
    errors.mockRestore()
    vi.unstubAllGlobals()
  })

  it('stops waiting for a piece at once when the player goes away, without reporting a failure', async () => {
    vi.stubGlobal('FixedLengthStream', TestFixedLengthStream)
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const f = fixture()
    f.streamBuffer.hasPiece.mockImplementation((async (_id: string, piece: number) => piece === 1) as never)
    f.streamBuffer.readPiece.mockImplementation((async (
      _id: string,
      piece: number,
      s: { offset: number; length: number },
    ) => (piece === 1 ? slice(piece, s.offset, s.length) : null)) as never)
    f.hub.waitForPiece.mockImplementation(() => new Promise(() => undefined))
    const stream = await open(f.deps, { range: 'bytes=6-45' })
    if (stream.kind !== 'bytes') throw new Error('expected bytes')
    const reader = stream.body.getReader()
    expect((await reader.read()).value).toEqual(torrent.slice(16, 32))
    await vi.waitFor(() => expect(f.hub.waitForPiece).toHaveBeenCalled())
    await reader.cancel(new Error('Network connection lost.'))
    await stream.done
    expect(errors).not.toHaveBeenCalled()
    errors.mockRestore()
    vi.unstubAllGlobals()
  })

  it('stops reading the buffer when the player goes away mid-piece, without reporting a failure', async () => {
    vi.stubGlobal('FixedLengthStream', TestFixedLengthStream)
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const f = fixture()
    f.streamBuffer.hasPiece.mockResolvedValue(true)
    let bufferCanceled = false
    f.streamBuffer.readPiece.mockImplementation(
      (async () =>
        new ReadableStream<Uint8Array>({
          pull: (controller) => controller.enqueue(new Uint8Array(4)),
          cancel: () => {
            bufferCanceled = true
          },
        })) as never,
    )
    const stream = await open(f.deps, { range: 'bytes=6-45' })
    if (stream.kind !== 'bytes') throw new Error('expected bytes')
    const reader = stream.body.getReader()
    await reader.read()
    await reader.cancel(new Error('Network connection lost.'))
    await stream.done
    expect(bufferCanceled).toBe(true)
    expect(errors).not.toHaveBeenCalled()
    errors.mockRestore()
    vi.unstubAllGlobals()
  })

  it('reports a buffer read that breaks off and ends the body with an error', async () => {
    vi.stubGlobal('FixedLengthStream', TestFixedLengthStream)
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const f = fixture()
    f.streamBuffer.hasPiece.mockResolvedValue(true)
    f.streamBuffer.readPiece.mockImplementation(
      (async () =>
        new ReadableStream<Uint8Array>({
          start: (controller) => controller.error(new Error('R2 read broke')),
        })) as never,
    )
    const stream = await open(f.deps)
    if (stream.kind !== 'bytes') throw new Error('expected bytes')
    await expect(new Response(stream.body).arrayBuffer()).rejects.toThrow()
    await stream.done
    expect(errors).toHaveBeenCalledWith(expect.stringContaining('"error":"R2 read broke"'))
    errors.mockRestore()
    vi.unstubAllGlobals()
  })

  it('lists archived files in torrent order', async () => {
    const f = fixture({ download: { status: 'completed' } })
    f.uploads.push({ ...upload(), id: 'upload-3', fileIdx: 4, fileName: 'B.mkv' }, upload())
    expect((await listStreamableFiles(f.deps, user1, 'download-1')).map((file) => file.fileIdx)).toEqual([1, 4])
  })
})

describe('starting a stream on a connected downloader', () => {
  const env = {
    PUBLIC_APP_ORIGIN: 'https://app.test',
    authSecret: 'unit-test-better-auth-secret-0123456789abcdef',
    downloadResourceRefSecret: secret,
    settings: { downloaderOrder: [], pauseLimitMinutes: 30 } as unknown as Env['settings'],
  } as Env
  const actor = { userId: 'user-1', isAdmin: false }

  function startFixture(create = true) {
    const f = fixture()
    let stored: DownloadRecord | null = null
    const assignTask = vi.fn(async () => ({ delivered: true, queued: false }))
    f.hub.getStatus.mockResolvedValue({ online: true })
    const deps = {
      ...f.deps,
      indexersRepo: { listEnabled: async () => [] },
      downloadersRepo: {
        listEnabled: async () => [
          { id: 'offline-1', kind: 'agent' },
          { id: 'online-1', kind: 'agent' },
        ],
      },
      siteSettings: createMemorySiteSettings(),
      downloaderHub: {
        ...f.hub,
        assignTask,
        getStatus: async (id: string) => ({ online: id === 'online-1' }),
      },
      downloadsRepo: {
        findByIdempotency: async () => stored,
        create: async (record: DownloadRecord) => {
          if (!create) {
            stored = { ...record, requestHash: 'other' }
            return false
          }
          stored = record
          return true
        },
        update: async (_userId: string, _id: string, _at: string, patch: Partial<DownloadRecord>) => {
          stored = { ...(stored as DownloadRecord), ...patch }
          return stored
        },
      },
    } as unknown as Deps
    return { deps, assignTask }
  }

  it('dispatches a magnet to the first online Airtrove downloader with its file to stream', async () => {
    const { deps, assignTask } = startFixture()
    const magnet = 'magnet:?xt=urn:btih:08ADA5A7A6183AAE1E09D831DF6748D566095A10&dn=Sintel'
    const started = await startStreamingDownload(deps, env, actor, 'k', { magnet, fileIdx: 1 })
    expect(started).toMatchObject({
      status: 'submitted',
      downloaderId: 'online-1',
      infoHash: '08ada5a7a6183aae1e09d831df6748d566095a10',
      resourceKey: 'btih:08ada5a7a6183aae1e09d831df6748d566095a10',
    })
    expect(assignTask).toHaveBeenCalledWith('online-1', expect.objectContaining({ stream: { fileIdx: 1 } }))
    expect(await startStreamingDownload(deps, env, actor, 'k', { magnet, fileIdx: 1 })).toMatchObject({
      id: started.id,
    })
  })

  it('starts the download without asking the node for its parts when there is no stream buffer [spec: downloads/streaming/off-without-buffer]', async () => {
    const { deps, assignTask } = startFixture()
    const magnet = 'magnet:?xt=urn:btih:08ADA5A7A6183AAE1E09D831DF6748D566095A10&dn=Sintel'
    await startStreamingDownload({ ...deps, streamBuffer: undefined }, env, actor, 'k', { magnet, fileIdx: 1 })
    expect(assignTask).toHaveBeenCalledWith('online-1', expect.not.objectContaining({ stream: expect.anything() }))
  })

  it('gives the node the full resolved magnet and publishes only its info hash', async () => {
    const { deps, assignTask } = startFixture()
    const resourceRef = 'magnet:?xt=urn:btih:08ada5a7a6183aae1e09d831df6748d566095a10'
    const magnet = `${resourceRef}&xs=${encodeURIComponent('https://index.test/download?apikey=private')}`
    const started = await startStreamingDownload(deps, env, actor, 'k', { magnet, hideMagnetParameters: true })
    expect(started.resourceRef).toBe(resourceRef)
    expect(assignTask).toHaveBeenCalledWith(
      'online-1',
      expect.objectContaining({ resource: expect.objectContaining({ uri: magnet, sourceType: 'magnet' }) }),
    )
  })

  it('indexes the finished download under its title, and leaves the first file to the player', async () => {
    const { deps, assignTask } = startFixture()
    const started = await startStreamingDownload(deps, env, actor, 'k', {
      infoHash: 'b'.repeat(40),
      mediaKey: 'tmdb:movie:45745',
    })
    expect(started.resourceKey).toBe('tmdb:movie:45745')
    expect(assignTask).toHaveBeenCalledWith('online-1', expect.not.objectContaining({ stream: expect.anything() }))
  })

  it('starts a file release from its download link and files it as the song it was fetched for [spec: indexing/releases/http-release]', async () => {
    const { deps, assignTask } = startFixture()
    const input = {
      http: { url: ' https://airindex.test/dl/token ', releaseId: 'airindex-1' },
      title: 'Radiohead - Paranoid Android [FLAC]',
      mediaKey: 'airmeta:album:ok-computer',
      songKey: 'airmeta:song:paranoid-android',
    }
    const started = await startStreamingDownload(deps, env, actor, 'k', input)
    expect(started).toMatchObject({
      status: 'submitted',
      resourceRef: 'http-release:airindex-1',
      resourceKey: 'airmeta:album:ok-computer',
      infoHash: null,
      spec: {
        sourceType: 'http',
        uri: 'https://airindex.test/dl/token',
        title: 'Radiohead - Paranoid Android [FLAC]',
        songKey: 'airmeta:song:paranoid-android',
      },
    })
    expect(assignTask).toHaveBeenCalledWith(
      'online-1',
      expect.objectContaining({
        resource: expect.objectContaining({ sourceType: 'http', uri: 'https://airindex.test/dl/token' }),
      }),
    )
    const renewed = { ...input, http: { url: 'https://airindex.test/dl/fresh', releaseId: 'airindex-1' } }
    expect(await startStreamingDownload(deps, env, actor, 'k', renewed)).toMatchObject({ id: started.id })
  })

  it('hands a node the link the indexer gives for a file release when the node starts it [spec: indexing/anynab/link-refreshed]', async () => {
    const { deps, assignTask } = startFixture()
    const reference = 'https://addon.test/anynab/releases/f1#kept'
    const fileUrl = vi.fn(async () => 'https://cdn.test/fresh.flac')
    Object.assign(deps, {
      indexersRepo: { listEnabled: async () => [{ id: 'addon', kind: 'anynab', config: { endpoint: 'x' } }] },
      indexerGateways: { anynab: { matchesDownloadUrl: () => true, fileUrl } },
    })
    const started = await startStreamingDownload(deps, env, actor, 'k', { http: { url: reference, releaseId: 'f1' } })
    expect(started.spec.uri).toBe(reference)
    expect(fileUrl).toHaveBeenCalledWith({ endpoint: 'x' }, reference)
    expect(assignTask).toHaveBeenCalledWith(
      'online-1',
      expect.objectContaining({ resource: expect.objectContaining({ uri: 'https://cdn.test/fresh.flac' }) }),
    )
  })

  it('keys a file release without an album by the release itself, and refuses a link that is not http [spec: indexing/releases/http-release]', async () => {
    const { deps } = startFixture()
    const started = await startStreamingDownload(deps, env, actor, 'k', {
      http: { url: 'http://airindex.test/dl/token', releaseId: 'airindex-2' },
    })
    expect(started).toMatchObject({ resourceKey: 'http-release:airindex-2', spec: { sourceType: 'http' } })
    expect(started.spec).not.toHaveProperty('songKey')
    for (const url of ['ftp://airindex.test/dl/token', 'not a link']) {
      await expect(
        startStreamingDownload(startFixture().deps, env, actor, 'k2', { http: { url, releaseId: 'airindex-3' } }),
      ).rejects.toThrow('The download link is invalid.')
    }
  })

  it('refuses a key another request raced to', async () => {
    const { deps } = startFixture(false)
    await expect(
      startStreamingDownload(deps, env, actor, 'k', { infoHash: 'a'.repeat(40), fileIdx: 0 }),
    ).rejects.toBeInstanceOf(ResourceConflictError)
  })

  const GB = 1024 ** 3
  const RELEASE_SIZE = 3_573_558_811

  function capacityStorage(patch: Record<string, unknown> = {}) {
    return {
      id: 'storage-1',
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
      ...patch,
    }
  }

  function capacityFixture(
    options: { storage?: Record<string, unknown>; usedBytes?: number; omitLibraryUsage?: boolean } = {},
  ) {
    const started = startFixture()
    const storage = capacityStorage(options.storage)
    Object.assign(started.deps, {
      storagesRepo: { getEnabled: async () => storage, getDefault: async () => storage },
    })
    if (!options.omitLibraryUsage) {
      Object.assign(started.deps, {
        libraryVideoItems: {
          usage: async () => ({
            storages: [
              {
                storageId: storage.id,
                movie: options.usedBytes ?? 0,
                series: 0,
                music: 0,
                book: 0,
                unidentified: 0,
              },
            ],
            library: { movies: 0, series: 0, episodes: 0 },
          }),
        },
      })
    }
    return started
  }

  const magnet = 'magnet:?xt=urn:btih:08ADA5A7A6183AAE1E09D831DF6748D566095A10&dn=Sintel'

  it('[spec: downloads/tasks/routing/refused-when-storage-full] refuses a streaming download that does not fit its storage', async () => {
    const { deps, assignTask } = capacityFixture({ usedBytes: 8 * GB })
    const create = vi.spyOn(deps.downloadsRepo, 'create')
    const error = await startStreamingDownload(deps, env, actor, 'k', { magnet, sizeBytes: RELEASE_SIZE }).catch(
      (caught) => caught,
    )
    expect(error).toBeInstanceOf(StorageFullError)
    expect(error).toMatchObject({
      storageName: 'Quark',
      usedBytes: 8 * GB,
      totalBytes: 10 * GB,
      releaseBytes: RELEASE_SIZE,
    })
    expect(create).not.toHaveBeenCalled()
    expect(assignTask).not.toHaveBeenCalled()
  })

  it('[spec: downloads/tasks/routing/refused-when-storage-full] refuses an unknown-size streaming download only while the storage is already full', async () => {
    const full = capacityFixture({ usedBytes: 10 * GB })
    const create = vi.spyOn(full.deps.downloadsRepo, 'create')
    const error = await startStreamingDownload(full.deps, env, actor, 'k', { magnet }).catch((caught) => caught)
    expect(error).toBeInstanceOf(StorageFullError)
    expect(error).toMatchObject({ message: 'Storage "Quark" is full.', releaseBytes: null })
    expect(create).not.toHaveBeenCalled()
    expect(full.assignTask).not.toHaveBeenCalled()

    const zero = capacityFixture({ usedBytes: 10 * GB })
    await expect(startStreamingDownload(zero.deps, env, actor, 'k', { magnet, sizeBytes: 0 })).rejects.toMatchObject({
      name: 'StorageFullError',
      releaseBytes: null,
    })
    expect(zero.assignTask).not.toHaveBeenCalled()

    const roomy = capacityFixture({ usedBytes: 9 * GB })
    const started = await startStreamingDownload(roomy.deps, env, actor, 'k', { magnet })
    expect(started.spec).not.toHaveProperty('sizeBytes')
    expect(roomy.assignTask).toHaveBeenCalledOnce()
  })

  it('[spec: downloads/tasks/routing/refused-when-storage-full] starts a streaming download that fits and keeps its release size', async () => {
    const { deps, assignTask } = (() => {
      const started = capacityFixture({ usedBytes: 2 * GB })
      return { deps: started.deps, assignTask: started.assignTask }
    })()
    const started = await startStreamingDownload(deps, env, actor, 'k', { magnet, sizeBytes: RELEASE_SIZE })
    expect(started.spec.sizeBytes).toBe(RELEASE_SIZE)
    expect(assignTask).toHaveBeenCalledOnce()
    const zero = capacityFixture({ usedBytes: 2 * GB })
    const unknown = await startStreamingDownload(zero.deps, env, actor, 'k2', { magnet, sizeBytes: 0 })
    expect(unknown.spec).not.toHaveProperty('sizeBytes')
    expect(zero.assignTask).toHaveBeenCalledOnce()
  })

  it('[spec: downloads/tasks/routing/refused-when-storage-full] starts a streaming download when its storage capacity is unknown', async () => {
    for (const options of [
      { storage: { capacityBytes: null }, usedBytes: 20 * GB },
      { usedBytes: 20 * GB, omitLibraryUsage: true },
    ]) {
      const { deps, assignTask } = capacityFixture(options)
      const started = await startStreamingDownload(deps, env, actor, 'k', { magnet, sizeBytes: RELEASE_SIZE })
      expect(started.status).toBe('submitted')
      expect(assignTask).toHaveBeenCalledOnce()
    }
  })
})
