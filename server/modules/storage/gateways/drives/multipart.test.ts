import { decryptConnectorPayload, encryptConnectorPayload } from '@server/modules/platform'
import { SESSION_DRIVE_KINDS, type SessionDriveKind } from '@shared/types/storage'
import { describe, expect, it, vi } from 'vitest'
import type { DigestRequest, StorageGateway } from '../../ports'
import { DriveProofRequired, type StorageConfig } from '../../ports'
import { storageGateways } from '../storages'
import type { DriveContext, DriveFiles } from './client'
import { type DriveClient, type DriveEntry, DriveError } from './client'
import { abortUpload, beginUpload, finishUpload, relayPart, signPart, signParts } from './multipart'
import {
  checkPage,
  download,
  driveCall,
  driveContext,
  entries,
  folderId,
  listedFile,
  listFiles,
  listFolders,
  locateUpload,
  named,
  probe,
  splitKey,
} from './tree'
import type { DriveReceipt, DriveUploader, DriveUploadInput, UploadFactory } from './upload'

const secret = 'test-sealing-secret-of-at-least-32-characters'
const MB = 1024 * 1024
const digests = {
  md5: 'f'.repeat(32),
  sha1: 'a'.repeat(40),
  sha256: 'b'.repeat(64),
  gcid: 'c'.repeat(40),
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

function testAdapter({
  client,
  uploader,
  digests,
  relay,
  uploadMode,
}: {
  client: (context: DriveContext) => DriveFiles
  uploader: UploadFactory
  digests: DigestRequest
  relay?: boolean
  uploadMode?: 'sequential'
}) {
  const parts = signParts(uploader)
  return {
    digests,
    uploadMode,
    relayPart: relay ? relayPart(uploader) : undefined,
    probe: probe(client),
    listFolders: listFolders(client),
    listFiles: listFiles(client),
    locateUpload: locateUpload(client),
    createDownloadRequest: download(client),
    createMultipartUpload: beginUpload(client, uploader, digests),
    presignUploadPart: signPart(parts),
    presignUploadParts: parts,
    completeMultipartUpload: finishUpload(client, uploader),
    abortMultipartUpload: abortUpload(uploader),
  } satisfies StorageGateway
}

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
  const complete = vi.fn(async (): Promise<DriveReceipt> => {
    children.movies.push(file)
    return {}
  })
  const sendPart = vi.fn(async () => 'abc')
  const abort = vi.fn()
  const gateway = testAdapter({
    client: () => api,
    uploader: () => ({ start, grants: kind === 'baidu' ? undefined : grants, complete, abort, sendPart }),
    digests: storageGateways[kind].digests!,
    relay: storageGateways[kind].relayPart ? true : undefined,
    uploadMode: storageGateways[kind].uploadMode === 'sequential' ? 'sequential' : undefined,
  })
  return { config, api, list, createFolder, children, gateway, start, grants, complete, abort, sendPart, download }
}

describe('cloud drive storage', () => {
  it.each(
    SESSION_DRIVE_KINDS,
  )('[spec: cloud-drives/uploads] writes %s at its full path, keeping the upload state private', async (kind) => {
    const { config, children, gateway, start, complete, grants, sendPart, abort } = setup(kind)
    expect(gateway.uploadMode).toBe(
      ['115', 'baidu', 'mobile', 'guangya', 'quark'].includes(kind) ? 'sequential' : undefined,
    )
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
    vi.useFakeTimers()
    try {
      const missing = expect(gateway.createMultipartUpload(config, request)).rejects.toMatchObject({
        reason: 'pending',
      })
      await vi.advanceTimersByTimeAsync(2500)
      await missing
      expect(start).toHaveBeenCalledTimes(1)
    } finally {
      vi.useRealTimers()
    }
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
  it('[spec: cloud-drives/instant] checks the listing again without resubmitting a successful upload', async () => {
    const { config, gateway, start, list } = setup()
    start.mockImplementationOnce(async () => {
      list.mockResolvedValueOnce({ items: [], next: null }).mockResolvedValueOnce({ items: [file], next: null })
      return { state: null, instant: true, resultEtag: 'proof' }
    })
    vi.useFakeTimers()
    try {
      const created = gateway.createMultipartUpload(config, input)
      await vi.advanceTimersByTimeAsync(250)
      expect(await created).toEqual({ providerUploadId: file.id, instant: true, resultEtag: 'proof' })
      expect(start).toHaveBeenCalledTimes(1)
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
    for (const failure of [new Error('private'), new DriveError('authorization')]) {
      start.mockImplementationOnce(async () => {
        list.mockRejectedValueOnce(failure)
        return { state: null, instant: true }
      })
      await expect(gateway.createMultipartUpload(config, input)).rejects.toMatchObject({
        reason: failure instanceof DriveError ? 'authorization' : 'unavailable',
      })
    }
  })

  it('[spec: cloud-drives/uploads] binds grants to the original part layout and rejects malformed batches', async () => {
    const { config, gateway, start, grants, complete, children } = setup()
    const request = { ...input, totalBytes: 3 * MB, partSizeBytes: 4096 }
    const result = await gateway.createMultipartUpload(config, request)
    expect(start).toHaveBeenCalledWith(expect.objectContaining({ partSizeBytes: MB }))
    const batch = {
      ...request,
      providerUploadId: result.providerUploadId,
      partSizeBytes: MB,
      expiresInSeconds: 60,
      partNumbers: [1, 2, 3],
    }
    for (const patch of [
      { partSizeBytes: 2 * MB },
      { totalBytes: 2 * MB },
      { partNumbers: [1, 1] },
      { partNumbers: [1, 0] },
      { partNumbers: [1, 4] },
      { partNumbers: [1, 1.5] },
    ]) {
      await expect(gateway.presignUploadParts?.(config, { ...batch, ...patch })).rejects.toMatchObject({
        reason: 'invalid',
      })
    }
    expect(grants).not.toHaveBeenCalled()
    const authorized = await gateway.presignUploadParts?.(config, batch)
    expect(authorized?.map((part) => part.partNumber)).toEqual([1, 2, 3])
    const grant = authorized![0]
    for (const parts of [[grant, grant], [{ ...grant, partNumber: 3 }], [{ ...grant, url: 'http://files.test' }]]) {
      grants.mockResolvedValueOnce(parts)
      await expect(gateway.presignUploadPart(config, { ...batch, partNumber: 1 })).rejects.toMatchObject({
        reason: 'invalid',
      })
    }
    const sorted = [1, 2, 3].map((partNumber) => ({ partNumber, etag: `etag${partNumber}` }))
    await expect(
      gateway.completeMultipartUpload(config, {
        ...batch,
        parts: [...sorted.slice(0, 2), { partNumber: 3, etag: ' ' }],
      }),
    ).rejects.toMatchObject({ reason: 'invalid' })
    expect(complete).not.toHaveBeenCalled()
    complete.mockImplementationOnce(async () => {
      children.movies.push({ ...file, sizeBytes: request.totalBytes })
      return {}
    })
    const resultTag = await gateway.completeMultipartUpload(config, {
      ...batch,
      parts: [sorted[2], sorted[0], sorted[1]],
    })
    expect(resultTag).toEqual({ etag: file.revision })
    expect(complete).toHaveBeenCalledWith({ token: 'upload secret' }, sorted)
  })

  it('[spec: cloud-drives/parts-follow-hash] hands each part its own hash state with the sealed upload part size', async () => {
    const { config, gateway, grants } = setup('uc')
    const request = { ...input, totalBytes: 3 * MB }
    const created = await gateway.createMultipartUpload(config, request)
    const s3 = 'c'.repeat(40)
    const s2 = 'd'.repeat(40)
    const result = await gateway.presignUploadParts?.(config, {
      ...request,
      providerUploadId: created.providerUploadId,
      partSizeBytes: MB,
      expiresInSeconds: 60,
      partNumbers: [3, 2],
      sha1States: [s3, s2],
    })
    expect(grants).toHaveBeenCalledWith({ token: 'upload secret' }, [3, 2], {
      partSizeBytes: MB,
      sha1States: [s3, s2],
    })
    expect(result?.map((part) => part.partNumber)).toEqual([3, 2])
  })

  it('refuses invalid, mismatched or unbound provider sessions and tolerates providers without remote abort', async () => {
    const { config, api, start, gateway, abort, complete } = setup()
    const ref = await gateway.createMultipartUpload(config, input)
    const part = { ...input, ...ref }
    for (const uploadState of [
      { ...config.uploadState!, storageId: 'another' },
      { ...config.uploadState!, open: async () => ({}) },
    ]) {
      await expect(gateway.abortMultipartUpload({ ...config, uploadState }, part)).rejects.toMatchObject({
        reason: 'invalid',
      })
    }
    expect(abort).not.toHaveBeenCalled()
    const simple = testAdapter({
      client: () => ({ rootId: api.rootId, list: api.list, createFolder: api.createFolder, download: api.download }),
      uploader: () => ({ start, complete }),
      digests: gateway.digests!,
    })
    expect(simple).not.toHaveProperty('transferShare')
    await expect(simple.abortMultipartUpload(config, part)).resolves.toBeUndefined()
    await expect(
      simple.presignUploadPart(config, { ...part, partNumber: 1, expiresInSeconds: 10 }),
    ).rejects.toMatchObject({ reason: 'invalid' })
    const baidu = setup('baidu')
    const noRelay = testAdapter({
      client: () => baidu.api,
      uploader: () => ({ start, complete }),
      relay: true,
      uploadMode: 'sequential',
      digests: baidu.gateway.digests!,
    })
    await expect(
      noRelay.createMultipartUpload(baidu.config, { ...input, digests: { ...digests, partSizeBytes: MB } }),
    ).rejects.toMatchObject({ reason: 'invalid' })
    start.mockResolvedValueOnce({ state: {}, partSizeBytes: MB })
    await expect(noRelay.createMultipartUpload(baidu.config, input)).rejects.toMatchObject({ reason: 'invalid' })
    const held = [{ partNumber: 1, etag: 'md5' }]
    start.mockResolvedValueOnce({ state: {}, uploadedParts: held })
    const partial = await noRelay.createMultipartUpload(baidu.config, input)
    expect(partial.uploadedParts).toEqual(held)
    await expect(
      noRelay.relayPart?.(baidu.config, { ...input, ...partial, partNumber: 1, body: new ReadableStream(), size: 100 }),
    ).rejects.toMatchObject({ reason: 'invalid' })
  })
  it('walks folders across pages, refuses missing and unsafe files, and never swallows failed listings', async () => {
    const { api, gateway, config, list, children, download } = setup()
    await gateway.probe(config)
    expect(list).toHaveBeenCalledWith('root', null)
    children.page.push(file)
    expect(await gateway.listFolders?.(config, { parent: '/' })).toEqual([{ name: 'Media', locator: 'Media' }])
    children.page.pop()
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
      baidu.gateway.createMultipartUpload(baidu.config, { ...input, digests: { ...digests, partMd5: undefined } }),
    ).rejects.toMatchObject({ reason: 'invalid' })
    await expect(
      baidu.gateway.createMultipartUpload(baidu.config, { ...input, totalBytes: 4 * MB + 1 }),
    ).rejects.toMatchObject({ reason: 'invalid' })
    start.mockResolvedValueOnce({ state: {}, partSizeBytes: 0 })
    await expect(gateway.createMultipartUpload(config, input)).rejects.toMatchObject({ reason: 'invalid' })
    const ref = await gateway.createMultipartUpload(config, { ...input, totalBytes: 2 * MB })
    const part = { ...input, ...ref, totalBytes: 2 * MB, partNumber: 1, expiresInSeconds: 60 }
    await expect(gateway.abortMultipartUpload(config, { ...part, objectKey: 'other' })).rejects.toMatchObject({
      reason: 'invalid',
    })
    await expect(gateway.abortMultipartUpload({ ...config, kind: '115' }, part)).rejects.toMatchObject({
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
    expect(proof.message).toBe('The drive requires an additional file proof.')
    await expect(
      driveCall(async () => {
        throw proof
      }),
    ).rejects.toBe(proof)
    const request = vi.fn(async () => new Response())
    const { config } = setup()
    vi.stubGlobal('fetch', request)
    try {
      const gateway = testAdapter({
        digests: { algorithms: ['md5'] },
        client: (context) => ({
          ...setup().api,
          list: async () => {
            await context.fetch('https://drive.test/folders')
            return { items: [], next: null }
          },
        }),
        uploader: vi.fn(),
      })
      await gateway.probe(config)
      expect(request).toHaveBeenCalledWith(
        'https://drive.test/folders',
        expect.objectContaining({ redirect: 'manual' }),
      )
    } finally {
      vi.unstubAllGlobals()
    }
    const context = driveContext(config, request)
    await context.fetch('https://drive.test', { redirect: 'follow' })
    expect(request).toHaveBeenCalledWith('https://drive.test', expect.objectContaining({ redirect: 'manual' }))
    await context.fetch('https://drive.test', { redirect: 'manual' })
    expect(request).toHaveBeenCalledWith('https://drive.test', expect.objectContaining({ redirect: 'manual' }))
  })
})

describe('matching the provider receipt to the directory [spec: cloud-drives/instant, cloud-drives/uploads]', () => {
  it.each([
    'md5',
    'sha1',
    'sha256',
    'gcid',
  ] as const)('checks the %s of the listed object on both upload paths', async (algorithm) => {
    const { config, gateway, start, children, complete } = setup()
    const digest = { algorithm, value: digests[algorithm].toUpperCase() }
    const receipt = { fileId: file.id, resultEtag: 'upload-receipt' }
    for (const [id, value] of [
      ['other', digest.value],
      [file.id, 'bad'],
      [file.id, digest.value],
    ]) {
      for (const instant of [true, false]) {
        children.movies = []
        const finish = () => children.movies.push({ ...file, id, digest: { algorithm, value } })
        if (instant)
          start.mockImplementationOnce(async () => {
            finish()
            return { ...receipt, state: null, instant: true }
          })
        else
          complete.mockImplementationOnce(async () => {
            finish()
            return receipt
          })
        const created = gateway.createMultipartUpload(config, input)
        const result = instant
          ? created
          : gateway.completeMultipartUpload(config, { ...input, ...(await created), parts })
        if (id !== file.id || value !== digest.value) await expect(result).rejects.toMatchObject({ reason: 'conflict' })
        else
          await expect(result).resolves.toMatchObject(
            instant ? { providerUploadId: file.id, resultEtag: receipt.resultEtag } : { etag: receipt.resultEtag },
          )
      }
    }
  })
  it('[spec: cloud-drives/guangya-md5-reuse] starts a Guangya upload from an md5 alone and checks the gcid a node also reported', async () => {
    const { config, gateway, start, complete, children } = setup('guangya')
    const listed = { ...file, digest: { algorithm: 'gcid' as const, value: 'd'.repeat(40) } }
    start.mockImplementationOnce(async () => {
      children.movies.push(listed)
      return { state: null, instant: true }
    })
    const { md5, gcid } = digests
    expect(await gateway.createMultipartUpload(config, { ...input, digests: { md5 } })).toMatchObject({ instant: true })

    children.movies = []
    const { providerUploadId } = await gateway.createMultipartUpload(config, { ...input, digests: { md5, gcid } })
    complete.mockImplementationOnce(async () => {
      children.movies.push(listed)
      return {}
    })
    await expect(gateway.completeMultipartUpload(config, { ...input, providerUploadId, parts })).rejects.toMatchObject({
      reason: 'conflict',
    })
    await expect(gateway.createMultipartUpload(config, { ...input, digests: { gcid } })).rejects.toMatchObject({
      reason: 'invalid',
    })
  })
  it('does not confuse an unrelated digest or an opaque revision with a comparable hash', async () => {
    const { config, gateway, start, children } = setup()
    start.mockImplementationOnce(async () => {
      children.movies.push({ ...file, digest: { algorithm: 'gcid', value: 'other' } })
      return { state: null, instant: true, fileId: file.id }
    })
    expect(
      await gateway.createMultipartUpload(config, { ...input, digests: { sha1: digests.sha1, md5: digests.md5 } }),
    ).toMatchObject({ providerUploadId: file.id, resultEtag: file.revision })
  })
})
