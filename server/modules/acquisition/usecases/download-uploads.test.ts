import { IdempotencyConflictError, NoArchivableFilesError, ResourceConflictError } from '@server/kernel/errors'
import { createMemoryUserSettings } from '@server/modules/identity/testing'
import { createMemorySiteSettings } from '@server/modules/platform'
import { encryptConnectorPayload } from '@server/modules/platform/domain/connector-credentials'
import type { DomainEvent } from '@server/modules/platform/ports'
import type { StorageRecord } from '@server/modules/storage'
import { testMediaKinds } from '@server/test-support/media-kinds'
import { describe, expect, it, vi } from 'vitest'
import type { DownloadRecord } from '../domain/download'
import type { DownloadUploadRecord } from '../ports'
import type { Deps } from './deps'
import { UploadTokenScopeMismatchError } from './download-upload-token'
import {
  cancelDownloadUpload,
  completeDownloadUpload,
  createDownloadUploadPartGrants,
  getDownloadUpload,
  NoMatchingFilesError,
  retrySourceSongFiling,
  stopSourceSongFiling,
  submitDownloadManifest,
} from './download-uploads'

const getBook = vi.hoisted(() => vi.fn())
const published: DomainEvent[] = []
const settled: string[] = []
vi.mock('@server/modules/metadata/usecases/books', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@server/modules/metadata/usecases/books')>()),
  getBook,
}))

const SECRET = '0123456789abcdef0123456789abcdef'

async function createUploadDeps() {
  const streamBuffer = { deleteDownload: vi.fn(async (_downloadId: string) => undefined) }
  const credentialsEncrypted = await encryptConnectorPayload(SECRET, {
    accessKeyId: 'AKIA_TEST',
    secretAccessKey: 'SECRET_TEST',
  })
  const storage: StorageRecord = {
    id: 'storage-1',
    name: 'Test S3',
    kind: 's3',
    endpoint: 'https://s3.example.test',
    bucket: 'media',
    region: 'auto',
    prefix: 'media',
    capacityBytes: null,
    credentialsEncrypted,
    options: { forcePathStyle: true },
    isDefault: true,
    isEnabled: true,
    healthStatus: 'online',
    healthMessage: 'ok',
    healthCheckedAt: Date.now(),
    createdAt: Date.now(),
    updatedAt: Date.now(),
    deletedAt: null,
  }

  let download: DownloadRecord = {
    id: 'download-1',
    userId: 'user-1',
    idempotencyKey: 'dl-idem-1',
    requestHash: 'hash',
    resourceRef: 'torrent-ref:v1:abc',
    resourceKind: 'release',
    resourceKey: 'tmdb:movie:1',
    downloaderId: 'downloader-1',
    storageId: 'storage-1',
    infoHash: null,
    spec: { sourceType: 'magnet', uri: 'magnet:?xt=urn:btih:abc', title: 'Movie' },
    status: 'running',
    stage: 'downloading',
    downloadedBytes: 100,
    storageUploadedBytes: 0,
    totalBytes: 100,
    downloadBps: 0,
    storageUploadBps: 0,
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
    createdAt: '2026-11-30T00:00:00.000Z',
    updatedAt: '2026-11-30T00:00:00.000Z',
    completedAt: null,
    requestId: null,
    forUserId: null,
    indexerId: null,
  }

  const uploads = new Map<string, DownloadUploadRecord>()
  const storageGateway = {
    probe: vi.fn(async () => undefined),
    createMultipartUpload: vi.fn(async () => ({ providerUploadId: 'provider-up-1' })),
    presignUploadPart: vi.fn(async (_config, input: { partNumber: number }) => ({
      partNumber: input.partNumber,
      url: `https://s3.example.test/media/part/${input.partNumber}`,
      method: 'PUT' as const,
      expiresAt: Date.now() + 600_000,
    })),
    completeMultipartUpload: vi.fn(async () => ({ etag: '"final-etag"' })),
    abortMultipartUpload: vi.fn(async () => undefined),
  }

  settled.length = 0
  published.length = 0
  const completedRequestDownloads = settled
  const deps = {
    siteSettings: createMemorySiteSettings(),
    userSettings: createMemoryUserSettings(),
    downloadsRepo: {
      async get(userId: string, id: string) {
        return userId === download.userId && id === download.id ? download : null
      },
      async update(userId: string, id: string, expectedUpdatedAt: string, patch: Partial<DownloadRecord>) {
        if (userId !== download.userId || id !== download.id || expectedUpdatedAt !== download.updatedAt) return null
        download = { ...download, ...patch, updatedAt: new Date(Date.parse(expectedUpdatedAt) + 1).toISOString() }
        return download
      },
      async recordLeftOutFiles(id: string, leftOutFiles: DownloadRecord['leftOutFiles']) {
        if (id === download.id) download = { ...download, leftOutFiles }
      },
    },
    storagesRepo: {
      async getEnabled(id: string) {
        return id === storage.id ? storage : null
      },
    },
    downloadUploadsRepo: {
      async create(record: DownloadUploadRecord) {
        if (record.idempotencyKey) {
          for (const existing of uploads.values()) {
            if (existing.downloadId === record.downloadId && existing.idempotencyKey === record.idempotencyKey) {
              return false
            }
          }
        }
        uploads.set(record.id, record)
        return true
      },
      async get(downloadId: string, uploadId: string) {
        const record = uploads.get(uploadId)
        return record && record.downloadId === downloadId ? record : null
      },
      async findByIdempotency(downloadId: string, key: string) {
        return [...uploads.values()].find((r) => r.downloadId === downloadId && r.idempotencyKey === key) ?? null
      },
      async listByDownload(downloadId: string) {
        return [...uploads.values()].filter((r) => r.downloadId === downloadId)
      },
      async complete(
        downloadId: string,
        uploadId: string,
        expectedUpdatedAt: number,
        input: { parts: Array<{ partNumber: number; etag: string }>; resultEtag: string | null; completedAt: number },
      ) {
        const current = uploads.get(uploadId)
        if (!current || current.downloadId !== downloadId || current.updatedAt !== expectedUpdatedAt) return null
        const updated: DownloadUploadRecord = {
          ...current,
          status: 'completed',
          completedParts: input.parts,
          resultEtag: input.resultEtag,
          completedAt: input.completedAt,
          updatedAt: expectedUpdatedAt + 1,
        }
        uploads.set(uploadId, updated)
        return updated
      },
      async cancel(downloadId: string, uploadId: string, expectedUpdatedAt: number, canceledAt: number) {
        const current = uploads.get(uploadId)
        if (!current || current.downloadId !== downloadId || current.updatedAt !== expectedUpdatedAt) return null
        const updated: DownloadUploadRecord = {
          ...current,
          status: 'canceled',
          canceledAt,
          updatedAt: expectedUpdatedAt + 1,
        }
        uploads.set(uploadId, updated)
        return updated
      },
    },
    storageGateways: { s3: storageGateway },
    streamBuffer,
    mediaKinds: testMediaKinds,
    events: {
      async publish(event: DomainEvent) {
        published.push(event)
        if (event.name === 'download.completed') settled.push(String(event.payload.downloadId))
      },
    },
  } as unknown as Deps

  const setDownload = (patch: Partial<DownloadRecord>) => {
    download = { ...download, ...patch }
  }
  return { deps, storageGateway, streamBuffer, getDownload: () => download, setDownload, completedRequestDownloads }
}

describe('download upload usecases', () => {
  const claims = {
    downloadId: 'download-1',
    storageId: 'storage-1',
    downloaderId: 'downloader-1',
    userId: 'user-1',
    exp: Date.now() + 60_000,
  }
  const movie = { path: 'movie.mkv', sizeBytes: 100, fileIdx: null }
  const plannedKey = 'media/Movies/Movie [tmdbid-1]/Movie.mkv'

  async function submitOne(
    deps: Deps,
    overrides: { sizeBytes?: number; partSizeBytes?: number; claims?: typeof claims } = {},
  ) {
    const [entry] = await submitDownloadManifest(deps, SECRET, overrides.claims ?? claims, {
      downloadId: 'download-1',
      files: [{ ...movie, sizeBytes: overrides.sizeBytes ?? 100 }],
      partSizeBytes: overrides.partSizeBytes ?? 50,
    })
    return entry
  }

  it('enforces upload token scope and completes multipart upload lifecycle', async () => {
    const { deps, getDownload, completedRequestDownloads } = await createUploadDeps()

    await expect(submitOne(deps, { claims: { ...claims, downloadId: 'other-dl' } })).rejects.toBeInstanceOf(
      UploadTokenScopeMismatchError,
    )

    const created = await submitOne(deps)
    expect(created.sourcePath).toBe('movie.mkv')
    expect(created.upload.partCount).toBe(2)
    expect(created.upload.parts).toHaveLength(2)
    expect(created.upload.objectKey).toBe(plannedKey)

    const replayed = await submitOne(deps)
    expect(replayed.upload.id).toBe(created.upload.id)

    await expect(submitOne(deps, { sizeBytes: 200 })).rejects.toBeInstanceOf(IdempotencyConflictError)

    const grants = await createDownloadUploadPartGrants(deps, SECRET, claims, 'download-1', created.upload.id, [2])
    expect(grants.grants).toHaveLength(1)
    expect(grants.grants[0]?.partNumber).toBe(2)

    const fetched = await getDownloadUpload(deps, claims, 'download-1', created.upload.id)
    expect(fetched.id).toBe(created.upload.id)

    const completed = await completeDownloadUpload(deps, SECRET, claims, 'download-1', created.upload.id, [
      { partNumber: 1, etag: '"e1"' },
      { partNumber: 2, etag: '"e2"' },
    ])
    expect(completed.created).toBe(true)
    expect(completed.session.status).toBe('completed')
    expect(getDownload().status).toBe('completed')
    expect(getDownload().resultObjectId).toBe(plannedKey)
    expect(completedRequestDownloads).toEqual(['download-1'])
    expect(published.map((event) => event.name)).toEqual(['download.archived', 'download.completed'])
    expect(published[0]?.payload).toMatchObject({
      downloadId: 'download-1',
      storageId: 'storage-1',
      objectKey: plannedKey,
      fileName: 'Movie.mkv',
      category: null,
    })
    expect(published[1]?.payload).toEqual({ downloadId: 'download-1', requestId: null, releaseTitle: 'Movie' })

    const completedReplay = await completeDownloadUpload(deps, SECRET, claims, 'download-1', created.upload.id, [
      { partNumber: 1, etag: '"e1"' },
      { partNumber: 2, etag: '"e2"' },
    ])
    expect(completedReplay.created).toBe(false)

    await expect(cancelDownloadUpload(deps, SECRET, claims, 'download-1', created.upload.id)).rejects.toBeInstanceOf(
      ResourceConflictError,
    )
  })

  it('completes the download when the node reports progress while the storage finishes the file [spec: downloads/streaming/stored-handoff]', async () => {
    const { deps, storageGateway, getDownload, setDownload, streamBuffer } = await createUploadDeps()
    const created = await submitOne(deps)
    storageGateway.completeMultipartUpload.mockImplementationOnce(async () => {
      setDownload({ storageUploadedBytes: 100, updatedAt: '2026-11-30T00:00:05.000Z' })
      return { etag: '"final-etag"' }
    })

    await completeDownloadUpload(deps, SECRET, claims, 'download-1', created.upload.id, [
      { partNumber: 1, etag: '"e1"' },
      { partNumber: 2, etag: '"e2"' },
    ])

    expect(getDownload().status).toBe('completed')
    expect(getDownload().resultObjectId).toBe(plannedKey)
    expect(streamBuffer.deleteDownload).toHaveBeenCalledWith('download-1')
  })

  it('completes a download left running when the node sends the finished file again [spec: downloads/streaming/stored-handoff]', async () => {
    const { deps, storageGateway, getDownload, setDownload } = await createUploadDeps()
    const created = await submitOne(deps)
    const parts = [
      { partNumber: 1, etag: '"e1"' },
      { partNumber: 2, etag: '"e2"' },
    ]
    await completeDownloadUpload(deps, SECRET, claims, 'download-1', created.upload.id, parts)
    setDownload({ status: 'running', resultObjectId: null, completedAt: null })

    const replay = await completeDownloadUpload(deps, SECRET, claims, 'download-1', created.upload.id, parts)

    expect(replay.created).toBe(false)
    expect(storageGateway.completeMultipartUpload).toHaveBeenCalledTimes(1)
    expect(getDownload().status).toBe('completed')
    expect(getDownload().resultObjectId).toBe(plannedKey)
  })

  it('leaves a download canceled while the storage finished its file canceled', async () => {
    const { deps, storageGateway, getDownload, setDownload } = await createUploadDeps()
    const created = await submitOne(deps)
    storageGateway.completeMultipartUpload.mockImplementationOnce(async () => {
      setDownload({ status: 'canceled', updatedAt: '2026-11-30T00:00:05.000Z' })
      return { etag: '"final-etag"' }
    })

    await completeDownloadUpload(deps, SECRET, claims, 'download-1', created.upload.id, [
      { partNumber: 1, etag: '"e1"' },
      { partNumber: 2, etag: '"e2"' },
    ])

    expect(getDownload().status).toBe('canceled')
  })

  it('leaves junk files out and stores each kept file at its planned path under the prefix', async () => {
    const { deps, storageGateway } = await createUploadDeps()
    const entries = await submitDownloadManifest(deps, SECRET, claims, {
      downloadId: 'download-1',
      files: [
        { path: 'Release/movie.mkv', sizeBytes: 100, fileIdx: 0 },
        { path: 'Release/Sample/sample.mkv', sizeBytes: 10, fileIdx: 1 },
        { path: 'Release/readme.nfo', sizeBytes: 1, fileIdx: 2 },
        { path: 'Release/.hidden.mkv', sizeBytes: 5, fileIdx: 3 },
      ],
      partSizeBytes: 50,
    })

    expect(entries.map((entry) => entry.sourcePath)).toEqual(['Release/movie.mkv'])
    expect(entries[0]?.upload.objectKey).toBe(plannedKey)
    expect(entries[0]?.upload.fileName).toBe('Movie.mkv')
    expect(storageGateway.createMultipartUpload).toHaveBeenCalledTimes(1)
    expect(storageGateway.createMultipartUpload).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ objectKey: plannedKey, fileName: 'Movie.mkv', totalBytes: 100 }),
    )
  })

  it('rejects a manifest with no archivable file', async () => {
    const { deps, storageGateway } = await createUploadDeps()
    await expect(
      submitDownloadManifest(deps, SECRET, claims, {
        downloadId: 'download-1',
        files: [
          { path: 'Sample/sample.mkv', sizeBytes: 10, fileIdx: null },
          { path: 'cover.jpg', sizeBytes: 1, fileIdx: null },
        ],
      }),
    ).rejects.toBeInstanceOf(NoArchivableFilesError)
    expect(storageGateway.createMultipartUpload).not.toHaveBeenCalled()
  })

  it('hands a resumable storage its upload URL so the agent sends the bytes in order', async () => {
    const { deps, storageGateway } = await createUploadDeps()
    Object.assign(storageGateway, { uploadMode: 'content_range' })

    const created = await submitOne(deps)

    expect(created.upload.uploadMode).toBe('content_range')
    expect(created.upload.uploadUrl).toBe('provider-up-1')

    const multipart = await createUploadDeps()
    const plain = await submitOne(multipart.deps)
    expect(plain.upload.uploadMode).toBeUndefined()
    expect(plain.upload.uploadUrl).toBeUndefined()
  })

  it('cancels an open upload session idempotently', async () => {
    const { deps, storageGateway } = await createUploadDeps()
    const created = await submitOne(deps)

    const canceled = await cancelDownloadUpload(deps, SECRET, claims, 'download-1', created.upload.id)
    expect(canceled.created).toBe(true)
    expect(canceled.session.status).toBe('canceled')
    expect(storageGateway.abortMultipartUpload).toHaveBeenCalledOnce()

    const replay = await cancelDownloadUpload(deps, SECRET, claims, 'download-1', created.upload.id)
    expect(replay.created).toBe(false)

    await expect(
      createDownloadUploadPartGrants(deps, SECRET, claims, 'download-1', created.upload.id, [1]),
    ).rejects.toBeInstanceOf(ResourceConflictError)
    await expect(
      completeDownloadUpload(deps, SECRET, claims, 'download-1', created.upload.id, [{ partNumber: 1, etag: '"e1"' }]),
    ).rejects.toBeInstanceOf(ResourceConflictError)
  })

  it('completes upload and download immediately on provider instant upload (秒传)', async () => {
    const { deps, storageGateway, streamBuffer, getDownload, completedRequestDownloads } = await createUploadDeps()
    storageGateway.createMultipartUpload.mockResolvedValueOnce({
      providerUploadId: '{"objectId":"obj_1","sessionId":null,"instant":true}',
      partCount: 1,
      instant: true,
      resultEtag: '"instant-etag"',
    } as never)

    const { upload: session } = await submitOne(deps, { sizeBytes: 128, partSizeBytes: undefined })
    expect(session.status).toBe('completed')
    expect(session.resultEtag).toBe('"instant-etag"')
    expect(session.parts).toEqual([])
    expect(getDownload().status).toBe('completed')
    expect(completedRequestDownloads).toEqual(['download-1'])
    // [spec: downloads/streaming/buffer-cleanup]
    expect(streamBuffer.deleteDownload).toHaveBeenCalledWith('download-1')
  })

  it('names a film by its TMDB title and year', async () => {
    const { deps } = await createUploadDeps()
    Object.assign(deps, {
      mediaSourcesRepo: { findEnabled: async () => null },
      metadataCloud: { baseUrl: () => 'https://tmdb.example.test', providers: async () => ['tmdb'] },
      mediaProvider: {
        details: async () => ({ title: '寻龙记', englishTitle: 'Sintel', releaseYear: '2010', aliases: [] }),
      },
    })

    const { upload } = await submitOne(deps)
    expect(upload.objectKey).toBe('media/Movies/Sintel (2010) [tmdbid-1]/Sintel (2010).mkv')
  })

  function manifest(deps: Deps, ...paths: string[]) {
    return submitDownloadManifest(deps, SECRET, claims, {
      downloadId: 'download-1',
      files: paths.map((path, fileIdx) => ({ path, sizeBytes: 100, fileIdx })),
    })
  }

  it('keeps uncategorized files in Downloads', async () => {
    const { deps, setDownload, getDownload } = await createUploadDeps()
    setDownload({ resourceKey: '', spec: { ...getDownload().spec, title: 'Release' } })
    const [entry] = await manifest(deps, 'clip.mp4')
    expect(entry.upload.objectKey).toBe('media/Downloads/Release/clip.mp4')
  })

  it.each([
    ['media:music', 'track.flac'],
    ['media:ebook', 'book.epub'],
    ['media:audiobook', 'chapter.m4b'],
  ])('refuses to file %s by category or target folder alone', async (category, path) => {
    const { deps, setDownload, getDownload, storageGateway } = await createUploadDeps()
    setDownload({
      resourceKey: '',
      spec: { ...getDownload().spec, title: 'Release', category, targetSubdirectory: 'Artist/Album' },
    })
    await expect(manifest(deps, path)).rejects.toBeInstanceOf(NoArchivableFilesError)
    expect(storageGateway.createMultipartUpload).not.toHaveBeenCalled()
  })

  const albumKey = 'airmeta:album:mb-b1392450-e666-3926-a536-22c65f834433'
  const songKey = 'airmeta:song:mb-6b9ebfb6-2d84-4a10-91c6-9fb2b3e9e1f4'
  const album = {
    title: 'OK Computer',
    artist: 'Radiohead',
    artists: [],
    releaseYear: '1997',
    albumId: 'mb-b1392450-e666-3926-a536-22c65f834433',
    idAliases: [],
    externalIds: [{ source: 'musicbrainz', type: 'release-group', id: 'b1392450-e666-3926-a536-22c65f834433' }],
    preferredRelease: { mbid: '0b6b4ba0-d36f-47bd-b4ea-6a5b91842d29' },
    coverArt: { frontUrl: null, frontThumbnailUrl: null },
    media: [
      {
        position: 1,
        tracks: [
          { position: 1, title: 'Airbag', songKey: null },
          { position: 2, title: 'Paranoid Android', songKey },
        ],
      },
    ],
  }

  async function albumDownload(details = async (): Promise<unknown> => album) {
    const fixture = await createUploadDeps()
    Object.assign(fixture.deps, {
      musicLibraryRepo: { findAlbum: async () => null },
      musicDetail: { album: details },
    })
    fixture.setDownload({
      resourceKey: albumKey,
      spec: { ...fixture.getDownload().spec, title: 'Radiohead - OK Computer', category: 'media:music' },
    })
    return fixture
  }

  it('opens uploads only for verified tracks, preserving the original source and index [spec: music/get/album-filed]', async () => {
    const { deps, storageGateway } = await albumDownload()
    const entries = await manifest(
      deps,
      '01. Nine Inch Nails - Intro.flac',
      '01 Airbag.flac',
      '02 Paranoid Android (Karaoke Version).flac',
      'cover.jpg',
    )
    expect(entries).toMatchObject([
      {
        sourcePath: '01 Airbag.flac',
        upload: { fileIdx: 1, objectKey: 'media/Music/Radiohead/OK Computer (1997)/01 - Airbag.flac' },
      },
    ])
    expect(storageGateway.createMultipartUpload).toHaveBeenCalledOnce()
  })

  it('opens uploads for matching album tracks in a deluxe multi-disc release and rejects an unmatched manifest [spec: music/get/album-edition-filed]', async () => {
    const root = 'Radiohead - OK Computer (1997,2009 Deluxe) [FLAC] 88'
    const { deps, setDownload, getDownload, storageGateway } = await albumDownload()
    setDownload({ spec: { ...getDownload().spec, title: root } })
    const entries = await manifest(
      deps,
      `${root}/CD 1/01. Airbag.flac`,
      `${root}/CD 1/02. Paranoid Android.flac`,
      `${root}/CD 1/folder.jpg`,
      `${root}/CD 2/01. Polyethylene (Parts 1 & 2).flac`,
      `${root}/CD 2/11. Airbag (Live In Berlin).flac`,
    )
    expect(entries).toMatchObject([
      {
        sourcePath: `${root}/CD 1/01. Airbag.flac`,
        upload: { fileIdx: 0, objectKey: 'media/Music/Radiohead/OK Computer (1997)/01 - Airbag.flac' },
      },
      {
        sourcePath: `${root}/CD 1/02. Paranoid Android.flac`,
        upload: { fileIdx: 1, objectKey: 'media/Music/Radiohead/OK Computer (1997)/02 - Paranoid Android.flac' },
      },
    ])
    expect(storageGateway.createMultipartUpload).toHaveBeenCalledTimes(2)

    const unmatched = await albumDownload()
    unmatched.setDownload({ spec: { ...unmatched.getDownload().spec, title: root } })
    await expect(
      manifest(
        unmatched.deps,
        `${root}/CD 2/01. Polyethylene (Parts 1 & 2).flac`,
        `${root}/CD 2/11. Airbag (Live In Berlin).flac`,
      ),
    ).rejects.toBeInstanceOf(NoMatchingFilesError)
    expect(unmatched.storageGateway.createMultipartUpload).not.toHaveBeenCalled()
  })

  it('ignores a track inferred from an earlier bad upload even when the catalog knows it', async () => {
    const { deps, storageGateway } = await albumDownload()
    Object.assign(deps, {
      musicLibraryRepo: {
        findAlbum: async () => ({ ...album, albumKey, tracks: [{ title: 'Intro', discNumber: 1, trackNumber: 1 }] }),
      },
    })
    await expect(manifest(deps, '01 - Intro.flac')).rejects.toBeInstanceOf(NoMatchingFilesError)
    expect(storageGateway.createMultipartUpload).not.toHaveBeenCalled()
  })

  it('rejects a replay when the verified destination changed', async () => {
    let releaseYear = '1997'
    const { deps, storageGateway } = await albumDownload(async () => ({ ...album, releaseYear }))
    await manifest(deps, '01 - Airbag.flac')
    releaseYear = '1998'
    await expect(manifest(deps, '01 - Airbag.flac')).rejects.toBeInstanceOf(IdempotencyConflictError)
    expect(storageGateway.createMultipartUpload).toHaveBeenCalledOnce()
    expect(storageGateway.presignUploadPart).toHaveBeenCalledOnce()
  })

  it('never substitutes the release name or old catalog tracks for unavailable metadata', async () => {
    for (const details of [
      async () => {
        throw new Error('offline')
      },
      async () => ({ ...album, degraded: true }),
      async () => ({ ...album, media: [] }),
      async () => ({ ...album, artist: null }),
    ]) {
      const { deps, storageGateway } = await albumDownload(details)
      Object.assign(deps, {
        musicLibraryRepo: {
          findAlbum: async () => ({ ...album, albumKey, tracks: [{ title: 'Airbag', discNumber: 1, trackNumber: 1 }] }),
        },
      })
      const submission = manifest(deps, '01 Airbag.flac')
      await expect(submission).rejects.toBeInstanceOf(NoArchivableFilesError)
      await expect(submission).rejects.not.toBeInstanceOf(NoMatchingFilesError)
      expect(storageGateway.createMultipartUpload).not.toHaveBeenCalled()
    }
  })

  it('refuses a synced source song and ends its download failed', async () => {
    const details = vi.fn(async () => {
      throw new Error('AirMeta is unavailable')
    })
    const { deps, getDownload, setDownload } = await albumDownload(details)
    const title = '01-05 醉赤壁.flac'
    const cdnName =
      'obj%2Fwo3DlMOGwrbDjj7DisKw%2F20891628281%2Fce0d%2F7dea%2Fd016%2Fd265209b321b2358d7ccacbc5c8c8854.flac'
    setDownload({
      resourceKind: 'music_track',
      resourceKey: 'netease:track:501',
      resourceRef: 'music-track:netease:track:501',
      spec: { ...getDownload().spec, sourceType: 'http', title, targetSubdirectory: '林俊杰/JJ陆' },
    })

    await expect(manifest(deps, title, 'other.flac')).rejects.toMatchObject({
      leftOutFiles: expect.arrayContaining([{ path: title, reason: 'duplicate-position' }]),
    })
    expect(getDownload().status).toBe('failed')
    expect(getDownload().error).toContain('no-matching-files')
    expect(published.at(-1)).toMatchObject({ name: 'download.failed' })

    setDownload({ status: 'running' })
    await expect(manifest(deps, cdnName, 'cover.jpg')).rejects.toMatchObject({
      leftOutFiles: expect.arrayContaining([{ path: cdnName, reason: 'duplicate-position' }]),
    })

    setDownload({ status: 'running', spec: { ...getDownload().spec, title: 'not-a-song.m4b' } })
    await expect(manifest(deps, 'not-a-song.m4b')).rejects.toMatchObject({
      leftOutFiles: [{ path: 'not-a-song.m4b', reason: 'wrong-format' }],
    })
    expect(getDownload().status).toBe('failed')

    setDownload({ status: 'running', spec: { ...getDownload().spec, title, targetSubdirectory: '../unsafe' } })
    await expect(manifest(deps, title)).rejects.toBeInstanceOf(NoArchivableFilesError)
    expect(getDownload().status).toBe('running')
  })

  it('files a synced source song by its resolved format even when the CDN names it .data', async () => {
    const details = vi.fn(async () => {
      throw new Error('AirMeta is unavailable')
    })
    const { deps, getDownload, setDownload } = await albumDownload(details)
    const title = '王野 - 亲爱的.mp3'
    const dataName =
      'obj%2FwoDDmMOBw6PClWzCnMK-%2F22001996770%2F03b7%2F2f9d%2F724a%2F9fc9089a079c2f43a047b52bc43335f0.data'
    setDownload({
      resourceKind: 'music_track',
      resourceKey: 'netease:track:447079654',
      resourceRef: 'music-track:netease:track:447079654',
      spec: { ...getDownload().spec, sourceType: 'http', title, targetSubdirectory: '王野/亲爱的' },
    })

    const [entry] = await manifest(deps, dataName)
    expect(entry.sourcePath).toBe(dataName)
    expect(entry.upload.contentType).toBe('audio/mpeg')
    expect(entry.upload.objectKey).toBe('media/Music/王野/亲爱的/王野 - 亲爱的.mp3')
  })

  it('uploads a signed source song named by its CDN object path under its synced title', async () => {
    const details = vi.fn(async () => {
      throw new Error('AirMeta is unavailable')
    })
    const { deps, getDownload, setDownload } = await albumDownload(details)
    const title = '01-05 醉赤壁.flac'
    const cdnName =
      'obj%2Fwo3DlMOGwrbDjj7DisKw%2F20891628281%2Fce0d%2F7dea%2Fd016%2Fd265209b321b2358d7ccacbc5c8c8854.flac'
    setDownload({
      resourceKind: 'music_track',
      resourceKey: 'netease:track:501',
      resourceRef: 'music-track:netease:track:501',
      spec: { ...getDownload().spec, sourceType: 'http', title, targetSubdirectory: '林俊杰/JJ陆' },
    })
    const defer = vi.fn<(work: () => Promise<void>) => void>()
    deps.defer = defer
    deps.downloadsRepo.findById = vi.fn(async (id) => (id === 'download-1' ? getDownload() : null))
    const deferFiling = vi.fn(async () => undefined)
    if (deps.downloadUploadsRepo) deps.downloadUploadsRepo.deferFiling = deferFiling

    const [entry] = await manifest(deps, cdnName)
    expect(entry.sourcePath).toBe(cdnName)
    expect(entry.upload.objectKey).toBe(`media/Music/林俊杰/JJ陆/${title}`)
    await completeDownloadUpload(deps, SECRET, claims, 'download-1', entry.upload.id, [
      { partNumber: 1, etag: '"part"' },
    ])
    expect(getDownload().status).toBe('completed')
    expect(details).not.toHaveBeenCalled()
    expect(published.map(({ name }) => name)).toEqual(['download.completed'])
    const [publish] = defer.mock.calls[0]
    await publish()
    expect(published[1]).toMatchObject({ name: 'download.archived', payload: { fileName: title } })

    await stopSourceSongFiling(deps, published[1].payload as never)
    expect(deferFiling).toHaveBeenCalledExactlyOnceWith(entry.upload.id, Number.MAX_SAFE_INTEGER)
    await retrySourceSongFiling(deps, 'download-1')
    expect(defer).toHaveBeenCalledTimes(2)
    await expect(retrySourceSongFiling(deps, 'missing')).rejects.toThrow('Song download not found.')
  })

  it('files a source song only AirMeta knows under its AirMeta album on its disc and place [spec: music/playlists/song-filed]', async () => {
    const amAlbumKey = 'airmeta:album:am-01a27b62-3357-7afc-a8f4-40381b5ded59'
    const amSongKey = 'airmeta:song:am-01a27b62-3357-7afc-a8f4-40381b5ded5a'
    const composed = {
      ...album,
      title: '叶惠美',
      artist: '周杰伦',
      releaseYear: '2003',
      albumId: 'am-01a27b62-3357-7afc-a8f4-40381b5ded59',
      externalIds: [],
      preferredRelease: null,
      media: [
        { position: 1, tracks: [{ position: 1, title: '以父之名', songKey: null }] },
        {
          position: 2,
          tracks: [
            { position: 1, title: '懦夫', songKey: null },
            { position: 2, title: '晴天', songKey: amSongKey },
          ],
        },
      ],
    }
    const details = vi.fn(async () => composed)
    const { deps, setDownload, getDownload } = await albumDownload(details)
    Object.assign(deps, {
      songsRepo: {
        findByMediaKey: async () => ({ identity: { status: 'matched', songKey: amSongKey, albumKey: amAlbumKey } }),
      },
    })
    setDownload({
      resourceKind: 'music_track',
      resourceKey: 'netease:track:186016',
      spec: { ...getDownload().spec, title: '周杰伦 - 晴天.flac' },
    })
    await expect(manifest(deps, '周杰伦 - 懦夫.flac')).rejects.toBeInstanceOf(NoMatchingFilesError)
    setDownload({ status: 'running' })
    const [entry] = await manifest(deps, '周杰伦 - 晴天.flac')
    expect(details).toHaveBeenCalledWith('am-01a27b62-3357-7afc-a8f4-40381b5ded59')
    expect(entry.upload.objectKey).toBe('media/Music/周杰伦/叶惠美 (2003)/CD 2/02 - 晴天.flac')
  })

  it('restricts a source song to the AirMeta song it was identified as', async () => {
    const { deps, setDownload, getDownload, storageGateway } = await albumDownload()
    const identity = { status: 'matched', songKey, albumKey }
    Object.assign(deps, { songsRepo: { findByMediaKey: async () => ({ identity }) } })
    setDownload({
      resourceKind: 'music_track',
      resourceKey: 'netease:track:1',
      spec: { ...getDownload().spec, title: '01-02 Paranoid Android.flac' },
    })
    identity.status = 'not_found'
    await expect(manifest(deps, '01-02 Paranoid Android.flac')).rejects.toBeInstanceOf(NoArchivableFilesError)
    identity.status = 'matched'
    await expect(manifest(deps, '01 Airbag.flac')).rejects.toBeInstanceOf(NoMatchingFilesError)
    expect(storageGateway.createMultipartUpload).not.toHaveBeenCalled()
    setDownload({ status: 'running' })
    const [entry] = await manifest(deps, '01-02 Paranoid Android.flac')
    expect(entry.upload.objectKey).toBe('media/Music/Radiohead/OK Computer (1997)/02 - Paranoid Android.flac')
  })

  it('accepts an identified source title only for its own song and the filename issued to the downloader', async () => {
    const { deps, setDownload, getDownload } = await albumDownload()
    const identity = { status: 'matched', songKey, albumKey }
    Object.assign(deps, {
      songsRepo: { findByMediaKey: async () => ({ title: '偏执狂安卓', artists: ['电台司令'], identity }) },
    })
    setDownload({
      resourceKind: 'music_track',
      resourceKey: 'netease:track:1',
      spec: { ...getDownload().spec, title: '电台司令 - 偏执狂安卓.flac' },
    })
    await expect(manifest(deps, 'Other Artist - 偏执狂安卓.flac')).rejects.toBeInstanceOf(NoMatchingFilesError)
    setDownload({ status: 'running' })
    const [entry] = await manifest(deps, '电台司令 - 偏执狂安卓.flac')
    expect(entry.upload.objectKey).toBe('media/Music/Radiohead/OK Computer (1997)/02 - Paranoid Android.flac')
  })

  it('files the single audio response for a source download by its AirMeta song [spec: music/get/source-track-cdn-name]', async () => {
    const { deps, setDownload, getDownload, storageGateway } = await albumDownload()
    Object.assign(deps, {
      songsRepo: { findByMediaKey: async () => ({ identity: { status: 'matched', songKey, albumKey } }) },
    })
    setDownload({
      resourceKind: 'music_track',
      resourceKey: 'netease:track:1',
      resourceRef: 'music-track:netease:track:1',
      spec: {
        ...getDownload().spec,
        sourceType: 'http',
        uri: 'https://app.test/api/music/tracks/source-song/content?key=signed',
        title: 'Radiohead - Paranoid Android.flac',
      },
    })
    const path = 'obj%2Fmusic%2F1b020f853527.flac'
    const issued = getDownload()
    setDownload({ resourceRef: 'music-track:netease:track:2' })
    await expect(manifest(deps, path)).rejects.toBeInstanceOf(NoMatchingFilesError)
    setDownload({ status: 'running', resourceRef: issued.resourceRef, spec: { ...issued.spec, sourceType: 'magnet' } })
    await expect(manifest(deps, path)).rejects.toBeInstanceOf(NoMatchingFilesError)
    setDownload({ status: 'running', spec: issued.spec })

    const entries = await manifest(deps, 'cover.jpg', path)
    expect(entries).toMatchObject([
      {
        sourcePath: path,
        upload: { fileIdx: 1, objectKey: 'media/Music/Radiohead/OK Computer (1997)/02 - Paranoid Android.flac' },
      },
    ])
    await expect(manifest(deps, path, 'another.flac')).rejects.toMatchObject({
      leftOutFiles: [
        { path, reason: 'duplicate-position' },
        { path: 'another.flac', reason: 'duplicate-position' },
      ],
    })
    setDownload({ status: 'running' })
    await expect(manifest(deps, 'song.m4b')).rejects.toMatchObject({
      leftOutFiles: [{ path: 'song.m4b', reason: 'wrong-format' }],
    })
    expect(storageGateway.createMultipartUpload).toHaveBeenCalledOnce()
  })

  it('files a single-song release on its AirMeta track whatever its file is called [spec: music/get/song-release-filed]', async () => {
    const { deps, setDownload, getDownload, storageGateway } = await albumDownload()
    setDownload({
      resourceRef: 'http-release:airindex-1',
      spec: {
        ...getDownload().spec,
        sourceType: 'http',
        uri: 'https://index.test/dl/token',
        title: 'Radiohead - Paranoid Android [FLAC]',
        songKey,
      },
    })

    const entries = await manifest(deps, 'cover.jpg', 'Radiohead - Paranoid Android.flac')
    expect(entries).toMatchObject([
      {
        sourcePath: 'Radiohead - Paranoid Android.flac',
        upload: { objectKey: 'media/Music/Radiohead/OK Computer (1997)/02 - Paranoid Android.flac' },
      },
    ])
    setDownload({ status: 'running' })
    await expect(manifest(deps, 'a.flac', 'b.flac')).rejects.toMatchObject({
      leftOutFiles: [
        { path: 'a.flac', reason: 'duplicate-position' },
        { path: 'b.flac', reason: 'duplicate-position' },
      ],
    })
    setDownload({ status: 'running', spec: { ...getDownload().spec, songKey: 'airmeta:song:mb-not-on-the-album' } })
    await expect(manifest(deps, 'Radiohead - Paranoid Android.flac')).rejects.toBeInstanceOf(NoArchivableFilesError)
    expect(storageGateway.createMultipartUpload).toHaveBeenCalledOnce()
  })

  async function bookDownload(category: string) {
    const fixture = await createUploadDeps()
    Object.assign(fixture.deps, { libraryCatalog: { describe: vi.fn(async () => undefined) } })
    fixture.setDownload({
      resourceKey: 'airmeta:book:ol-OL82563W',
      spec: { ...fixture.getDownload().spec, category, title: 'Jane Austen - Pride and Prejudice' },
    })
    return fixture
  }

  const book = { title: 'Pride and Prejudice', authors: ['Jane Austen'], firstPublishYear: 1813, aliases: [] }
  it('keeps only the requested book and format from a collection [spec: books/get-whole]', async () => {
    getBook.mockResolvedValue(book)
    const { deps, storageGateway } = await bookDownload('media:ebook')
    const entries = await manifest(
      deps,
      'Emma by Jane Austen.epub',
      'Pride and Prejudice by Jane Austen.epub',
      'Pride and Prejudice by Jane Austen.m4b',
      'Pride and Prejudice by Matt Dinniman.pdf',
    )
    expect(entries.map((entry) => entry.upload.objectKey)).toEqual([
      'media/Ebooks/Jane Austen/Pride and Prejudice - Jane Austen (1813).epub',
    ])
    expect(storageGateway.createMultipartUpload).toHaveBeenCalledOnce()
  })

  it('rejects an unrelated book before contacting storage, including on metadata failure', async () => {
    const { deps, storageGateway, setDownload } = await bookDownload('media:ebook')
    getBook.mockResolvedValueOnce({ title: '活着', authors: ['余华'], firstPublishYear: 2012, aliases: [] })
    await expect(manifest(deps, '余华/活着 (2012)/Dungeon Crawler Carl by Matt Dinniman.epub')).rejects.toBeInstanceOf(
      NoArchivableFilesError,
    )
    getBook
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce({ ...book, degraded: true })
      .mockResolvedValueOnce({ ...book, authors: [] })
    setDownload({ status: 'running' })
    for (let i = 0; i < 3; i++)
      await expect(manifest(deps, 'Pride and Prejudice by Jane Austen.epub')).rejects.toBeInstanceOf(
        NoArchivableFilesError,
      )
    expect(storageGateway.createMultipartUpload).not.toHaveBeenCalled()
  })

  it('excludes other works and ambiguous chapter names even inside the requested book folder', async () => {
    getBook.mockResolvedValue(book)
    const { deps, storageGateway } = await bookDownload('media:audiobook')
    const folder = 'Jane Austen/Pride and Prejudice (1813)'
    const entries = await manifest(
      deps,
      `${folder}/Chapter 01.mp3`,
      `${folder}/02 - Emma.mp3`,
      `${folder}/Austen, Jane -- Emma -- Disc 01 of 13.mp3`,
      'Jane Austen/Emma/Chapter 02.mp3',
    )
    expect(entries.map((entry) => entry.upload.objectKey)).toEqual([
      'media/Audiobooks/Jane Austen/Pride and Prejudice (1813)/Chapter 01.mp3',
    ])
    expect(storageGateway.createMultipartUpload).toHaveBeenCalledOnce()
  })

  it('opens no upload when an ambiguous chapter declares an incomplete book [spec: books/file-names-the-book]', async () => {
    getBook.mockResolvedValue(book)
    const { deps, storageGateway } = await bookDownload('media:audiobook')
    await expect(manifest(deps, 'Chapter 1.mp3', 'Chapter 2 of 3 - The Test.mp3')).rejects.toBeInstanceOf(
      NoMatchingFilesError,
    )
    expect(storageGateway.createMultipartUpload).not.toHaveBeenCalled()
  })

  it('returns the session another request opened for the same file at the same moment', async () => {
    const { deps, storageGateway } = await createUploadDeps()
    const repo = deps.downloadUploadsRepo as NonNullable<Deps['downloadUploadsRepo']>
    const create = repo.create.bind(repo)
    repo.create = async (record) => {
      await create(record)
      return false
    }

    const first = await submitOne(deps)
    expect(first.upload.objectKey).toBe(plannedKey)
    expect(storageGateway.createMultipartUpload).toHaveBeenCalledTimes(1)
  })
})
