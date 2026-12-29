import { ResourceConflictError, ResourceNotFoundError } from '@server/kernel/errors'
import { encryptConnectorPayload } from '@server/modules/platform/domain/connector-credentials'
import type { StoredFileAccess, StoredFileRequest } from '@server/modules/storage'
import { describe, expect, it, vi } from 'vitest'
import type { LibraryDeps as Deps } from './deps'
import { openIndexedFile, openPlaybackSample } from './library-files'

const secret = '0123456789abcdef0123456789abcdef'

describe('playing a file of the media index', () => {
  it('plays a file of the media index from its storage, and says when the index has no such file', async () => {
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
    const createDownloadLink = vi.fn(async () => 'https://cdn.zpan.test/indexed')
    const files = new Map([
      ['file-1', { id: 'file-1', storageId: 'storage-1', objectKey: 'library/Sintel (2010).mp4' }],
    ])
    const deps = {
      mediaFilesRepo: { get: async (id: string) => files.get(id) ?? null },
      storagesRepo: { getEnabled: async () => storage },
      storageGateways: { zpan: { locateUpload: async () => 'library/Sintel (2010).mp4', createDownloadLink } },
    } as unknown as Deps
    expect(await openIndexedFile(deps, secret, { fileId: 'file-1', method: 'GET' })).toEqual({
      kind: 'redirect',
      location: 'https://cdn.zpan.test/indexed',
    })
    expect(createDownloadLink).toHaveBeenCalledWith(expect.anything(), {
      objectKey: 'library/Sintel (2010).mp4',
      expiresInSeconds: 3600,
    })
    await expect(openIndexedFile(deps, secret, { fileId: 'missing', method: 'GET' })).rejects.toBeInstanceOf(
      ResourceNotFoundError,
    )
  })

  it("answers a player's next range requests of a file without asking its storage again [spec: stremio/cached-stream-reread]", async () => {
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
    const getEnabled = vi.fn(async () => storage)
    const locateUpload = vi.fn(async (_config: unknown, key: string) => (key === 'gone.mp4' ? null : key))
    const createDownloadLink = vi.fn(async () => 'https://cdn.zpan.test/indexed')
    const entries = new Map<string, StoredFileAccess>()
    const ttls: number[] = []
    const files = new Map([
      ['file-1', { id: 'file-1', storageId: 'storage-1', objectKey: 'library/Sintel (2010).mp4' }],
      ['file-2', { id: 'file-2', storageId: 'storage-1', objectKey: 'gone.mp4' }],
    ])
    const deps = {
      mediaFilesRepo: { get: async (id: string) => files.get(id) ?? null },
      storagesRepo: { getEnabled },
      storageGateways: { zpan: { locateUpload, createDownloadLink } },
      storedFileAccessCache: {
        get: async (key: string) => entries.get(key) ?? null,
        put: async (key: string, access: StoredFileAccess, ttlSeconds: number) => {
          entries.set(key, access)
          ttls.push(ttlSeconds)
        },
      },
    } as unknown as Deps
    for (const range of ['bytes=0-', 'bytes=1000-', 'bytes=200-']) {
      expect(await openIndexedFile(deps, secret, { fileId: 'file-1', range, method: 'GET' })).toEqual({
        kind: 'redirect',
        location: 'https://cdn.zpan.test/indexed',
      })
    }
    expect(getEnabled).toHaveBeenCalledTimes(1)
    expect(locateUpload).toHaveBeenCalledTimes(1)
    expect(createDownloadLink).toHaveBeenCalledTimes(1)
    expect(ttls).toEqual([600])

    for (let attempt = 0; attempt < 2; attempt++) {
      await expect(openIndexedFile(deps, secret, { fileId: 'file-2', method: 'GET' })).rejects.toMatchObject({
        reason: 'file-not-found',
      })
    }
    expect(locateUpload).toHaveBeenCalledTimes(3)
    expect(entries.size).toBe(1)
  })
})

describe('[spec: cloud-drives/playback-line-sample] a sample to time a playback line with', () => {
  const url = 'https://dl.example.test/film.mkv'
  const harness = (request: StoredFileRequest) => {
    const fetchFile = vi.fn(async () => new Response('film', { status: 206 }))
    const deps = {
      mediaFilesRepo: {
        largestIn: async (id: string) => (id === 'drive' ? { objectKey: 'film.mkv' } : null),
      },
      storedFileAccessCache: { get: async () => ({ kind: request.hls ? 'hls' : 'proxy', request }) },
      storedFileProxy: { fetch: fetchFile },
    } as unknown as Deps
    return { deps, fetchFile }
  }

  it('reads the start of the largest file along the line asked for', async () => {
    const { deps, fetchFile } = harness({ url, headers: {} })
    const sample = await openPlaybackSample(deps, secret, { storageId: 'drive', route: 'apac-se' })
    expect(sample.kind).toBe('proxied')
    expect(fetchFile).toHaveBeenCalledExactlyOnceWith(
      { url, headers: {}, relay: 'apac-se' },
      { method: 'GET', range: 'bytes=0-33554431' },
    )
  })

  it('says why there is nothing to time', async () => {
    const { deps, fetchFile } = harness({ url, headers: {}, hls: { domains: [] } })
    await expect(openPlaybackSample(deps, secret, { storageId: 'empty', route: 'airtrove' })).rejects.toBeInstanceOf(
      ResourceNotFoundError,
    )
    fetchFile.mockResolvedValueOnce(new Response('#EXTM3U'))
    await expect(openPlaybackSample(deps, secret, { storageId: 'drive', route: 'airtrove' })).rejects.toBeInstanceOf(
      ResourceConflictError,
    )
  })
})
