import { decryptConnectorPayload, encryptConnectorPayload } from '@server/modules/platform'
import { SESSION_DRIVE_KINDS, type SessionDriveKind } from '@shared/types/storage'
import { describe, expect, it, vi } from 'vitest'
import { DriveProofRequired, type StorageConfig } from '../../ports'
import { type DriveClient, type DriveEntry, DriveError } from './client'
import { createDriveGateway } from './gateway'
import { checkPage, driveCall, driveContext, entries, folderId, listedFile, named, splitKey } from './tree'
import type { DriveUploader, DriveUploadInput } from './upload'

const secret = 'test-sealing-secret-of-at-least-32-characters'
const MB = 1024 * 1024
const digests = {
  md5: 'f'.repeat(32),
  sha1: 'a'.repeat(40),
  sha256: 'b'.repeat(64),
  gcid: 'c'.repeat(40),
  cid: 'd'.repeat(40),
  prefixMd5: 'e'.repeat(32),
  prefixSha1: '7'.repeat(40),
  partMd5: ['9'.repeat(32)],
  partSizeBytes: 4 * MB,
}
const key = 'Media/Movies/Video.mkv'
const input = { objectKey: key, fileName: 'Video.mkv', totalBytes: 100, partSizeBytes: MB, digests }
const parts = [{ partNumber: 1, etag: 'etag' }]
const file: DriveEntry = { id: 'video', name: 'Video.mkv', sizeBytes: 100, folder: false, revision: 'rev1' }
const folder: DriveEntry = { id: 'library', name: 'Media', folder: true, sizeBytes: 0 }

function setup(kind: SessionDriveKind = 'quark') {
  const config: StorageConfig = {
    kind,
    bucket: 'disk',
    region: 'auto',
    endpoint: '',
    prefix: 'Media',
    options: { forcePathStyle: true },
    credentials: { driveSession: 'account credentials' },
    uploadState: {
      storageId: 'drive1',
      seal: (value) => encryptConnectorPayload(secret, value),
      open: (value) => decryptConnectorPayload(secret, value),
    },
  }
  const children: Record<string, DriveEntry[]> = { root: [], page: [folder], library: [], movies: [] }
  const list = vi.fn(async (parent: string, cursor: string | null) =>
    parent === 'root' && cursor === null
      ? { items: [], next: 'more' }
      : { items: children[cursor === 'more' ? 'page' : parent], next: null },
  )
  const createFolder = vi.fn(async (parent: string, name: string) => {
    children[parent].push({ id: 'movies', name, folder: true, sizeBytes: 0 })
    return 'movies'
  })
  const download = vi.fn(async () => ({ url: 'https://files.example/1', headers: { Cookie: 'account credentials' } }))
  const api: DriveClient = { rootId: 'root', list, createFolder, download, rename: vi.fn(), openShare: vi.fn() }
  const start = vi.fn(
    async (_input: DriveUploadInput): ReturnType<DriveUploader['start']> => ({ state: { token: 'upload secret' } }),
  )
  const grants = vi.fn<NonNullable<DriveUploader['grants']>>(async (state, numbers) => {
    expect(state).toEqual({ token: 'upload secret' })
    return numbers.map((partNumber) => ({
      partNumber,
      url: `https://upload.example/${partNumber}`,
      method: 'PUT',
      expiresAt: 99999,
    }))
  })
  const complete = vi.fn(async () => {
    children.movies.push(file)
    return null
  })
  const sendPart = vi.fn(async () => 'abc')
  const abort = vi.fn()
  const gateway = createDriveGateway(
    kind,
    () => api,
    () => ({ start, grants, complete, abort, sendPart }),
  )
  return { config, api, list, createFolder, children, gateway, start, grants, complete, abort, sendPart, download }
}

describe('cloud drive storage', () => {
  it.each(
    SESSION_DRIVE_KINDS,
  )('[spec: cloud-drives/uploads] writes %s at its full path, keeping the upload state private', async (kind) => {
    const { config, children, gateway, start, complete, grants, sendPart, abort } = setup(kind)
    const partSizeBytes = gateway.digests?.partSizeBytes ?? MB
    const request = { ...input, digests: { ...digests, partSizeBytes } }
    const result = await gateway.createMultipartUpload(config, request)
    expect(result).toMatchObject({ partSizeBytes })
    expect(result.instant).toBeUndefined()
    expect(JSON.stringify(result)).not.toContain('secret')
    expect(start).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'Video.mkv',
        parentId: 'movies',
        hashes: request.digests,
        partSizeBytes,
        totalBytes: 100,
      }),
    )
    const part = {
      ...request,
      partNumber: 1,
      partSizeBytes,
      expiresInSeconds: 60,
      providerUploadId: result.providerUploadId,
    }
    if (kind === 'baidu') {
      const body = new ReadableStream<Uint8Array>()
      await expect(gateway.relayPart?.(config, { ...part, size: 100, body })).resolves.toBe('abc')
      expect(sendPart).toHaveBeenCalledWith({ token: 'upload secret' }, 1, body, 100)
      await expect(gateway.presignUploadPart(config, part)).rejects.toMatchObject({ reason: 'invalid' })
      expect(grants).not.toHaveBeenCalled()
    } else {
      expect(gateway.relayPart).toBeUndefined()
      await expect(gateway.presignUploadPart(config, part)).resolves.toEqual({
        partNumber: 1,
        url: 'https://upload.example/1',
        method: 'PUT',
        expiresAt: 99999,
      })
      expect(sendPart).not.toHaveBeenCalled()
    }
    expect(await gateway.locateUpload(config, key)).toBeNull()
    await expect(gateway.completeMultipartUpload(config, { ...part, parts })).resolves.toEqual({ etag: 'rev1' })
    expect(complete).toHaveBeenCalledWith({ token: 'upload secret' }, parts)
    expect(await gateway.locateUpload(config, key)).toBe(key)
    expect(await gateway.createDownloadRequest?.(config, { objectKey: key })).toEqual({
      url: 'https://files.example/1',
      headers: { Cookie: 'account credentials' },
    })
    await expect(gateway.createMultipartUpload(config, request)).rejects.toMatchObject({ reason: 'conflict' })
    expect(start).toHaveBeenCalledTimes(1)
    children.movies = []
    await gateway.abortMultipartUpload(config, part)
    expect(abort).toHaveBeenCalledWith({ token: 'upload secret' })
  })
  it.each(
    SESSION_DRIVE_KINDS,
  )('[spec: cloud-drives/instant] confirms a hit only once %s lists the saved file', async (kind) => {
    const { config, gateway, start, children, grants, complete } = setup(kind)
    const request = { ...input, digests: { ...digests, partSizeBytes: gateway.digests?.partSizeBytes ?? MB } }
    start.mockResolvedValueOnce({ state: null, instant: true })
    await expect(gateway.createMultipartUpload(config, request)).rejects.toMatchObject({ reason: 'pending' })
    start.mockImplementationOnce(async () => {
      children.movies.push(file)
      return { state: null, instant: true }
    })
    expect(await gateway.createMultipartUpload(config, request)).toEqual({
      providerUploadId: file.id,
      instant: true,
      resultEtag: 'rev1',
    })
    expect(grants).not.toHaveBeenCalled()
    expect(complete).not.toHaveBeenCalled()
  })
  it('walks folders across pages, refuses missing and unsafe files, and never swallows failed listings', async () => {
    const { api, gateway, config, list, children, download } = setup()
    await gateway.probe(config)
    expect(list).toHaveBeenCalledWith('root', null)
    expect(await gateway.listFolders?.(config, { parent: '/' })).toEqual([{ name: 'Media', locator: 'Media' }])
    await expect(gateway.listFolders?.(config, { parent: 'unknown' })).rejects.toMatchObject({ reason: 'invalid' })
    expect(await gateway.listFiles(config, { path: 'missing', cursor: null })).toEqual({ files: [], cursor: null })
    children.library = [{ ...file, revision: undefined }]
    expect(await gateway.listFiles(config, { path: '', cursor: null })).toMatchObject({
      files: [{ name: file.name, sizeBytes: 100, key: 'Media/Video.mkv', objectId: 'video' }],
      cursor: null,
    })
    await expect(gateway.createDownloadRequest?.(config, { objectKey: key })).rejects.toMatchObject({
      reason: 'invalid',
    })
    await expect(folderId(api, 'Media/Video.mkv')).rejects.toMatchObject({ reason: 'conflict' })
    download.mockResolvedValueOnce({ url: 'http://untrusted/', headers: { Cookie: 'secret' } })
    await expect(gateway.createDownloadRequest?.(config, { objectKey: 'Media/Video.mkv' })).rejects.toMatchObject({
      reason: 'invalid',
    })
    list.mockRejectedValueOnce(new Error('token leaked'))
    await expect(gateway.probe(config)).rejects.toMatchObject({
      reason: 'unavailable',
      message: 'The drive did not respond.',
    })
    list.mockResolvedValue({ items: [], next: 'repeated' })
    await expect(entries(api, 'root')).rejects.toMatchObject({ reason: 'invalid' })
    for (const path of ['.', '..', 'a//b', 'a/../b', 'a\\b', 'x\ny', '']) expect(() => splitKey(path)).toThrow()
    expect(() => checkPage({ items: [{ ...file, id: '' }], next: null })).toThrow()
    expect(() => named([file, file], file.name)).toThrow()
    await expect(
      listedFile({ ...api, list: async () => ({ items: [file], next: null }) }, 'folder', file.name, 101),
    ).rejects.toMatchObject({ reason: 'conflict' })
  })
  it('resolves a concurrently created directory only when it is the expected folder', async () => {
    const { api, createFolder, children } = setup()
    createFolder.mockImplementationOnce(async () => {
      children.library = [folder]
      throw new DriveError('conflict')
    })
    expect(await folderId(api, 'Media/Media', true)).toBe(folder.id)
    createFolder.mockRejectedValueOnce(new DriveError('conflict'))
    await expect(folderId(api, 'Media/Movies', true)).rejects.toMatchObject({ reason: 'conflict' })
    createFolder.mockRejectedValueOnce(new DriveError('authorization'))
    await expect(folderId(api, 'Media/Movies', true)).rejects.toMatchObject({ reason: 'authorization' })
    createFolder.mockResolvedValueOnce(' ')
    await expect(folderId(api, 'Media/Movies', true)).rejects.toMatchObject({ reason: 'invalid' })
  })
  it('requires the requested hashes and valid part data, and binds upload state to its storage and path', async () => {
    const { config, gateway, grants, complete, start } = setup()
    for (const hashes of [undefined, { md5: 'abc' }, { sha1: 'abc' }])
      await expect(gateway.createMultipartUpload(config, { ...input, digests: hashes })).rejects.toMatchObject({
        reason: 'invalid',
      })
    await expect(gateway.createMultipartUpload({ ...config, uploadState: undefined }, input)).rejects.toMatchObject({
      reason: 'invalid',
    })
    const baidu = setup('baidu')
    await expect(
      baidu.gateway.createMultipartUpload(baidu.config, { ...input, totalBytes: 4 * MB + 1 }),
    ).rejects.toMatchObject({ reason: 'invalid' })
    start.mockResolvedValueOnce({ state: {}, partSizeBytes: 0 })
    await expect(gateway.createMultipartUpload(config, input)).rejects.toMatchObject({ reason: 'invalid' })
    const ref = await gateway.createMultipartUpload(config, { ...input, totalBytes: 2 * MB })
    const part = { ...input, ...ref, partNumber: 1, expiresInSeconds: 60 }
    await expect(gateway.abortMultipartUpload(config, { ...part, objectKey: 'other' })).rejects.toMatchObject({
      reason: 'invalid',
    })
    await expect(gateway.abortMultipartUpload({ ...config, kind: 'uc' }, part)).rejects.toMatchObject({
      reason: 'invalid',
    })
    grants.mockResolvedValueOnce([])
    await expect(gateway.presignUploadPart(config, part)).rejects.toMatchObject({ reason: 'invalid' })
    await expect(gateway.completeMultipartUpload(config, { ...part, parts })).rejects.toMatchObject({
      reason: 'invalid',
    })
    await expect(
      gateway.completeMultipartUpload(config, { ...part, parts: [...parts, ...parts] }),
    ).rejects.toMatchObject({ reason: 'invalid' })
    expect(complete).not.toHaveBeenCalled()
  })
  it('retains provider challenges and never follows credentialed redirects', async () => {
    const proof = new DriveProofRequired('id', 0, 1)
    await expect(
      driveCall(async () => {
        throw proof
      }),
    ).rejects.toBe(proof)
    const request = vi.fn(async () => new Response())
    const { config } = setup()
    const context = driveContext(config, request)
    await context.fetch('https://drive.test', { redirect: 'follow' })
    expect(request).toHaveBeenCalledWith('https://drive.test', expect.objectContaining({ redirect: 'manual' }))
    await context.fetch('https://drive.test', { redirect: 'manual' })
    expect(request).toHaveBeenCalledWith('https://drive.test', expect.objectContaining({ redirect: 'manual' }))
  })
})
