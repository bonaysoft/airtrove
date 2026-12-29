import { createHash } from 'node:crypto'
import type { ArchivedFile } from '@server/kernel/domain/media-file'
import { NoArchivableFilesError, ResourceUnavailableError } from '@server/kernel/errors'
import { createMemorySiteSettings } from '@server/modules/platform'
import type { StorageConfig, StorageRecord } from '@server/modules/storage'
import { hashCacheSettings } from '@server/test-support/site-settings'
import type { SiteSettingValues } from '@shared/settings'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { StreamLayout } from '../domain/download-stream'
import type { NodeRpcAnswer, NodeRpcCall } from '../domain/node-rpc'
import type { DownloadRecord, DownloadUploadRecord } from '../ports'
import { claimArchive } from './archived-files'
import type { Deps } from './deps'
import { submitDownloadManifest } from './download-uploads'
import type { albumWork } from './kinds/album-archive'
import { episodesWork, filmWork } from './kinds/video-archive'
import { lookUpTorrentFile, planTorrentLookUps } from './torrent-lookup'

vi.mock('@server/modules/storage', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@server/modules/storage')>()
  return {
    ...actual,
    resolveStorageConfig: vi.fn(),
    transferLookedUp: vi.fn(),
    removeSavedFile: vi.fn(),
    storedFileAccess: vi.fn(),
    readVideoLengthMs: vi.fn(),
  }
})

import {
  readVideoLengthMs,
  removeSavedFile,
  resolveStorageConfig,
  storedFileAccess,
  transferLookedUp,
} from '@server/modules/storage'

const INFO_HASH = 'AB'.repeat(20)
const MD5 = 'cd'.repeat(16)
const PIECE = 1000
const SIZE = 5 * PIECE

const contentOf = (path: string) => {
  const seed = path.length + path.charCodeAt(path.length - 5)
  return Uint8Array.from({ length: SIZE }, (_, at) => (at * 31 + seed) % 251)
}

function packOf(...names: string[]): StreamLayout {
  const files = names.map((name, fileIdx) => ({
    fileIdx,
    path: `Show.S01/${name}`,
    offset: fileIdx * SIZE,
    length: SIZE,
  }))
  return { pieceLength: PIECE, pieceCount: files.length * 5, totalLength: files.length * SIZE, files }
}

const PACK = packOf('Show.S01E01.mkv', 'Show.S01E02.mkv')

function memoryLeases() {
  const held = new Map<string, { owner: string; expiresAt: number }>()
  return {
    acquire: async (key: string, owner: string, now: number, expiresAt: number) => {
      if ((held.get(key)?.expiresAt ?? 0) > now) return false
      held.set(key, { owner, expiresAt })
      return true
    },
    release: async (key: string, owner: string) => {
      if (held.get(key)?.owner === owner) held.delete(key)
    },
    purgeExpired: async () => 0,
  }
}

function setup({ layout = PACK, settings = hashCacheSettings() as Partial<SiteSettingValues> } = {}) {
  let download = {
    id: 'download-1',
    userId: 'user-1',
    downloaderId: 'downloader-1',
    storageId: 'target',
    resourceKey: 'tmdb:tv:7',
    infoHash: INFO_HASH,
    spec: { sourceType: 'magnet', uri: 'magnet:', title: 'Show.S01' },
    status: 'running',
    stage: 'downloading',
    downloadedBytes: 0,
    totalBytes: layout.totalLength,
    updatedAt: '1',
  } as unknown as DownloadRecord
  const uploads: DownloadUploadRecord[] = []
  const changeUpload = (id: string, updatedAt: number, patch: object) => {
    const at = uploads.findIndex((upload) => upload.id === id && upload.updatedAt === updatedAt)
    if (at < 0 || uploads[at].status !== 'open') return null
    uploads[at] = { ...uploads[at], ...patch, updatedAt: updatedAt + 1 }
    return uploads[at]
  }
  const published: { name: string; payload: Record<string, unknown> }[] = []
  const lookUp = vi.fn(
    async (..._args: unknown[]): Promise<{ size: number; hashes: object } | null> => ({
      size: SIZE,
      hashes: { md5: MD5 },
    }),
  )
  const callNode = vi.fn(
    async (_downloader: string, _download: string | null, calls: NodeRpcCall[]): Promise<NodeRpcAnswer> => {
      const [, indexes] = calls[0].params as [string, number[]]
      const hashes = indexes.map((index) => {
        const file = layout.files[Math.floor(index / 5)]
        const start = (index % 5) * PIECE
        return createHash('sha1')
          .update(contentOf(file.path).subarray(start, start + PIECE))
          .digest('hex')
      })
      return { answered: true, results: [[hashes]] }
    },
  )
  const createMultipartUpload = vi.fn(async () => ({ providerUploadId: 'node-upload' }))
  const deps = {
    siteSettings: createMemorySiteSettings(settings),
    licensing: { cloud: { hashCache: { lookUp } } },
    leases: memoryLeases(),
    downloaderHub: { callNode, cancelTask: vi.fn(async () => ({ delivered: true })), releaseStream: vi.fn() },
    downloadsRepo: {
      get: async () => download,
      findById: async () => download,
      update: async (_user: string, _id: string, updatedAt: string, patch: Partial<DownloadRecord>) => {
        if (updatedAt !== download.updatedAt) return null
        download = { ...download, ...patch, updatedAt: String(Number(updatedAt) + 1) }
        return download
      },
      recordLeftOutFiles: async (_id: string, leftOutFiles: DownloadRecord['leftOutFiles']) => {
        download = { ...download, leftOutFiles, updatedAt: String(Number(download.updatedAt) + 1) }
      },
    },
    downloadUploadsRepo: {
      findByIdempotency: async (_id: string, key: string) =>
        uploads.find(({ idempotencyKey }) => idempotencyKey === key) ?? null,
      listByDownload: async () => uploads,
      create: async (record: DownloadUploadRecord) => {
        if (uploads.some(({ idempotencyKey }) => idempotencyKey === record.idempotencyKey)) return false
        uploads.push(record)
        return true
      },
      complete: async (_download: string, id: string, updatedAt: number, patch: object) =>
        changeUpload(id, updatedAt, { ...patch, status: 'completed' }),
      reopen: async (_download: string, id: string, updatedAt: number, patch: object) =>
        changeUpload(id, updatedAt, patch),
      cancel: async (_download: string, id: string, updatedAt: number) =>
        changeUpload(id, updatedAt, { status: 'canceled' }),
    },
    storageGateways: {
      '123pan': {
        digests: { algorithms: ['md5'] },
        lookedUpHashes: () => ['md5'],
        createMultipartUpload,
        presignUploadPart: async () => ({ partNumber: 1, url: 'https://drive.test/part', method: 'PUT', expiresAt: 1 }),
      },
      s3: { createMultipartUpload },
    },
    mediaKinds: {
      acquisition: [
        {
          id: 'video',
          archiveSubject: vi.fn(async () =>
            episodesWork({ tmdbId: 7, releaseTitle: 'Show.S01', title: 'Show', year: 2023 }),
          ),
        },
      ],
    },
    events: { publish: vi.fn(async (event) => void published.push(event)) },
  } as unknown as Deps
  const archived = () =>
    published
      .filter(({ name }) => name === 'download.archived')
      .map(({ payload }) => payload as unknown as ArchivedFile)
  const named = (name: string) => published.filter((event) => event.name === name).map(({ payload }) => payload)
  const submit = () =>
    submitDownloadManifest(
      deps,
      'secret',
      { downloadId: 'download-1', storageId: 'target', downloaderId: 'downloader-1', userId: 'user-1', exp: 0 },
      {
        downloadId: 'download-1',
        files: layout.files.map(({ path, length, fileIdx }) => ({
          path,
          sizeBytes: length,
          fileIdx,
          digests: { md5: MD5 },
        })),
      },
    )
  return {
    deps,
    lookUp,
    callNode,
    createMultipartUpload,
    uploads,
    archived,
    named,
    submit,
    run: async () => {
      for (const file of await planTorrentLookUps(deps, 'secret', download, layout)) {
        if (!(await lookUpTorrentFile(deps, 'secret', download.id, file))) return
      }
    },
    download: () => download,
    change: (patch: Partial<DownloadRecord>) => {
      download = { ...download, ...patch }
    },
  }
}

let driveKind = '123pan'
let landed: (path: string) => Uint8Array | null
let landings: string[]

function saves(result: 'hit' | 'miss' = 'hit') {
  return async (_deps: unknown, _secret: unknown, input: Parameters<typeof transferLookedUp>[2]) => {
    const sent = { md5: MD5 }
    if (!(await input.beforeSaving?.())) return { kind: 'refused' as const }
    if (result === 'miss') return { kind: 'miss' as const, sent }
    const bytes = landed(input.objectKey)
    const landing = await input.check(
      async ({ offset, length }) => bytes?.subarray(offset, offset + length) ?? null,
      input.sizeBytes,
      new AbortController().signal,
    )
    landings.push(landing)
    const saved = { storageId: 'target', objectKey: input.objectKey, fileId: 'f1' }
    if (landing === 'failed') return { kind: 'landing-failed' as const, saved, sent }
    return { kind: 'hit' as const, landing, resultEtag: 'etag', saved, sent }
  }
}

beforeEach(() => {
  vi.resetAllMocks()
  driveKind = '123pan'
  landings = []
  landed = (key) => contentOf(`Show.S01/Show.${/S01E0\d/u.exec(key)?.[0]}.mkv`)
  vi.mocked(resolveStorageConfig).mockImplementation(async (_deps, _secret, id) => ({
    record: { id, name: 'Drive', bucket: 'media' } as StorageRecord,
    config: { kind: driveKind, prefix: '/Media/', options: { forcePathStyle: true } } as unknown as StorageConfig,
  }))
  vi.mocked(transferLookedUp).mockImplementation(saves())
})

afterEach(() => vi.useRealTimers())

describe('looking a torrent up while a node downloads it', () => {
  it('saves every file by the torrent and its path, and ends the node’s task [spec: downloads/hash-cache/torrents/torrent-looked-up]', async () => {
    const t = setup()
    await t.run()
    expect(t.lookUp.mock.calls.map((call) => call[3])).toEqual(
      PACK.files.map(({ path }) => ({ torrentFile: { infoHash: INFO_HASH.toLowerCase(), path } })),
    )
    expect(t.archived().map(({ objectKey, sizeBytes, infoHash }) => [objectKey, sizeBytes, infoHash])).toEqual([
      [expect.stringMatching(/^Media\/.*S01E01\.mkv$/u), SIZE, INFO_HASH],
      [expect.stringMatching(/^Media\/.*S01E02\.mkv$/u), SIZE, INFO_HASH],
    ])
    expect(t.download()).toMatchObject({ status: 'completed', storageUploadedBytes: 2 * SIZE })
    expect(t.named('download.completed')).toHaveLength(1)
    expect(t.deps.downloaderHub?.cancelTask).toHaveBeenCalledWith('downloader-1', 'download-1', expect.any(String))
  })

  it('asks under the same ids when the node starts over [spec: downloads/hash-cache/look-ups/looked-up-once]', async () => {
    const t = setup()
    t.lookUp.mockResolvedValue(null)
    await t.run()
    await t.run()
    const ids = t.lookUp.mock.calls.map((call) => call[2])
    expect(ids.slice(2)).toEqual(ids.slice(0, 2))
    expect(new Set(ids).size).toBe(2)
  })

  it('passes a saved file whose pieces are the torrent’s [spec: downloads/hash-cache/torrents/torrent-checked]', async () => {
    const t = setup()
    await t.run()
    expect(landings).toEqual(['passed', 'passed'])
    expect(t.named('looked-up-hashes.tried')).toEqual([
      expect.objectContaining({ drive: '123pan', result: 'landing-passed', md5: MD5 }),
      expect.objectContaining({ drive: '123pan', result: 'landing-passed', md5: MD5 }),
    ])
  })

  it('leaves a file that is not the torrent’s to the node, and keeps one it could not read', async () => {
    const t = setup()
    landed = (key) => (key.includes('E01') ? new Uint8Array(SIZE) : null)
    await t.run()
    expect(landings).toEqual(['failed', 'unread'])
    expect(t.named('looked-up-hashes.tried').map(({ result }) => result)).toEqual(['landing-failed', 'hit'])
    expect(t.named('saved-file.rejected')).toEqual([expect.objectContaining({ fileId: 'f1' })])
    expect(t.archived().map(({ fileName }) => fileName)).toEqual([expect.stringContaining('E02')])
    expect(t.download().status).toBe('running')

    const entries = await t.submit()
    expect(entries.map(({ upload }) => upload.status)).toEqual(['open', 'completed'])
  })

  it('has the node upload only the files it could not save [spec: downloads/hash-cache/torrents/torrent-partly-saved]', async () => {
    const t = setup()
    t.lookUp.mockResolvedValueOnce(null)
    await t.run()
    expect(t.download().status).toBe('running')
    expect(t.deps.downloaderHub?.cancelTask).not.toHaveBeenCalled()

    const entries = await t.submit()
    expect(entries.map(({ sourcePath, upload }) => [sourcePath, upload.status])).toEqual([
      ['Show.S01/Show.S01E01.mkv', 'open'],
      ['Show.S01/Show.S01E02.mkv', 'completed'],
    ])
    expect(t.createMultipartUpload).toHaveBeenCalledTimes(1)
    await t.run()
    expect(t.lookUp).toHaveBeenCalledTimes(2)
  })

  it('ignores an answer about a file of another size', async () => {
    const t = setup()
    t.lookUp.mockResolvedValue({ size: SIZE + 1, hashes: { md5: MD5 } })
    await t.run()
    expect(transferLookedUp).not.toHaveBeenCalled()
  })
})

describe('a drive that asks for bytes of the file [spec: downloads/hash-cache/look-ups/spot-check-answered]', () => {
  function asked(waitForPiece = vi.fn(async () => 'stored')) {
    const t = setup()
    const whole = Uint8Array.from(PACK.files.flatMap(({ path }) => [...contentOf(path)]))
    const { downloaderHub, storageGateways } = t.deps
    Object.assign(downloaderHub as object, { getStreamLayout: async () => PACK, waitForPiece })
    Object.assign(storageGateways?.['123pan'] as object, {
      lookedUpHashes: () => ['sha1'],
      proveContent: vi.fn(),
    })
    t.lookUp.mockResolvedValue({ size: SIZE, hashes: { sha1: 'ef'.repeat(20) } })
    const stored = new Set<number>()
    const streamBuffer = {
      hasPiece: async () => false,
      readPiece: async (_id: string, piece: number, { offset, length }: { offset: number; length: number }) => {
        if (!stored.delete(piece)) {
          stored.add(piece)
          return null
        }
        const start = piece * PIECE + offset
        return new Response(whole.slice(start, start + length)).body
      },
    }
    return { t, streamBuffer, waitForPiece }
  }

  it('gets them from the pieces the node fetches first', async () => {
    const { t, streamBuffer, waitForPiece } = asked()
    Object.assign(t.deps, { streamBuffer })
    const read: (Uint8Array | null)[] = []
    vi.mocked(transferLookedUp).mockImplementation(async (_deps, _secret, input) => {
      read.push(await input.readSource({ offset: 2 * PIECE - 3, length: 8 }, new AbortController().signal))
      return { kind: 'refused' }
    })
    await t.run()
    expect(read).toEqual(PACK.files.map(({ path }) => contentOf(path).slice(2 * PIECE - 3, 2 * PIECE + 5)))
    expect(waitForPiece).toHaveBeenCalledWith(
      'downloader-1',
      expect.objectContaining({ fileIdx: 1, piece: 7, offset: 2 * PIECE, length: 1 }),
    )
  })

  it('looks nothing up on an instance that cannot take a piece', async () => {
    const { t } = asked()
    await t.run()
    expect(t.callNode).not.toHaveBeenCalled()
    expect(t.lookUp).not.toHaveBeenCalled()
  })
})

describe('a copy that was not recorded as saved', () => {
  it('makes way for the node’s own upload [spec: downloads/hash-cache/torrents/torrent-saved-unnoticed]', async () => {
    const t = setup()
    vi.mocked(transferLookedUp).mockImplementationOnce(async (_deps, _secret, input) => {
      expect(await input.beforeSaving?.()).toBe(true)
      expect(t.uploads).toHaveLength(1)
      return { kind: 'refused' }
    })
    await t.run()
    expect(t.uploads.map(({ status }) => status)).toEqual(['open', 'completed'])

    t.createMultipartUpload.mockImplementation(async () => {
      expect(removeSavedFile).toHaveBeenCalledTimes(1)
      return { providerUploadId: 'node-upload' }
    })
    const entries = await t.submit()
    expect(removeSavedFile).toHaveBeenCalledWith(t.deps, 'secret', {
      storageId: 'target',
      objectKey: t.uploads[0].objectKey,
      sizeBytes: SIZE,
    })
    expect(entries.map(({ upload }) => upload.status)).toEqual(['open', 'completed'])
    expect(t.uploads[0]).toMatchObject({ providerUploadId: 'node-upload', status: 'open' })

    await t.submit()
    expect(removeSavedFile).toHaveBeenCalledTimes(1)
  })

  it.each([
    'canceled',
    'failed',
  ] as const)('is removed when the download was %s meanwhile [spec: downloads/hash-cache/torrents/torrent-canceled]', async (status) => {
    const t = setup()
    vi.mocked(transferLookedUp).mockImplementationOnce(async (...args) => {
      const saved = await saves()(...args)
      t.change({ status })
      return saved
    })
    await t.run()
    expect(t.named('saved-file.rejected')).toEqual([expect.objectContaining({ fileId: 'f1' })])
    expect(t.archived()).toEqual([])
    expect(t.lookUp).toHaveBeenCalledTimes(1)
    expect(t.download().status).toBe(status)
  })

  it('sends the node back when a late look-up records the same file first', async () => {
    const t = setup()
    const [first] = await planTorrentLookUps(t.deps, 'secret', t.download(), PACK)
    vi.mocked(transferLookedUp).mockImplementation(saves('miss'))
    t.createMultipartUpload.mockImplementationOnce(async () => {
      t.change({ stage: 'downloading' })
      await lookUpTorrentFile(t.deps, 'secret', 'download-1', first)
      return { providerUploadId: 'node-upload' }
    })
    await expect(t.submit()).rejects.toBeInstanceOf(ResourceUnavailableError)
    expect((await t.submit()).map(({ upload }) => upload.status)).toEqual(['open', 'open'])
  })

  it('is removed when the node’s upload took its record over', async () => {
    const t = setup()
    vi.mocked(transferLookedUp).mockImplementationOnce(async (...args) => {
      const saved = await saves()(...args)
      t.uploads[0] = { ...t.uploads[0], updatedAt: t.uploads[0].updatedAt + 1 }
      return saved
    })
    await t.run()
    expect(t.named('saved-file.rejected')).toHaveLength(1)
    expect(t.archived()).toEqual([])
  })
})

describe('a node that is done first [spec: downloads/hash-cache/torrents/torrent-not-held-up]', () => {
  it.each([
    { downloadedBytes: 2 * SIZE },
    { stage: 'uploading' as const },
    { status: 'paused' as const },
    { status: 'canceled' as const },
  ])('ends the look-ups when the download is %o', async (patch) => {
    const t = setup()
    t.lookUp.mockImplementationOnce(async () => {
      t.change(patch)
      return { size: SIZE, hashes: { md5: MD5 } }
    })
    await t.run()
    expect(t.lookUp).toHaveBeenCalledTimes(1)
  })

  it('waits for the file being saved, and is told to come back when that takes long', async () => {
    vi.useFakeTimers()
    const t = setup()
    const release = await claimArchive(t.deps, 'download-1', { leaseMs: 90_000 })
    await t.run()
    expect(t.lookUp).not.toHaveBeenCalled()

    const refused = expect(t.submit()).rejects.toBeInstanceOf(ResourceUnavailableError)
    await vi.advanceTimersByTimeAsync(46_000)
    await refused

    expect(t.download().stage).toBe('uploading')

    const accepted = t.submit()
    await vi.advanceTimersByTimeAsync(1_000)
    await release?.()
    await vi.advanceTimersByTimeAsync(1_000)
    expect(await accepted).toHaveLength(2)
  })
})

describe('a torrent that is not looked up', () => {
  it('asks nothing when its files could not be checked [spec: downloads/hash-cache/torrents/torrent-needs-check]', async () => {
    const old = setup()
    old.callNode.mockResolvedValue({ answered: true, results: [{ code: 1, message: 'No such method' }] })
    await old.run()
    const offline = setup()
    offline.callNode.mockResolvedValue({ answered: false, reason: 'offline' })
    await offline.run()
    const small = setup({ layout: { ...PACK, pieceLength: 4 * SIZE, pieceCount: 1 } })
    await small.run()
    expect(small.callNode).not.toHaveBeenCalled()
    for (const t of [old, offline, small]) expect(t.lookUp).not.toHaveBeenCalled()
  })

  it('asks nothing for an instance that does not report [spec: downloads/hash-cache/look-ups/no-look-ups-while-off]', async () => {
    const t = setup({ settings: {} })
    await t.run()
    expect(t.callNode).not.toHaveBeenCalled()
  })

  it('asks nothing for a drive that takes no looked-up hashes, a download without a torrent, or an album', async () => {
    const web = setup()
    web.change({ infoHash: null })
    await web.run()
    const album = setup()
    vi.mocked(album.deps.mediaKinds.acquisition[0].archiveSubject).mockResolvedValue({
      kind: 'album',
    } as ReturnType<typeof albumWork>)
    await album.run()
    driveKind = 's3'
    const bucket = setup()
    await bucket.run()
    for (const t of [web, album, bucket]) expect(t.callNode).not.toHaveBeenCalled()
  })

  it('leaves a download whose work is unknown to the node’s own manifest', async () => {
    const t = setup()
    vi.mocked(t.deps.mediaKinds.acquisition[0].archiveSubject).mockRejectedValue(new NoArchivableFilesError())
    await expect(t.run()).rejects.toBeInstanceOf(NoArchivableFilesError)
    expect(t.lookUp).not.toHaveBeenCalled()
  })
})

describe('a film the drive saved for a torrent [spec: downloads/tasks/archive/fake-film-saved-by-drive]', () => {
  const MINUTE = 60_000

  function film(lengthMs: number | null | Error, ...names: string[]) {
    const layout = packOf(...(names.length ? names : ['Show.S01E01.mkv']))
    const t = setup({ layout })
    t.change({ resourceKey: 'tmdb:movie:7' })
    const [kind] = t.deps.mediaKinds.acquisition
    vi.mocked(kind.archiveSubject).mockResolvedValue({
      ...filmWork({ tmdbId: 7, title: 'Film', year: 2026, titles: ['Film'], runtimeMinutes: 150 }),
      identify: (files) =>
        files.map((file, index) => ({ file, path: `Movies/Film.S01E0${index + 1}.mkv`, position: `${index}` })),
    })
    vi.mocked(storedFileAccess).mockResolvedValue({ kind: 'redirect', location: 'https://drive.test/film' })
    if (lengthMs instanceof Error) vi.mocked(readVideoLengthMs).mockRejectedValue(lengthMs)
    else vi.mocked(readVideoLengthMs).mockResolvedValue(lengthMs)
    return t
  }

  it('is removed and fails the download when it runs far shorter than the film', async () => {
    const t = film(24 * MINUTE)
    await t.run()
    expect(t.archived()).toEqual([])
    expect(t.named('saved-file.rejected')).toEqual([expect.objectContaining({ fileId: 'f1' })])
    expect(t.download()).toMatchObject({
      status: 'failed',
      error: expect.stringMatching(/runs 24 minutes, but the film runs 150.*no-matching-files/u),
      leftOutFiles: [expect.objectContaining({ reason: 'far-shorter-than-film', fileMinutes: 24, filmMinutes: 150 })],
    })
    expect(t.uploads.map(({ status }) => status)).toEqual(['canceled'])
    expect(t.named('download.failed')).toHaveLength(1)
    expect(t.deps.downloaderHub?.cancelTask).toHaveBeenCalledTimes(1)
    expect(t.named('looked-up-hashes.tried')).toEqual([expect.objectContaining({ result: 'landing-passed' })])
  })

  it.each([
    ['runs as long as the film', 149 * MINUTE],
    ['does not tell its length', null],
    ['cannot be read', new Error('HTTP 403')],
  ])('is filed when it %s', async (_, length) => {
    const t = film(length)
    await t.run()
    expect(t.archived()).toHaveLength(1)
    expect(t.download().status).toBe('completed')
  })

  it('is left to the node when it comes in parts', async () => {
    const t = film(24 * MINUTE, 'Show.S01E01.mkv', 'Show.S01E02.mkv')
    await t.run()
    expect(t.lookUp).not.toHaveBeenCalled()
  })
})
