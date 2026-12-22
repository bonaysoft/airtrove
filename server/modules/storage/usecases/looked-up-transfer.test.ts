import { ResourceUpstreamError } from '@server/kernel/errors'
import type { StorageKind } from '@shared/types/storage'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { StorageConfig, StorageGateway, StorageRecord } from '../ports'
import { sameAsShare } from './landing-check'
import { removeSavedFile, transferLookedUp } from './looked-up-transfer'

vi.mock('./storages', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./storages')>()
  return { ...actual, resolveStorageConfig: vi.fn() }
})

import { resolveStorageConfig } from './storages'

const SIZE = 1024 * 1024
const MD5 = 'ab'.repeat(16)
const SHARED = 'https://share.test/film'
const LANDED = 'https://drive.test/film'
const OBJECT_KEY = 'Films/Film.mkv'
const SAVED = { storageId: 'target', objectKey: OBJECT_KEY, fileId: 'file-1' }
const FILE = { id: 'movie', path: 'Film.mkv', sizeBytes: SIZE }

const content = (seed: number) => Uint8Array.from({ length: SIZE }, (_, index) => (index * 31 + seed) % 251)

function rangeOf(bytes: Uint8Array, header: string | undefined) {
  const [, from, to] = /^bytes=(\d+)-(\d+)$/u.exec(header ?? '') ?? []
  const [start, end] = [Number(from), Number(to)]
  return new Response(bytes.slice(start, end + 1), {
    status: 206,
    headers: { 'Content-Range': `bytes ${start}-${end}/${bytes.length}` },
  })
}

type Serve = (range: string | undefined) => Response | Promise<Response>

function setup(input: {
  target?: Partial<StorageGateway>
  source?: Partial<StorageGateway>
  landed?: Serve
  shared?: Serve
}) {
  const same = content(1)
  const reads: string[] = []
  const served: Record<string, Serve> = {
    [LANDED]: input.landed ?? ((range) => rangeOf(same, range)),
    [SHARED]: input.shared ?? ((range) => rangeOf(same, range)),
  }
  const target = {
    digests: { algorithms: ['md5', 'gcid'], confirmOnly: ['gcid'] },
    lookedUpHashes: () => ['md5'],
    locateUpload: vi.fn(async (): Promise<string | null> => null),
    createMultipartUpload: vi.fn(async () => ({ providerUploadId: 'file-1', instant: true, resultEtag: MD5 })),
    abortMultipartUpload: vi.fn(async () => undefined),
    createDownloadRequest: vi.fn(async () => ({ url: LANDED, headers: {} })),
    removeFile: vi.fn(async () => undefined),
    ...input.target,
  }
  const source = {
    readShareRanges: async (_config: unknown, { ranges }: { ranges: { offset: number; length: number }[] }) =>
      Promise.all(
        ranges.map(async ({ offset, length }) => {
          const range = `bytes=${offset}-${offset + length - 1}`
          reads.push(`${SHARED} ${range}`)
          const response = await served[SHARED](range)
          return response.ok ? new Uint8Array(await response.arrayBuffer()) : null
        }),
      ),
    ...input.source,
  }
  const deps = {
    storageGateways: { guangya: target, uc: source },
    storedFileProxy: {
      fetch: async (request: { url: string }, { range }: { range?: string }) => {
        reads.push(`${request.url} ${range}`)
        return served[request.url](range)
      },
    },
  } as unknown as Parameters<typeof transferLookedUp>[0]
  const run = (beforeSaving?: () => Promise<boolean>) =>
    transferLookedUp(deps, 'secret', {
      beforeSaving,
      storageId: 'target',
      objectKey: OBJECT_KEY,
      fileName: 'Film.mkv',
      sizeBytes: SIZE,
      hashes: { md5: MD5, sha1: 'cd'.repeat(20), gcid: 'ef'.repeat(20) },
      check: sameAsShare(deps, 'secret', {
        storageId: 'source',
        share: { url: 'https://drive.uc.cn/s/a' },
        file: FILE,
      }),
    })
  return { deps, target, source, reads, run }
}

beforeEach(() => {
  vi.mocked(resolveStorageConfig).mockImplementation(async (_deps, _secret, id) => ({
    record: {} as StorageRecord,
    config: { kind: (id === 'target' ? 'guangya' : 'uc') as StorageKind } as StorageConfig,
  }))
  vi.spyOn(console, 'error').mockImplementation(() => undefined)
})

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('copying a file from looked-up hashes', () => {
  it('keeps what the drive saved when random ranges equal the share [spec: downloads/hash-cache/landing-checked]', async () => {
    const t = setup({})
    expect(await t.run()).toEqual({ kind: 'hit', landing: 'passed', resultEtag: MD5, saved: SAVED, sent: { md5: MD5 } })
    expect(t.target.createMultipartUpload).toHaveBeenCalledWith(
      { kind: 'guangya' },
      expect.objectContaining({ objectKey: OBJECT_KEY, totalBytes: SIZE, digests: { md5: MD5 } }),
    )
    const ranges = (url: string) => t.reads.filter((read) => read.startsWith(url)).map((read) => read.slice(url.length))
    expect(ranges(LANDED)).toHaveLength(3)
    expect(ranges(LANDED).sort()).toEqual(ranges(SHARED).sort())
  })

  it('asks before it saves, and only where nothing is on the drive [spec: downloads/hash-cache/torrent-saved-unnoticed]', async () => {
    const t = setup({})
    const allowed = vi.fn(async () => {
      expect(t.target.createMultipartUpload).not.toHaveBeenCalled()
      return true
    })
    expect(await t.run(allowed)).toMatchObject({ kind: 'hit' })
    expect(allowed).toHaveBeenCalledTimes(1)

    const refused = setup({})
    expect(await refused.run(async () => false)).toEqual({ kind: 'refused' })
    const taken = setup({ target: { locateUpload: async () => OBJECT_KEY } })
    expect(await taken.run(allowed)).toEqual({ kind: 'refused' })
    expect(allowed).toHaveBeenCalledTimes(1)
    for (const { target } of [refused, taken]) expect(target.createMultipartUpload).not.toHaveBeenCalled()
  })

  it('names the file to remove when it differs from the share [spec: downloads/hash-cache/landing-undone]', async () => {
    const t = setup({ landed: (range) => rangeOf(content(2), range) })
    expect(await t.run()).toEqual({ kind: 'landing-failed', saved: SAVED, sent: { md5: MD5 } })
    await removeSavedFile(t.deps, 'secret', SAVED)
    expect(t.target.removeFile).toHaveBeenCalledWith({ kind: 'guangya' }, { objectKey: OBJECT_KEY, fileId: 'file-1' })
  })

  it('leaves a differing file that was there before [spec: downloads/hash-cache/landing-undone]', async () => {
    const t = setup({
      landed: (range) => rangeOf(content(2), range),
      target: { locateUpload: vi.fn(async () => OBJECT_KEY) },
    })
    expect(await t.run()).toMatchObject({ kind: 'landing-failed', saved: null })
  })

  it('fails a removal the drive refuses, so that it is tried again [spec: downloads/hash-cache/landing-undone]', async () => {
    const t = setup({ target: { removeFile: vi.fn(async () => Promise.reject(new Error('refused'))) } })
    await expect(removeSavedFile(t.deps, 'secret', SAVED)).rejects.toThrow('refused')
  })

  const unread: Record<string, Parameters<typeof setup>[0]> = {
    'the share drive cannot read a share': { source: { readShareRanges: undefined } },
    'the share refuses': { shared: () => new Response('no', { status: 403 }) },
    'the share cannot be reached': { shared: () => Promise.reject(new TypeError('offline')) },
    'the saved file cannot be opened': {
      target: { createDownloadRequest: vi.fn(async () => Promise.reject(new Error('later'))) },
    },
    'the answer is the whole file': { landed: () => new Response(content(2)) },
    'the answer is of another file': { landed: (range) => rangeOf(content(2).slice(0, SIZE - 1), range) },
    'the answer is cut short': {
      landed: (range) => {
        const { headers } = rangeOf(content(2), range)
        return new Response('short', { status: 206, headers })
      },
    },
    'the drive only plays the file': {
      target: { createDownloadRequest: vi.fn(async () => ({ url: LANDED, headers: {}, hls: { domains: [] } })) },
    },
  }
  it.each(
    Object.entries(unread),
  )('keeps the file when %s [spec: downloads/hash-cache/landing-checked]', async (_case, input) => {
    const t = setup(input)
    expect(await t.run()).toMatchObject({ kind: 'hit', landing: 'unread' })
  })

  it('logs why the saved file could not be read, without its address', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const refuse = (error: Error) => ({ createDownloadRequest: vi.fn(async () => Promise.reject(error)) })
    await setup({ target: refuse(new ResourceUpstreamError('123pan answered code 5113')) }).run()
    await setup({ target: refuse(new Error(`cannot fetch ${LANDED}`)) }).run()
    await setup({ landed: () => new Response('no', { status: 403 }) }).run()
    const reasons = warn.mock.calls.map(([line]) => JSON.parse(line).reason)
    warn.mockRestore()
    expect([...new Set(reasons)]).toEqual(['123pan answered code 5113', 'Error', 'The drive answered HTTP 403'])
  })

  it('waits no longer than the limit for a range', async () => {
    vi.useFakeTimers()
    const signals: (AbortSignal | undefined)[] = []
    const readShareRanges = vi.fn((_config: unknown, { signal }: { signal?: AbortSignal }) => {
      signals.push(signal)
      return new Promise<never>(() => undefined)
    })
    const t = setup({ source: { readShareRanges } })
    const running = t.run()
    await vi.advanceTimersByTimeAsync(20_000)
    expect(await running).toMatchObject({ kind: 'hit', landing: 'unread' })
    expect(signals).toEqual([expect.objectContaining({ aborted: true })])
  })

  it('tells a miss from a refusal', async () => {
    const miss = setup({ target: { createMultipartUpload: vi.fn(async () => ({ providerUploadId: 'session' })) } })
    expect(await miss.run()).toEqual({ kind: 'miss', sent: { md5: MD5 } })
    expect(miss.target.abortMultipartUpload).toHaveBeenCalledOnce()
    for (const target of [
      { createMultipartUpload: vi.fn(async () => Promise.reject(new Error('full'))) },
      { locateUpload: vi.fn(async () => Promise.reject(new Error('offline'))) },
      { lookedUpHashes: () => null },
      { digests: { algorithms: ['sha256' as const] } },
    ])
      expect(await setup({ target }).run()).toEqual({ kind: 'refused' })
  })
})
