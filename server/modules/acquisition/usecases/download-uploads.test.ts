import {
  IdempotencyConflictError,
  MetadataBusyError,
  NoArchivableFilesError,
  ResourceConflictError,
} from '@server/kernel/errors'
import { createMemoryUserSettings } from '@server/modules/identity/testing'
import { createMemorySiteSettings } from '@server/modules/platform'
import { encryptConnectorPayload } from '@server/modules/platform/domain/connector-credentials'
import type { DomainEvent } from '@server/modules/platform/ports'
import { DriveProofRequired, type StorageGateway, type StorageRecord } from '@server/modules/storage'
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
  ManifestProofRequired,
  NoMatchingFilesError,
  openDownloadUploadChallenge,
  submitDownloadManifest,
} from './download-uploads'
import { relayUploadPart } from './upload-relay'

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
    resourceKey: 'tmdb:movie:1',
    downloaderId: 'downloader-1',
    storageId: 'storage-1',
    infoHash: null,
    spec: { sourceType: 'magnet', uri: 'magnet:?xt=urn:btih:abc', title: 'Movie' },
    status: 'running',
    stage: 'downloading',
    downloadedBytes: 100,
    storageUploadedBytes: 0,
    checkedBytes: null,
    totalBytes: 100,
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
      async reopen(
        downloadId: string,
        uploadId: string,
        expectedUpdatedAt: number,
        input: Partial<DownloadUploadRecord>,
      ) {
        const current = uploads.get(uploadId)
        if (!current || current.downloadId !== downloadId || current.updatedAt !== expectedUpdatedAt) return null
        const updated: DownloadUploadRecord = {
          ...current,
          ...input,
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
  return {
    deps,
    storage,
    storageGateway,
    streamBuffer,
    getDownload: () => download,
    setDownload,
    completedRequestDownloads,
  }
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
    overrides: { sizeBytes?: number; partSizeBytes?: number; claims?: typeof claims; uploadModes?: string[] } = {},
  ) {
    const [entry] = await submitDownloadManifest(deps, SECRET, overrides.claims ?? claims, {
      downloadId: 'download-1',
      files: [{ ...movie, sizeBytes: overrides.sizeBytes ?? 100 }],
      partSizeBytes: overrides.partSizeBytes ?? 50,
      uploadModes: overrides.uploadModes ?? ['content_range', 'resumable', 'sequential'],
    })
    return entry
  }

  it.each([
    ['apac-se', 8, undefined],
    ['apac-se', 9, 'sequential'],
    ['airtrove', 8, 'sequential'],
    ['direct', 8, 'sequential'],
  ] as const)('[spec: upload-lines/fallback] %s with %i MiB parts', async (route, size, mode) => {
    const { deps, storage, storageGateway } = await createUploadDeps()
    storage.kind = 'aliyundrive'
    storage.credentialsEncrypted = await encryptConnectorPayload(SECRET, {
      clientId: 'app',
      clientSecret: 'secret',
      refreshToken: 'refresh',
    })
    storage.options.uploadRoute = route
    deps.storageGateways = {
      aliyundrive: {
        ...storageGateway,
        listFiles: vi.fn(),
        locateUpload: vi.fn(),
        uploadMode: 'sequential',
        createMultipartUpload: async () => ({ providerUploadId: 'session' }),
      },
    }
    const open = vi.fn(async () => new Response(null, { status: 204 }))
    deps.driveRelay = () => open as typeof fetch
    const { upload } = await submitOne(deps, {
      sizeBytes: 40 * 1024 * 1024,
      partSizeBytes: size * 1024 * 1024,
      claims: { ...claims, resourceUrl: 'https://app.test/api' } as typeof claims,
    })
    expect(upload.uploadMode).toBe(mode)
    expect(open).toHaveBeenCalledTimes(mode ? 0 : 1)
  })

  it('[spec: upload-lines/route] seals initial and renewed grants for the line selected at upload creation', async () => {
    const { deps, storage, storageGateway } = await createUploadDeps()
    storage.kind = 'aliyundrive'
    storage.credentialsEncrypted = await encryptConnectorPayload(SECRET, {
      clientId: 'app',
      clientSecret: 'secret',
      refreshToken: 'refresh',
    })
    const part = {
      partNumber: 1,
      url: 'https://drive.test/path?key=private',
      method: 'PUT' as const,
      expiresAt: Date.now() + 300000,
      headers: { Authorization: 'provider-secret' },
    }
    deps.storageGateways = {
      aliyundrive: {
        ...storageGateway,
        listFiles: vi.fn(),
        locateUpload: vi.fn(),
        createMultipartUpload: async () => ({ providerUploadId: 'session', initialParts: [part] }),
      },
    }
    const scope = { ...claims, resourceUrl: 'https://app.test/api' }
    storage.options.uploadRoute = 'apac-se'
    const { upload } = await submitOne(deps, { claims: scope })
    storage.options.uploadRoute = 'direct'
    const renewed = await createDownloadUploadPartGrants(deps, SECRET, scope, scope.downloadId, upload.id, [2])
    const send = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      expect(await new Response(init?.body).bytes()).toHaveLength(50)
      return new Response(null, { headers: { ETag: '"accepted"' } })
    })
    deps.driveRelay = vi.fn(() => send as typeof fetch)
    vi.stubGlobal(
      'FixedLengthStream',
      class extends TransformStream {
        constructor(length: number) {
          super()
          expect(length).toBe(50)
        }
      },
    )
    try {
      for (const grant of [upload.parts![0], renewed.grants[0]]) {
        expect(grant.url).toBe(
          `${scope.resourceUrl}/downloads/download-1/uploads/${upload.id}/parts/${grant.partNumber}`,
        )
        expect(JSON.stringify(grant)).not.toMatch(/private|provider-secret/)
        const request = {
          downloadId: scope.downloadId,
          uploadId: upload.id,
          partNumber: grant.partNumber,
          token: grant.headers!.Authorization.slice(12),
          body: new Response(new Uint8Array(50)).body!,
          size: 50,
        }
        await expect(relayUploadPart(deps, SECRET, { ...request, size: 51 })).rejects.toBeInstanceOf(
          UploadTokenScopeMismatchError,
        )
        await expect(relayUploadPart(deps, SECRET, request)).resolves.toBe('"accepted"')
      }
      expect(deps.driveRelay).toHaveBeenCalledWith('apac-se', expect.objectContaining({ part: 2 }))
      expect(send).toHaveBeenNthCalledWith(
        1,
        part.url,
        expect.objectContaining({ headers: part.headers, method: 'PUT', redirect: 'manual' }),
      )
      expect(send).toHaveBeenNthCalledWith(2, 'https://s3.example.test/media/part/2', expect.anything())
    } finally {
      vi.unstubAllGlobals()
    }
  })

  async function withDrive(kind: '115' | 'baidu', gateway: Partial<StorageGateway>) {
    const { deps, storage, storageGateway, getDownload } = await createUploadDeps()
    storage.kind = kind
    storage.credentialsEncrypted = await encryptConnectorPayload(SECRET, { driveSession: 'sealed-drive' })
    const drive = Object.assign(storageGateway, { uploadMode: 'sequential' }, gateway)
    deps.storageGateways = { [kind]: drive }
    const scope = { ...claims, resourceUrl: 'https://app.test/api' }
    const submit = (digests?: Parameters<typeof submitDownloadManifest>[3]['files'][number]['digests']) =>
      submitDownloadManifest(deps, SECRET, scope, {
        downloadId: claims.downloadId,
        files: [{ ...movie, digests }],
        partSizeBytes: 50,
        uploadModes: ['sequential', 'resume_parts'],
      })
    return { deps, submit, scope, getDownload, storageGateway }
  }

  async function withPartHashState() {
    const fixture = await createUploadDeps()
    const presign = vi.fn(async (_config: unknown, input: { partNumbers: number[]; sha1States?: string[] }) =>
      input.partNumbers.map((partNumber) => ({
        partNumber,
        url: `https://s3.example.test/media/part/${partNumber}`,
        method: 'PUT' as const,
        expiresAt: Date.now() + 600_000,
      })),
    )
    Object.assign(fixture.storageGateway, { needsPartHashState: () => true, presignUploadParts: presign })
    return { ...fixture, presign }
  }

  it('[spec: cloud-drives/instant] gives only the ticketed upload the seed and proof for the selected source', async () => {
    const { deps, storage, storageGateway } = await createUploadDeps()
    storage.kind = 'aliyundrive'
    storage.credentialsEncrypted = await encryptConnectorPayload(SECRET, {
      clientId: 'app',
      clientSecret: 'secret',
      refreshToken: 'refresh',
    })
    const rapidUploadSeed = vi.fn((access: string) => `seed-${access}`)
    deps.storageGateways = {
      aliyundrive: { ...storageGateway, rapidUploadSeed, listFiles: vi.fn(), locateUpload: vi.fn() },
    }
    const uploadTicket = await encryptConnectorPayload(SECRET, {
      purpose: 'storage-upload-ticket',
      storageId: storage.id,
      accessToken: 'leased',
      expiresAt: Date.now() + 3600000,
    })
    const contentHash = { sha1: 'abcdef', proof: 'bytes' }
    const input = {
      downloadId: claims.downloadId,
      uploadTicket,
      files: [{ ...movie, path: './movie.mkv', contentHash }],
    }
    await submitDownloadManifest(deps, SECRET, claims, input)
    expect(rapidUploadSeed).toHaveBeenCalledWith('leased')
    expect(storageGateway.createMultipartUpload).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ contentHash: { ...contentHash, seed: 'seed-leased' } }),
    )
  })

  it('never assigns an unticketed hash to a different storage session', async () => {
    const { deps, storageGateway } = await createUploadDeps()
    await submitDownloadManifest(deps, SECRET, claims, {
      downloadId: claims.downloadId,
      files: [{ ...movie, contentHash: { sha1: 'untrusted', proof: 'file' } }],
    })
    expect(storageGateway.createMultipartUpload).toHaveBeenCalledWith(
      expect.anything(),
      expect.not.objectContaining({ contentHash: expect.anything() }),
    )
  })

  it('uses at most ten grants that came with the provider session before requesting more', async () => {
    const { deps, storageGateway } = await createUploadDeps()
    const initialParts = Array.from({ length: 12 }, (_, i) => ({
      partNumber: i + 1,
      url: `https://example.test/part/${i + 1}`,
      method: 'PUT',
      expiresAt: Date.now() + 600_000,
    }))
    const created = { providerUploadId: 'id', initialParts }
    storageGateway.createMultipartUpload.mockResolvedValueOnce(created)
    const { upload } = await submitOne(deps, { partSizeBytes: 4 })
    expect(upload.parts).toEqual(initialParts.slice(0, 10))
    expect(storageGateway.presignUploadPart).not.toHaveBeenCalled()
  })

  it('gives the node at most ten grants, even when it reopens a session with many missing parts', async () => {
    const { deps, storageGateway } = await createUploadDeps()
    const archive = () => submitOne(deps, { partSizeBytes: 4, uploadModes: ['sequential', 'resume_parts'] })
    const ten = Array.from({ length: 10 }, (_, i) => i + 1)
    const first = await archive()
    expect(first.upload.parts?.map((p) => p.partNumber)).toEqual(ten)
    expect((await archive()).upload.parts?.map((p) => p.partNumber)).toEqual(ten)
    const held = [1, 3, 4, 5, 26].map((partNumber) => ({ partNumber, etag: 'etag' }))
    const listUploadedParts = vi.fn(async () => held)
    Object.assign(storageGateway, { uploadMode: 'sequential', listUploadedParts })
    const partial = await archive()
    expect(partial.upload.parts?.map((p) => p.partNumber)).toEqual([2, 6, 7, 8, 9, 10, 11, 12, 13, 14])
    expect(partial.upload.uploadedParts).toEqual(held.slice(0, 4))
    listUploadedParts.mockResolvedValueOnce(Array.from({ length: 25 }, (_, i) => ({ partNumber: i + 1, etag: 'etag' })))
    const all = await archive()
    expect(all.upload.uploadedParts).toHaveLength(25)
    expect(all.upload.parts).toEqual([])
  })

  it('does not restart a task canceled while a provider prepared the upload', async () => {
    const { deps, setDownload, getDownload, storageGateway } = await createUploadDeps()
    storageGateway.createMultipartUpload.mockImplementationOnce(async () => {
      setDownload({ status: 'canceled' })
      return { providerUploadId: 'prepared' }
    })
    await expect(submitOne(deps)).rejects.toBeInstanceOf(ResourceConflictError)
    expect(getDownload().status).toBe('canceled')
    const [upload] = await deps.downloadUploadsRepo!.listByDownload(claims.downloadId)
    await expect(completeDownloadUpload(deps, SECRET, claims, claims.downloadId, upload.id, [])).rejects.toThrow(
      'The download has ended.',
    )
    expect(storageGateway.completeMultipartUpload).not.toHaveBeenCalled()
  })

  it.each([
    'pausing',
    'paused',
  ] as const)('keeps a download that became %s while a provider prepared the upload', async (status) => {
    const { deps, setDownload, getDownload, storageGateway } = await createUploadDeps()
    storageGateway.createMultipartUpload.mockImplementationOnce(async () => {
      setDownload({
        status,
        suspensionCreatedAt: '2026-11-30T00:00:05.000Z',
        updatedAt: '2026-11-30T00:00:05.000Z',
      })
      return { providerUploadId: 'prepared' }
    })

    const entry = await submitOne(deps)

    expect(entry.upload.status).toBe('open')
    expect(getDownload()).toMatchObject({
      status,
      suspensionCreatedAt: '2026-11-30T00:00:05.000Z',
      stage: 'downloading',
      updatedAt: '2026-11-30T00:00:05.000Z',
    })
  })

  it('resumes the saving of a download paused while a provider prepared the upload, and completes it', async () => {
    const { deps, setDownload, getDownload, storageGateway } = await createUploadDeps()
    storageGateway.createMultipartUpload.mockImplementationOnce(async () => {
      setDownload({
        status: 'paused',
        suspensionCreatedAt: '2026-11-30T00:00:05.000Z',
        updatedAt: '2026-11-30T00:00:05.000Z',
      })
      return { providerUploadId: 'prepared' }
    })
    const first = await submitOne(deps)

    setDownload({ status: 'resuming', suspensionCreatedAt: null })
    const again = await submitOne(deps)

    expect(again.upload.id).toBe(first.upload.id)
    expect(storageGateway.createMultipartUpload).toHaveBeenCalledTimes(1)
    expect(getDownload()).toMatchObject({ status: 'running', stage: 'uploading', totalBytes: 100 })
    await completeDownloadUpload(deps, SECRET, claims, 'download-1', again.upload.id, [
      { partNumber: 1, etag: '"e1"' },
      { partNumber: 2, etag: '"e2"' },
    ])
    expect(getDownload()).toMatchObject({ status: 'completed', stage: null, resultObjectId: plannedKey })
  })

  it('completes a download paused while every file is stored instantly', async () => {
    const { deps, setDownload, getDownload, storageGateway } = await createUploadDeps()
    storageGateway.createMultipartUpload.mockImplementationOnce(async () => {
      setDownload({
        status: 'paused',
        suspensionCreatedAt: '2026-11-30T00:00:05.000Z',
        updatedAt: '2026-11-30T00:00:05.000Z',
      })
      return {
        providerUploadId: '{"objectId":"obj_1","sessionId":null,"instant":true}',
        partCount: 1,
        instant: true,
        resultEtag: '"instant-etag"',
      } as never
    })

    await submitOne(deps, { sizeBytes: 128, partSizeBytes: undefined })

    expect(getDownload()).toMatchObject({ status: 'completed', stage: null })
  })

  it('restarts an ordered storage without a part listing and preserves the empty initial state', async () => {
    const { deps, storageGateway } = await createUploadDeps()
    Object.assign(storageGateway, { uploadMode: 'sequential' })
    const submit = () => submitOne(deps, { uploadModes: ['sequential', 'resume_parts'] })
    const first = await submit()
    const again = await submit()
    expect(storageGateway.abortMultipartUpload).toHaveBeenCalledOnce()
    expect(again.upload.id).toBe(first.upload.id)
    expect((await deps.downloadUploadsRepo!.get(claims.downloadId, first.upload.id))?.completedParts).toEqual([])
  })

  it('rejects paths that would map two different sets of digests to one manifest entry', async () => {
    const { deps, storageGateway } = await createUploadDeps()
    const original = { ...movie, digests: { md5: 'a' } }
    const duplicate = { ...movie, path: './movie.mkv', digests: { md5: 'b' } }
    await expect(
      submitDownloadManifest(deps, SECRET, claims, { downloadId: claims.downloadId, files: [original, duplicate] }),
    ).rejects.toThrow('Duplicate file in upload manifest.')
    expect(storageGateway.createMultipartUpload).not.toHaveBeenCalled()
  })

  it('[spec: cloud-drives/instant] forwards the exact evidence and bounds a 115 proof to this film', async () => {
    const challenge = new DriveProofRequired('range', 0, 99)
    const hit = { instant: true, providerUploadId: 'rapid', resultEtag: 'proof' }
    const create = vi.fn().mockRejectedValueOnce(challenge).mockResolvedValueOnce(hit)
    const { deps, scope, submit, getDownload, storageGateway } = await withDrive('115', {
      rangeProof: true,
      digests: { algorithms: ['sha1', 'prefixSha1'] },
      createMultipartUpload: create,
    })
    const hashes = { sha1: '1'.repeat(40), prefixSha1: '2'.repeat(40) }
    expect(await openDownloadUploadChallenge(deps, SECRET, scope, claims.downloadId)).toEqual({
      algorithms: ['sha1', 'prefixSha1'],
    })
    await expect(submit()).rejects.toThrow('requires file digests')
    await expect(submit(hashes)).rejects.toMatchObject({
      message: 'The drive requires an additional proof for this file.',
      proof: { path: movie.path, key: 'range', start: 0, end: 99 },
    })
    expect(create).toHaveBeenCalledTimes(1)
    const proof = { ...hashes, proof: { key: 'range', sha1: 'a'.repeat(40) } }
    const [result] = await submit(proof)
    expect(create).toHaveBeenLastCalledWith(
      expect.objectContaining({ kind: '115' }),
      expect.objectContaining({ digests: proof, totalBytes: 100, objectKey: plannedKey }),
    )
    expect(result.upload).toMatchObject({ status: 'completed', resultEtag: 'proof', parts: [] })
    expect(storageGateway.presignUploadPart).not.toHaveBeenCalled()
    expect(getDownload().status).toBe('completed')
  })

  it('[spec: cloud-drives/instant] refuses repeated, unrelated and out-of-bounds proof requests', async () => {
    const hashes = { sha1: 'a'.repeat(40) }
    for (const [kind, start, end, proof] of [
      ['115', -1, 2, false],
      ['115', 3, 2, false],
      ['115', 0, 100, false],
      ['115', 1, 2, true],
      ['baidu', 1, 2, false],
    ] as const) {
      const refusal = new DriveProofRequired('bad', start, end)
      const { submit } = await withDrive(kind, {
        rangeProof: kind === '115' ? true : undefined,
        digests: { algorithms: ['sha1'] },
        createMultipartUpload: async () => {
          throw refusal
        },
      })
      await expect(submit({ ...hashes, ...(proof ? { proof: { key: 'key', ...hashes } } : {}) })).rejects.toBe(refusal)
    }
    const { submit } = await withDrive('115', {
      rangeProof: true,
      digests: { algorithms: ['sha1'] },
      createMultipartUpload: async () => {
        throw new DriveProofRequired('single', 0, 0)
      },
    })
    await expect(submit(hashes)).rejects.toBeInstanceOf(ManifestProofRequired)
  })

  it('[spec: cloud-drives/uploads] resumes Baidu from confirmed parts and rejects a manifest for other bytes at the same path', async () => {
    const held = [{ partNumber: 1, etag: '"first"' }]
    const create = vi.fn(async () => ({ providerUploadId: 'opaque', uploadedParts: held }))
    const { deps, scope, submit, storageGateway } = await withDrive('baidu', {
      digests: { algorithms: ['md5', 'partMd5'] },
      createMultipartUpload: create,
      relayPart: vi.fn(),
    })
    const hashes = { md5: 'a'.repeat(32), partMd5: ['1'.repeat(32), '2'.repeat(32)] }
    const [{ upload }] = await submit(hashes)
    expect(upload).toMatchObject({
      status: 'open',
      uploadMode: 'sequential',
      uploadedParts: held,
      parts: [
        {
          partNumber: 2,
          url: `${scope.resourceUrl}/downloads/download-1/uploads/${upload.id}/parts/2`,
          headers: { Authorization: expect.stringMatching(/^Bearer part_v1\./u) },
        },
      ],
    })
    expect(storageGateway.presignUploadPart).not.toHaveBeenCalled()
    const [again] = await submit(hashes)
    expect(again.upload.id).toBe(upload.id)
    expect(again.upload.uploadedParts).toEqual(held)
    expect(create).toHaveBeenCalledTimes(1)
    await expect(submit({ ...hashes, md5: 'b'.repeat(32) })).rejects.toBeInstanceOf(IdempotencyConflictError)
    await expect(submit({ ...hashes, partMd5: [hashes.md5] })).rejects.toBeInstanceOf(IdempotencyConflictError)
    await expect(completeDownloadUpload(deps, SECRET, scope, claims.downloadId, upload.id, held)).rejects.toThrow(
      'not received',
    )
    expect(storageGateway.completeMultipartUpload).not.toHaveBeenCalled()
  })

  it('[spec: cloud-drives/uploads] revokes the old node when the task or destination changes', async () => {
    const { deps, setDownload } = await createUploadDeps()
    const { upload } = await submitOne(deps)
    const renew = () => createDownloadUploadPartGrants(deps, SECRET, claims, claims.downloadId, upload.id, [1])
    for (const assignment of [
      { storageId: 'other', downloaderId: claims.downloaderId },
      { storageId: claims.storageId, downloaderId: 'other' },
    ]) {
      setDownload(assignment)
      await expect(renew()).rejects.toBeInstanceOf(UploadTokenScopeMismatchError)
      await expect(submitOne(deps)).rejects.toBeInstanceOf(UploadTokenScopeMismatchError)
      await expect(openDownloadUploadChallenge(deps, SECRET, claims, claims.downloadId)).rejects.toBeInstanceOf(
        UploadTokenScopeMismatchError,
      )
    }
    setDownload({ downloaderId: claims.downloaderId, status: 'canceled' })
    await expect(renew()).rejects.toThrow('The download or upload session has ended.')
    setDownload({ status: 'running' })
    const clock = vi.spyOn(Date, 'now').mockReturnValue(upload.expiresAt)
    try {
      await expect(renew()).rejects.toThrow('The download or upload session has ended.')
    } finally {
      clock.mockRestore()
    }
  })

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

  it('clears the transfer stage when the last file finishes uploading', async () => {
    const { deps, getDownload } = await createUploadDeps()
    const created = await submitOne(deps)

    await completeDownloadUpload(deps, SECRET, claims, 'download-1', created.upload.id, [
      { partNumber: 1, etag: '"e1"' },
      { partNumber: 2, etag: '"e2"' },
    ])

    expect(getDownload()).toMatchObject({ status: 'completed', stage: null })
  })

  it('clears the transfer stage when every file is stored instantly', async () => {
    const { deps, storageGateway, getDownload } = await createUploadDeps()
    storageGateway.createMultipartUpload.mockResolvedValueOnce({
      providerUploadId: '{"objectId":"obj_1","sessionId":null,"instant":true}',
      partCount: 1,
      instant: true,
      resultEtag: '"instant-etag"',
    } as never)

    await submitOne(deps, { sizeBytes: 128, partSizeBytes: undefined })

    expect(getDownload()).toMatchObject({ status: 'completed', stage: null })
  })

  it('clears the transfer stage when a completed upload is reported again', async () => {
    const { deps, getDownload, setDownload } = await createUploadDeps()
    const created = await submitOne(deps)
    const parts = [
      { partNumber: 1, etag: '"e1"' },
      { partNumber: 2, etag: '"e2"' },
    ]
    await completeDownloadUpload(deps, SECRET, claims, 'download-1', created.upload.id, parts)
    setDownload({ status: 'running', stage: 'uploading', resultObjectId: null, completedAt: null })

    await completeDownloadUpload(deps, SECRET, claims, 'download-1', created.upload.id, parts)

    expect(getDownload()).toMatchObject({ status: 'completed', stage: null })
  })

  it('keeps the uploading stage until every file of a download is stored', async () => {
    const { deps, getDownload } = await seasonDownload()
    const entries = await manifest(deps, 'Severance.S01E01.mkv', 'Severance.S01E02.mkv')
    const parts = [{ partNumber: 1, etag: '"e1"' }]

    await completeDownloadUpload(deps, SECRET, claims, 'download-1', entries[0]!.upload.id, parts)
    expect(getDownload()).toMatchObject({ status: 'running', stage: 'uploading' })

    await completeDownloadUpload(deps, SECRET, claims, 'download-1', entries[1]!.upload.id, parts)
    expect(getDownload()).toMatchObject({ status: 'completed', stage: null })
  })

  it('[spec: storages/parts-in-order-restarted] starts a file over at a storage that takes parts only in order when a restarted node reports it again', async () => {
    const { deps, storageGateway } = await createUploadDeps()
    Object.assign(storageGateway, { uploadMode: 'sequential' })
    const first = await submitOne(deps)
    storageGateway.createMultipartUpload.mockResolvedValueOnce({ providerUploadId: 'provider-up-2' })

    const again = await submitOne(deps)

    expect(storageGateway.abortMultipartUpload).toHaveBeenCalledWith(expect.anything(), {
      objectKey: plannedKey,
      providerUploadId: 'provider-up-1',
    })
    expect(again.upload).toMatchObject({ id: first.upload.id, status: 'open', uploadMode: 'sequential' })
    expect(again.upload.parts?.[0]?.partNumber).toBe(1)
    expect(storageGateway.createMultipartUpload).toHaveBeenCalledTimes(2)
    expect((await deps.downloadUploadsRepo!.get('download-1', first.upload.id))?.providerUploadId).toBe('provider-up-2')
  })

  it('[spec: storages/parts-in-order-resumed] goes on from the parts a storage that takes parts only in order already holds', async () => {
    const { deps, storageGateway } = await createUploadDeps()
    const listUploadedParts = vi.fn(async () => [{ partNumber: 1, etag: '"e1"' }])
    Object.assign(storageGateway, { uploadMode: 'sequential', listUploadedParts })
    const modes = ['content_range', 'resumable', 'sequential', 'resume_parts']
    const first = await submitOne(deps, { uploadModes: modes })

    const again = await submitOne(deps, { uploadModes: modes })

    expect(listUploadedParts).toHaveBeenCalledWith(expect.anything(), {
      objectKey: plannedKey,
      providerUploadId: 'provider-up-1',
    })
    expect(storageGateway.abortMultipartUpload).not.toHaveBeenCalled()
    expect(storageGateway.createMultipartUpload).toHaveBeenCalledOnce()
    expect(again.upload).toMatchObject({
      id: first.upload.id,
      uploadMode: 'sequential',
      uploadedParts: [{ partNumber: 1, etag: '"e1"' }],
    })
    expect(again.upload.parts?.[0]?.partNumber).toBe(2)
  })

  it('[spec: storages/parts-in-order-resumed] starts a file over when the storage no longer holds its unfinished upload', async () => {
    const { deps, storageGateway } = await createUploadDeps()
    Object.assign(storageGateway, { uploadMode: 'sequential', listUploadedParts: vi.fn(async () => null) })
    const modes = ['sequential', 'resume_parts']
    await submitOne(deps, { uploadModes: modes })
    storageGateway.createMultipartUpload.mockResolvedValueOnce({ providerUploadId: 'provider-up-2' })

    const again = await submitOne(deps, { uploadModes: modes })

    expect(storageGateway.abortMultipartUpload).toHaveBeenCalledOnce()
    expect(again.upload.uploadedParts).toBeUndefined()
    expect(again.upload.parts?.[0]?.partNumber).toBe(1)
  })

  it('resumes the open session of a storage that takes parts in any order when a node reports a file again', async () => {
    const { deps, storageGateway } = await createUploadDeps()
    const first = await submitOne(deps)
    const again = await submitOne(deps)
    expect(again.upload.id).toBe(first.upload.id)
    expect(storageGateway.createMultipartUpload).toHaveBeenCalledTimes(1)
    expect(storageGateway.abortMultipartUpload).not.toHaveBeenCalled()
  })

  it('opens no upload challenge for a storage that cannot store a file by its content', async () => {
    const { deps } = await createUploadDeps()
    await expect(openDownloadUploadChallenge(deps, SECRET, claims, 'download-1')).resolves.toBeNull()
  })

  it('refuses an upload challenge for a download that already ended', async () => {
    const { deps, setDownload } = await createUploadDeps()
    setDownload({ status: 'failed', updatedAt: '2026-11-30T00:00:05.000Z' })
    await expect(openDownloadUploadChallenge(deps, SECRET, claims, 'download-1')).rejects.toBeInstanceOf(
      ResourceConflictError,
    )
    await expect(openDownloadUploadChallenge(deps, SECRET, claims, 'download-2')).rejects.toBeInstanceOf(
      UploadTokenScopeMismatchError,
    )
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

  it('tells the agent to send the parts one at a time to a storage that takes them only in order', async () => {
    const { deps, storageGateway } = await createUploadDeps()
    Object.assign(storageGateway, { uploadMode: 'sequential' })

    const created = await submitOne(deps)

    expect(created.upload.uploadMode).toBe('sequential')
    expect(created.upload.uploadUrl).toBeUndefined()
    expect(created.upload.parts?.length).toBeGreaterThan(0)
  })

  // [spec: storages/parts-in-order-node-outdated]
  it('tells a node that cannot send parts in order to update before opening any upload on such a storage', async () => {
    const { deps, storageGateway } = await createUploadDeps()
    Object.assign(storageGateway, { uploadMode: 'sequential' })

    await expect(submitOne(deps, { uploadModes: [] })).rejects.toThrow(/update the download node/u)

    expect(storageGateway.createMultipartUpload).not.toHaveBeenCalled()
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

  it('opens a fresh upload for a file whose session a pause canceled, and completes it', async () => {
    const { deps, storageGateway, setDownload, getDownload } = await createUploadDeps()
    const first = await submitOne(deps)
    await cancelDownloadUpload(deps, SECRET, claims, 'download-1', first.upload.id)
    setDownload({ status: 'resuming', suspensionCreatedAt: null })
    storageGateway.createMultipartUpload.mockResolvedValueOnce({ providerUploadId: 'provider-up-2' })

    const again = await submitOne(deps)

    expect(again.upload).toMatchObject({
      id: first.upload.id,
      status: 'open',
      canceledAt: null,
    })
    expect(again.upload.parts?.map((part) => part.partNumber)).toEqual([1, 2])
    const stored = await deps.downloadUploadsRepo!.get('download-1', first.upload.id)
    expect(stored).toMatchObject({ providerUploadId: 'provider-up-2', completedParts: [] })
    expect(storageGateway.createMultipartUpload).toHaveBeenCalledTimes(2)
    expect(storageGateway.abortMultipartUpload).toHaveBeenCalledOnce()
    expect(storageGateway.abortMultipartUpload).toHaveBeenCalledWith(expect.anything(), {
      objectKey: plannedKey,
      providerUploadId: 'provider-up-1',
    })
    await expect(
      createDownloadUploadPartGrants(deps, SECRET, claims, 'download-1', first.upload.id, [2]),
    ).resolves.toMatchObject({ uploadId: first.upload.id })
    expect(getDownload()).toMatchObject({ status: 'running', stage: 'uploading' })

    await completeDownloadUpload(deps, SECRET, claims, 'download-1', again.upload.id, [
      { partNumber: 1, etag: '"e1"' },
      { partNumber: 2, etag: '"e2"' },
    ])

    expect(storageGateway.completeMultipartUpload).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ providerUploadId: 'provider-up-2' }),
    )
    expect(getDownload()).toMatchObject({ status: 'completed', stage: null, resultObjectId: plannedKey })
    expect(published.map((event) => event.name)).toEqual(['download.archived', 'download.completed'])
  })

  it('opens a fresh ordered upload after a pause canceled its session without listing or reusing parts', async () => {
    const { deps, storageGateway, setDownload } = await createUploadDeps()
    const listUploadedParts = vi.fn(async () => [{ partNumber: 1, etag: '"e1"' }])
    Object.assign(storageGateway, { uploadMode: 'sequential', listUploadedParts })
    const modes = ['content_range', 'resumable', 'sequential', 'resume_parts']
    const first = await submitOne(deps, { uploadModes: modes })
    await cancelDownloadUpload(deps, SECRET, claims, 'download-1', first.upload.id)
    setDownload({ status: 'resuming', suspensionCreatedAt: null })
    storageGateway.createMultipartUpload.mockResolvedValueOnce({ providerUploadId: 'provider-up-2' })

    const again = await submitOne(deps, { uploadModes: modes })

    expect(listUploadedParts).not.toHaveBeenCalled()
    expect(storageGateway.abortMultipartUpload).toHaveBeenCalledOnce()
    expect(again.upload).toMatchObject({ id: first.upload.id, status: 'open', uploadMode: 'sequential' })
    expect(again.upload.uploadedParts).toBeUndefined()
    expect(again.upload.parts?.map((part) => part.partNumber)).toEqual([1, 2])
  })

  it('reopens only the canceled episode of a season when its download resumes', async () => {
    const { deps, storageGateway, getDownload, setDownload } = await seasonDownload()
    const [first, second] = await manifest(deps, 'Severance.S01E01.mkv', 'Severance.S01E02.mkv')
    await completeDownloadUpload(deps, SECRET, claims, claims.downloadId, first!.upload.id, [
      { partNumber: 1, etag: '"e1"' },
    ])
    await cancelDownloadUpload(deps, SECRET, claims, claims.downloadId, second!.upload.id)
    setDownload({ status: 'resuming', suspensionCreatedAt: null })
    const createsBefore = storageGateway.createMultipartUpload.mock.calls.length
    storageGateway.createMultipartUpload.mockResolvedValueOnce({ providerUploadId: 'provider-up-2' })

    const [finished, pending] = await manifest(deps, 'Severance.S01E01.mkv', 'Severance.S01E02.mkv')

    expect(finished!.upload).toMatchObject({ id: first!.upload.id, status: 'completed', parts: [] })
    expect(pending!.upload).toMatchObject({ id: second!.upload.id, status: 'open' })
    expect(storageGateway.createMultipartUpload).toHaveBeenCalledTimes(createsBefore + 1)
    expect(storageGateway.createMultipartUpload).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({ objectKey: second!.upload.objectKey }),
    )
    await completeDownloadUpload(deps, SECRET, claims, claims.downloadId, pending!.upload.id, [
      { partNumber: 1, etag: '"e2"' },
    ])
    expect(getDownload().status).toBe('completed')
  })

  it('completes a download when a paused upload session is stored instantly on resume', async () => {
    const { deps, storageGateway, setDownload, getDownload } = await createUploadDeps()
    const first = await submitOne(deps)
    await cancelDownloadUpload(deps, SECRET, claims, 'download-1', first.upload.id)
    setDownload({ status: 'resuming', suspensionCreatedAt: null })
    storageGateway.createMultipartUpload.mockResolvedValueOnce({
      providerUploadId: '{"objectId":"obj_1","sessionId":null,"instant":true}',
      partCount: 1,
      instant: true,
      resultEtag: '"instant-etag"',
    } as never)

    const again = await submitOne(deps)

    expect(again.upload.status).toBe('completed')
    expect(getDownload()).toMatchObject({ status: 'completed', stage: null })
  })

  it('rejects a manifest for other bytes at the path of a canceled upload session', async () => {
    const { deps, storageGateway } = await createUploadDeps()
    const first = await submitOne(deps)
    await cancelDownloadUpload(deps, SECRET, claims, 'download-1', first.upload.id)

    await expect(submitOne(deps, { sizeBytes: 200 })).rejects.toBeInstanceOf(IdempotencyConflictError)

    expect(storageGateway.createMultipartUpload).toHaveBeenCalledTimes(1)
    expect((await deps.downloadUploadsRepo!.get('download-1', first.upload.id))?.status).toBe('canceled')
  })

  it.each([
    'canceled',
    'failed',
    'completed',
  ] as const)('refuses to reopen a canceled upload session for a download that ended as %s', async (status) => {
    const { deps, storageGateway, setDownload } = await createUploadDeps()
    const first = await submitOne(deps)
    await cancelDownloadUpload(deps, SECRET, claims, 'download-1', first.upload.id)
    setDownload({ status })

    await expect(submitOne(deps)).rejects.toBeInstanceOf(ResourceConflictError)

    expect(storageGateway.createMultipartUpload).toHaveBeenCalledTimes(1)
    expect((await deps.downloadUploadsRepo!.get('download-1', first.upload.id))?.status).toBe('canceled')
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

  it('[spec: downloads/tasks/archive/fake-film-refused] fails a fake with both lengths and stores it once an administrator accepts it', async () => {
    const { deps, getDownload, setDownload, storageGateway } = await createUploadDeps()
    Object.assign(deps, {
      mediaSourcesRepo: { findEnabled: async () => null },
      metadataCloud: { baseUrl: () => 'https://tmdb.example.test', providers: async () => ['tmdb'] },
      mediaProvider: {
        details: async () => ({ title: 'Sintel', releaseYear: '2010', aliases: [], runtimeMinutes: 151 }),
      },
    })
    const submit = () =>
      submitDownloadManifest(deps, SECRET, claims, {
        downloadId: 'download-1',
        files: [{ path: 'Sintel.2010.mkv', sizeBytes: 100, fileIdx: 0, durationMs: 1_452_962 }],
      })

    await expect(submit()).rejects.toBeInstanceOf(NoMatchingFilesError)
    expect(storageGateway.createMultipartUpload).not.toHaveBeenCalled()
    expect(getDownload()).toMatchObject({
      status: 'failed',
      error:
        'The video runs 24 minutes, but the film runs 151, so it is probably a fake (/problems/no-matching-files).',
      leftOutFiles: [{ path: 'Sintel.2010.mkv', reason: 'far-shorter-than-film', fileMinutes: 24, filmMinutes: 151 }],
    })

    setDownload({ status: 'running', spec: { ...getDownload().spec, acceptsShortFilm: true } })
    expect(await submit()).toHaveLength(1)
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

  it('opens uploads only for verified tracks, preserving the original source and index [spec: music/get/filing/album-filed]', async () => {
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

  it('opens uploads for matching album tracks in a deluxe multi-disc release and rejects an unmatched manifest [spec: music/get/filing/album-edition-filed]', async () => {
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
    for (const { details, error } of [
      { details: async () => ({ ...album, degraded: true }), error: NoArchivableFilesError },
      { details: async () => ({ ...album, media: [] }), error: NoArchivableFilesError },
      { details: async () => ({ ...album, artist: null }), error: NoArchivableFilesError },
    ]) {
      const { deps, storageGateway } = await albumDownload(details)
      Object.assign(deps, {
        musicLibraryRepo: {
          findAlbum: async () => ({ ...album, albumKey, tracks: [{ title: 'Airbag', discNumber: 1, trackNumber: 1 }] }),
        },
      })
      const submission = manifest(deps, '01 Airbag.flac')
      await expect(submission).rejects.toBeInstanceOf(error)
      await expect(submission).rejects.not.toBeInstanceOf(NoMatchingFilesError)
      expect(storageGateway.createMultipartUpload).not.toHaveBeenCalled()
    }
    const offline = await albumDownload(async () => {
      throw new Error('offline')
    })
    Object.assign(offline.deps, {
      musicLibraryRepo: {
        findAlbum: async () => ({ ...album, albumKey, tracks: [{ title: 'Airbag', discNumber: 1, trackNumber: 1 }] }),
      },
    })
    await expect(manifest(offline.deps, '01 Airbag.flac')).rejects.toBeInstanceOf(MetadataBusyError)
    expect(offline.storageGateway.createMultipartUpload).not.toHaveBeenCalled()
  })

  it('files a single-song release on its AirMeta track whatever its file is called [spec: music/get/filing/song-release-filed]', async () => {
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
  it("files a release downloaded for a song from the release search on that song's track of its AirMeta album [spec: music/playlists/song-filed]", async () => {
    const { deps, setDownload, getDownload } = await albumDownload()
    const recording = vi.fn(async () => ({ album: { mediaKey: albumKey } }))
    Object.assign(deps, { musicDetail: { ...(deps as { musicDetail: object }).musicDetail, recording } })
    setDownload({
      resourceKey: songKey,
      spec: { ...getDownload().spec, sourceType: 'http', title: 'Radiohead - Paranoid Android [FLAC]' },
    })

    expect(await manifest(deps, 'Radiohead - Paranoid Android.flac')).toMatchObject([
      { upload: { objectKey: 'media/Music/Radiohead/OK Computer (1997)/02 - Paranoid Android.flac' } },
    ])
    expect(recording).toHaveBeenCalledWith('mb-6b9ebfb6-2d84-4a10-91c6-9fb2b3e9e1f4')
    setDownload({ status: 'running' })
    recording.mockResolvedValueOnce({ album: null } as never)
    await expect(manifest(deps, 'Radiohead - Paranoid Android.flac')).rejects.toBeInstanceOf(NoArchivableFilesError)
  })

  it('keeps only the requested book and format from a collection [spec: books/requests/get-whole]', async () => {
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
    await expect(manifest(deps, 'Pride and Prejudice by Jane Austen.epub')).rejects.toBeInstanceOf(MetadataBusyError)
    for (let i = 0; i < 2; i++)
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

  it('opens no upload when an ambiguous chapter declares an incomplete book [spec: books/filing/file-names-the-book]', async () => {
    getBook.mockResolvedValue(book)
    const { deps, storageGateway } = await bookDownload('media:audiobook')
    await expect(manifest(deps, 'Chapter 1.mp3', 'Chapter 2 of 3 - The Test.mp3')).rejects.toBeInstanceOf(
      NoMatchingFilesError,
    )
    expect(storageGateway.createMultipartUpload).not.toHaveBeenCalled()
  })

  it('files an audiobook by its tags through the manifest and rejects a gap [spec: books/filing/audiobook-filed-by-tags]', async () => {
    const tags = (trackNumber: number) => ({ album: 'Pride and Prejudice', artist: 'Jane Austen', trackNumber })
    const files = ([first, second]: [number, number]) => [
      { path: 'r/pp_a.mp3', sizeBytes: 100, fileIdx: 0, tags: tags(first) },
      { path: 'r/pp_b.mp3', sizeBytes: 100, fileIdx: 1, tags: tags(second) },
    ]

    getBook.mockResolvedValue(book)
    const filed = await bookDownload('media:audiobook')
    filed.setDownload({ spec: { ...filed.getDownload().spec, title: 'Unknown' } })
    const entries = await submitDownloadManifest(filed.deps, SECRET, claims, {
      downloadId: 'download-1',
      files: files([1, 2]),
    })
    expect(entries.map(({ sourcePath, upload }) => [sourcePath, upload.objectKey])).toEqual([
      ['r/pp_a.mp3', 'media/Audiobooks/Jane Austen/Pride and Prejudice (1813)/Chapter 01.mp3'],
      ['r/pp_b.mp3', 'media/Audiobooks/Jane Austen/Pride and Prejudice (1813)/Chapter 02.mp3'],
    ])

    getBook.mockResolvedValue(book)
    const gap = await bookDownload('media:audiobook')
    gap.setDownload({ spec: { ...gap.getDownload().spec, title: 'Unknown' } })
    await expect(
      submitDownloadManifest(gap.deps, SECRET, claims, {
        downloadId: 'download-1',
        files: files([1, 3]),
      }),
    ).rejects.toBeInstanceOf(NoMatchingFilesError)
    expect(gap.storageGateway.createMultipartUpload).not.toHaveBeenCalled()
    expect(gap.getDownload().leftOutFiles).toEqual([
      { path: 'r/pp_a.mp3', reason: 'chapter-gap' },
      { path: 'r/pp_b.mp3', reason: 'chapter-gap' },
    ])
  })

  it('files a degraded Douban-only audiobook under the author without the mark', async () => {
    getBook.mockResolvedValueOnce({
      title: '1984',
      originalTitle: 'Nineteen Eighty-Four',
      authors: ['[英] 乔治·奥威尔'],
      authorRefs: [{ airmetaId: '01a27d5f-3a1d-7d8d-8dc8-c31638179336', id: null, name: '[英] 乔治·奥威尔' }],
      firstPublishYear: 2010,
      aliases: [],
      degraded: true,
      source: { provider: 'doubanbook', url: 'https://book.douban.com/subject/4820710/' },
    })
    const { deps, setDownload, storageGateway } = await bookDownload('media:audiobook')
    setDownload({ resourceKey: 'airmeta:book:01a27b62-3357-7afc-a8f4-40381b5ded59' })
    const entries = await manifest(deps, '1984 - 乔治·奥威尔.m4b')
    expect(entries.map((entry) => entry.upload.objectKey)).toEqual(['media/Audiobooks/乔治·奥威尔/1984 (2010).m4b'])
    expect(storageGateway.createMultipartUpload).toHaveBeenCalledOnce()
  })

  it('archives a degraded Open Library book while another source has nothing on it', async () => {
    getBook.mockResolvedValueOnce({
      title: 'Hong lou meng',
      authors: ['Tsʻao, Hsüeh-chʻin.', 'Cao xue qin'],
      authorRefs: [{ id: null, name: 'Tsʻao, Hsüeh-chʻin.', names: [{ value: 'Cao Xueqin' }] }],
      firstPublishYear: 1900,
      aliases: [],
      degraded: true,
      degradedSources: ['doubanbook'],
      source: { provider: 'openlibrary', url: 'https://openlibrary.org/works/OL11675949W' },
    })
    const { deps, setDownload, storageGateway } = await bookDownload('media:ebook')
    setDownload({ resourceKey: 'airmeta:book:01a27d5f-3afe-7a2c-bd26-801342ebf47a' })
    const entries = await manifest(deps, 'Hong lou meng - Cao Xueqin.epub')
    expect(entries.map((entry) => entry.upload.objectKey)).toEqual([
      'media/Ebooks/Tsʻao, Hsüeh-chʻin/Hong lou meng - Tsʻao, Hsüeh-chʻin (1900).epub',
    ])
    expect(storageGateway.createMultipartUpload).toHaveBeenCalledOnce()
  })

  it('files the production release of 1984 that names another year than the catalog', async () => {
    getBook.mockResolvedValueOnce({
      title: '1984',
      originalTitle: 'Nineteen Eighty-Four',
      authors: ['[英] 乔治·奥威尔'],
      authorRefs: [
        {
          airmetaId: '01a27d5f-3a1d-7d8d-8dc8-c31638179336',
          id: null,
          name: '[英] 乔治·奥威尔',
          names: [{ value: 'George Orwell', locale: null, primary: true }],
        },
      ],
      firstPublishYear: 2010,
      aliases: [],
      degraded: true,
      source: { provider: 'doubanbook', url: 'https://book.douban.com/subject/4820710/' },
    })
    const { deps, setDownload, getDownload, storageGateway } = await bookDownload('media:ebook')
    setDownload({
      resourceKey: 'airmeta:book:01a27b62-3357-7afc-a8f4-40381b5ded59',
      spec: { ...getDownload().spec, title: 'Nineteen Eighty-Four (1984) by George Orwell EPUB' },
    })
    const entries = await manifest(deps, 'Nineteen Eighty-Four (1984) by George Orwell.epub')
    expect(entries.map((entry) => entry.upload.objectKey)).toEqual([
      'media/Ebooks/乔治·奥威尔/1984 - 乔治·奥威尔 (2010).epub',
    ])
    expect(storageGateway.createMultipartUpload).toHaveBeenCalledOnce()
  })

  it('files the production release of Animal Farm whose folder names several formats', async () => {
    getBook.mockResolvedValueOnce({
      title: 'Animal Farm',
      authors: ['George Orwell'],
      firstPublishYear: 1945,
      aliases: [],
    })
    const { deps, setDownload, getDownload, storageGateway } = await bookDownload('media:ebook')
    const folder = 'George Orwell - Animal Farm [1945] [EPUB-MOBI-PDF]'
    setDownload({
      resourceKey: 'airmeta:book:01a27d5f-3a64-7684-8ed5-3e3d9f8ebb3b',
      spec: { ...getDownload().spec, title: folder },
    })
    const entries = await manifest(
      deps,
      `${folder}/Animal Farm.epub`,
      `${folder}/Animal Farm.mobi`,
      `${folder}/Animal Farm.pdf`,
    )
    expect(entries.map((entry) => entry.upload.objectKey)).toEqual([
      'media/Ebooks/George Orwell/Animal Farm - George Orwell (1945).epub',
      'media/Ebooks/George Orwell/Animal Farm - George Orwell (1945).mobi',
      'media/Ebooks/George Orwell/Animal Farm - George Orwell (1945).pdf',
    ])
    expect(storageGateway.createMultipartUpload).toHaveBeenCalledTimes(3)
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

  async function seasonDownload() {
    const fixture = await createUploadDeps()
    const { deps, setDownload, getDownload } = fixture
    Object.assign(deps, {
      mediaSourcesRepo: { findEnabled: async () => null },
      metadataCloud: { baseUrl: () => 'https://tmdb.example.test', providers: async () => ['tmdb'] },
      mediaProvider: {
        details: async () => ({ title: 'Severance', englishTitle: 'Severance', releaseYear: '2022', aliases: [] }),
      },
    })
    setDownload({ resourceKey: 'tmdb:tv:95396', spec: { ...getDownload().spec, title: 'Severance S01 1080p' } })
    return fixture
  }

  it('[spec: cloud-drives/instant] keeps uploading a season after one instant hit and resumes only the missing episode', async () => {
    const { deps, storageGateway, getDownload } = await seasonDownload()
    const hit = { providerUploadId: 'first', instant: true, resultEtag: '"hit"' }
    storageGateway.createMultipartUpload.mockResolvedValueOnce(hit)
    const episodes = () => manifest(deps, 'Severance.S01E01.mkv', 'Severance.S01E02.mkv')
    const [first, second] = await episodes()
    expect(first.upload.status).toBe('completed')
    expect(second.upload.status).toBe('open')
    expect(getDownload()).toMatchObject({ status: 'running', stage: 'uploading', totalBytes: 200 })
    storageGateway.presignUploadPart.mockClear()
    const [finished, pending] = await episodes()
    expect(finished.upload).toMatchObject({ id: first.upload.id, status: 'completed', parts: [] })
    expect(pending.upload.id).toBe(second.upload.id)
    expect(storageGateway.presignUploadPart).toHaveBeenCalledOnce()
    expect(storageGateway.createMultipartUpload).toHaveBeenCalledTimes(2)
    await completeDownloadUpload(deps, SECRET, claims, claims.downloadId, second.upload.id, [
      { partNumber: 1, etag: '"ok"' },
    ])
    expect(getDownload().status).toBe('completed')
  })

  it('names a season pack result by its first episode whatever order its files finish', async () => {
    const { deps, getDownload } = await seasonDownload()
    const entries = await manifest(deps, 'Severance.S01E01.mkv', 'Severance.S01E02.mkv')
    expect(entries.map((entry) => entry.upload.objectKey)).toEqual([
      'media/Series/Severance (2022) [tmdbid-95396]/Season 01/Severance (2022) - S01E01.mkv',
      'media/Series/Severance (2022) [tmdbid-95396]/Season 01/Severance (2022) - S01E02.mkv',
    ])

    const parts = [{ partNumber: 1, etag: '"e1"' }]
    await completeDownloadUpload(deps, SECRET, claims, 'download-1', entries[1]!.upload.id, parts)
    expect(getDownload().status).not.toBe('completed')
    await completeDownloadUpload(deps, SECRET, claims, 'download-1', entries[0]!.upload.id, parts)

    expect(getDownload().status).toBe('completed')
    expect(getDownload().resultObjectId).toBe(entries[0]!.upload.objectKey)
    expect(getDownload().resultName).toBe(entries[0]!.upload.fileName)
  })

  it('[spec: cloud-drives/parts-follow-hash] announces the part hash state and grants only the first part on a storage that needs it', async () => {
    const { deps, presign } = await withPartHashState()
    const { upload } = await submitOne(deps, { partSizeBytes: 4 })
    expect(upload.partHashState).toBe('sha1')
    expect(upload.parts?.map((part) => part.partNumber)).toEqual([1])
    expect(presign).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ partNumbers: [1] }))
    expect(presign.mock.calls[0]?.[1]).not.toHaveProperty('sha1States')

    const instantFixture = await withPartHashState()
    instantFixture.storageGateway.createMultipartUpload.mockResolvedValueOnce({
      providerUploadId: '{"objectId":"obj_1","sessionId":null,"instant":true}',
      partCount: 1,
      instant: true,
      resultEtag: '"instant-etag"',
    } as never)
    const { upload: instant } = await submitOne(instantFixture.deps, { partSizeBytes: 4 })
    expect(instant).not.toHaveProperty('partHashState')

    const plain = await createUploadDeps()
    const { upload: ordinary } = await submitOne(plain.deps, { partSizeBytes: 4 })
    expect(ordinary).not.toHaveProperty('partHashState')
    expect(ordinary.parts).toHaveLength(10)
  })

  it('[spec: cloud-drives/parts-follow-hash] keeps each hash state with its part when grants are asked out of order', async () => {
    const { deps, presign } = await withPartHashState()
    const { upload } = await submitOne(deps, { partSizeBytes: 4 })
    presign.mockClear()
    const s3 = 'c'.repeat(40)
    const s2 = 'd'.repeat(40)
    const result = await createDownloadUploadPartGrants(
      deps,
      SECRET,
      claims,
      claims.downloadId,
      upload.id,
      [3, 2],
      [s3, s2],
    )
    expect(presign).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ partNumbers: [2, 3], sha1States: [s2, s3] }),
    )
    expect(result.grants.map((grant) => grant.partNumber)).toEqual([2, 3])
  })

  it('[spec: cloud-drives/parts-follow-hash-node-outdated] refuses a part after the first without its hash state and tells the node to update', async () => {
    const { deps, presign } = await withPartHashState()
    const { upload } = await submitOne(deps, { partSizeBytes: 4 })
    presign.mockClear()
    const refused = await createDownloadUploadPartGrants(deps, SECRET, claims, claims.downloadId, upload.id, [2]).catch(
      (error: unknown) => error,
    )
    expect(refused).toBeInstanceOf(ResourceConflictError)
    expect((refused as Error).message).toBe(
      'This download node is too old to upload large files to the Test S3 storage; update the download node and retry the download.',
    )
    expect(presign).not.toHaveBeenCalled()
    const granted = await createDownloadUploadPartGrants(deps, SECRET, claims, claims.downloadId, upload.id, [1])
    expect(granted.grants.map((grant) => grant.partNumber)).toEqual([1])
    expect(presign).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ partNumbers: [1] }))
    expect(presign.mock.calls[0]?.[1]).not.toHaveProperty('sha1States')
  })
})
