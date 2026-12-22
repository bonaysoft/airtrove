import type { ArchivedFile } from '@server/kernel/domain/media-file'
import { createMemorySiteSettings } from '@server/modules/platform'
import type { ShareFile, StorageConfig, StorageRecord } from '@server/modules/storage'
import { hashCacheSettings } from '@server/test-support/site-settings'
import type { SiteSettingValues } from '@shared/settings'
import type { IndexerSearchItem } from '@shared/types/acquisition'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ShareTransferRecord, ShareTransfersRepo } from '../ports'
import type { Deps } from './deps'
import type { AcquisitionKind } from './kinds/kind'
import { episodesWork, filmWork } from './kinds/video-archive'
import { copyShareByDigests } from './share-digest-copy'
import { ShareTransferPartialError, ShareTransferUnavailableError } from './share-transfer'

vi.mock('@server/modules/storage', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@server/modules/storage')>()
  return { ...actual, resolveStorageConfig: vi.fn(), instantTransferFromDigest: vi.fn(), transferLookedUp: vi.fn() }
})

import { instantTransferFromDigest, resolveStorageConfig, transferLookedUp } from '@server/modules/storage'

const SHA1 = { first: '1'.repeat(40), second: '2'.repeat(40) }
const MD5 = 'ab'.repeat(16)
const part = (number: 1 | 2, sha1: string): ShareFile => ({
  id: `cd${number}`,
  path: `Film.2023.CD${number}.mkv`,
  sizeBytes: 2 * 1024 ** 3,
  digests: [{ algorithm: 'sha1', value: sha1.toUpperCase() }],
})
const FILES = [part(1, SHA1.first), part(2, SHA1.second)]
const INPUT = {
  requestId: 'request-1',
  indexerId: null,
  mediaKey: 'tmdb:movie:123',
  release: {
    id: 'share-1',
    title: 'Film.2023.1080p.WEB-DL.H.264',
    protocol: 'cloudshare',
    provider: 'aliyundrive',
    downloadUrl: 'https://www.alipan.com/s/share',
    passcode: 'abcd',
  } as IndexerSearchItem,
  targetStorageId: 'target',
  sourceStorageId: 'source',
}

const kinds: AcquisitionKind[] = [
  {
    id: 'video',
    async archiveSubject(_deps, subject) {
      const releaseTitle = subject.spec.title ?? null
      if (subject.spec.episodes)
        return episodesWork(
          { tmdbId: 7, releaseTitle, title: 'Show', year: 2023, titles: ['Show'] } as Parameters<
            typeof episodesWork
          >[0],
          subject.spec.episodes,
        )
      return filmWork({ tmdbId: 123, releaseTitle, title: 'Film', year: 2023, titles: ['Film'] })
    },
    async searchPlan() {
      throw new Error('not used')
    },
  },
]

function memoryTransfers() {
  let row: ShareTransferRecord | null = null
  const change = (patch: Partial<ShareTransferRecord>) => {
    row = row && { ...row, ...patch, updatedAt: row.updatedAt + 1 }
    return row
  }
  const repo = {
    create: async (record: ShareTransferRecord) => {
      row = record
      return true
    },
    findForRelease: async () => row,
    resume: async () => change({ status: 'transferring', error: null }),
    saveProgress: async (_id: string, progress: ShareTransferRecord['progress']) => change({ progress }),
    complete: async (_id: string, filedAt: number) => change({ status: 'completed', filedAt }),
    fail: async (_id: string, error: ShareTransferRecord['error']) => change({ status: 'failed', error }),
  } as unknown as ShareTransfersRepo
  return { repo, record: () => row }
}

function setup(settings: Partial<SiteSettingValues> = hashCacheSettings()) {
  const transfers = memoryTransfers()
  const published: { name: string; payload: Record<string, unknown> }[] = []
  const lookUp = vi.fn(
    async (..._args: unknown[]): Promise<{ size: number; hashes: Record<string, string> } | null> => ({
      size: 2 * 1024 ** 3,
      hashes: { md5: MD5, sha1: SHA1.first },
    }),
  )
  const deps = {
    shareTransfersRepo: transfers.repo,
    siteSettings: createMemorySiteSettings(settings),
    licensing: { cloud: { hashCache: { lookUp } } },
    storageGateways: {
      '123pan': { digests: { algorithms: ['md5'] }, lookedUpHashes: () => ['md5'] },
      aliyundrive: { listShareFiles: async () => FILES, shareDigests: ['sha1'] },
    },
    mediaKinds: { acquisition: kinds },
    events: { publish: vi.fn(async (event) => void published.push(event)) },
  } as unknown as Deps
  const copy = () => copyShareByDigests(deps, 'secret', INPUT)
  const filed = () =>
    published
      .filter(({ name }) => name === 'download.archived')
      .map(({ payload }) => payload as unknown as ArchivedFile)
  const tried = () => published.filter(({ name }) => name === 'looked-up-hashes.tried').map(({ payload }) => payload)
  const rejected = () => published.filter(({ name }) => name === 'saved-file.rejected').map(({ payload }) => payload)
  return { deps, copy, lookUp, transfers, filed, tried, rejected }
}

const saved = (fileId: string) => ({ storageId: 'target', objectKey: `Films/${fileId}`, fileId })
const hit = (landing: 'passed' | 'unread' = 'passed') =>
  ({ kind: 'hit', landing, resultEtag: 'etag', saved: saved('cd1'), sent: { md5: MD5 } }) as const

describe('copying a share with looked-up hashes', () => {
  beforeEach(() => {
    vi.resetAllMocks()
    vi.mocked(resolveStorageConfig).mockImplementation(async (_deps, _secret, id) => ({
      record: { id } as StorageRecord,
      config: {
        kind: id === 'target' ? '123pan' : 'aliyundrive',
        prefix: null,
        options: { forcePathStyle: true },
      } as unknown as StorageConfig,
    }))
    vi.mocked(transferLookedUp).mockResolvedValue(hit())
  })

  it('looks every file up by its size and listed hash before it copies any [spec: downloads/hash-cache/shares/share-looked-up]', async () => {
    const t = setup()
    vi.mocked(transferLookedUp).mockImplementation(async () => {
      expect(t.lookUp).toHaveBeenCalledTimes(2)
      return hit()
    })
    expect(await t.copy()).toEqual({ transferId: t.transfers.record()?.id })
    expect(t.lookUp.mock.calls.map((call) => call[3])).toEqual([
      { size: 2 * 1024 ** 3, hash: { type: 'sha1', value: SHA1.first } },
      { size: 2 * 1024 ** 3, hash: { type: 'sha1', value: SHA1.second } },
    ])
    expect(vi.mocked(transferLookedUp).mock.calls.map((call) => call[2])).toEqual([
      expect.objectContaining({ storageId: 'target', hashes: { md5: MD5, sha1: SHA1.first } }),
      expect.objectContaining({ objectKey: expect.stringContaining('pt2') }),
    ])
    expect(instantTransferFromDigest).not.toHaveBeenCalled()
    expect(t.filed()).toHaveLength(2)
  })

  it.each([
    ['the cache does not know', null],
    ['has hashes the storage cannot use', { size: 2 * 1024 ** 3, hashes: { sha256: 'c'.repeat(64) } }],
  ])('copies nothing when a later file is one %s [spec: downloads/hash-cache/shares/share-looked-up]', async (_case, answer) => {
    const t = setup()
    t.lookUp.mockResolvedValueOnce({ size: 1, hashes: { md5: MD5 } }).mockResolvedValueOnce(answer as never)
    expect(await t.copy()).toBeNull()
    expect(transferLookedUp).not.toHaveBeenCalled()
    expect(t.transfers.record()).toMatchObject({ status: 'failed', error: 'no-digest' })
  })

  it.each([
    [hit('passed'), 'landing-passed'],
    [hit('unread'), 'hit'],
    [{ kind: 'miss', sent: { md5: MD5 } } as const, 'miss'],
    [{ kind: 'landing-failed', saved: saved('cd1'), sent: { md5: MD5 } } as const, 'landing-failed'],
  ])('tells what became of the hashes it sent: $1 [spec: downloads/hash-cache/look-ups/outcome-reported]', async (transfer, result) => {
    const t = setup()
    vi.mocked(transferLookedUp).mockResolvedValue(transfer)
    const copied = await t.copy()
    expect(t.tried()[0]).toEqual({ lookupId: t.lookUp.mock.calls[0][2], drive: '123pan', result, md5: MD5 })
    if (transfer.kind === 'hit') expect(t.filed()).toHaveLength(2)
    else {
      expect(copied).toBeNull()
      expect(t.filed()).toEqual([])
      expect(transferLookedUp).toHaveBeenCalledTimes(1)
    }
  })

  it.each([
    ['does not have', { kind: 'miss', sent: { md5: MD5 } } as const, [saved('cd1')]],
    [
      'saved another file for',
      { kind: 'landing-failed', saved: saved('cd2'), sent: { md5: MD5 } } as const,
      [saved('cd2'), saved('cd1')],
    ],
  ])('takes the first part back when the drive %s the second [spec: downloads/hash-cache/shares/looked-up-part-missing]', async (_case, second, removed) => {
    const t = setup()
    vi.mocked(transferLookedUp).mockResolvedValueOnce(hit()).mockResolvedValueOnce(second)
    expect(await t.copy()).toBeNull()
    expect(t.rejected()).toEqual(removed)
    expect(t.filed()).toEqual([])
    expect(t.transfers.record()).toMatchObject({ status: 'failed', error: 'not-on-target', progress: {} })
  })

  it('keeps a part that was on the drive before', async () => {
    const t = setup()
    vi.mocked(transferLookedUp)
      .mockResolvedValueOnce({ ...hit(), saved: null })
      .mockResolvedValueOnce({ kind: 'miss', sent: { md5: MD5 } })
    await expect(t.copy()).rejects.toBeInstanceOf(ShareTransferPartialError)
    expect(t.rejected()).toEqual([])
  })

  it('files the episodes that landed and goes on past the others [spec: downloads/hash-cache/shares/share-looked-up]', async () => {
    const t = setup()
    const episode = (number: number): ShareFile => ({ ...FILES[0], id: `e${number}`, path: `Show.S01E0${number}.mkv` })
    Object.assign(t.deps.storageGateways?.aliyundrive ?? {}, { listShareFiles: async () => [1, 2, 3].map(episode) })
    t.lookUp.mockResolvedValueOnce(null)
    vi.mocked(transferLookedUp).mockResolvedValueOnce({
      kind: 'landing-failed',
      saved: saved('e2'),
      sent: { md5: MD5 },
    })
    const copied = await copyShareByDigests(t.deps, 'secret', {
      ...INPUT,
      mediaKey: 'tmdb:tv:7',
      release: { ...INPUT.release, title: 'Show.S01.1080p.WEB-DL' },
      episodes: { seasonNumber: 1, episodeNumbers: [1, 2, 3] },
    })
    expect(copied?.episodeNumbers).toEqual([3])
    expect(t.rejected()).toEqual([saved('e2')])
    expect(t.filed()).toHaveLength(1)
  })

  it('tells nothing of a drive that refused before it judged the hashes', async () => {
    const t = setup()
    vi.mocked(transferLookedUp).mockResolvedValue({ kind: 'refused' })
    await expect(t.copy()).rejects.toThrow('The target drive refused the copy.')
    expect(t.tried()).toEqual([])
  })

  it('looks up under the same ids when the transfer is tried again [spec: downloads/hash-cache/look-ups/looked-up-once]', async () => {
    const t = setup()
    vi.mocked(transferLookedUp).mockResolvedValue({ kind: 'miss', sent: { md5: MD5 } })
    await t.copy()
    await t.copy()
    const ids = t.lookUp.mock.calls.map((call) => call[2])
    expect(ids).toHaveLength(4)
    expect(ids.slice(2)).toEqual(ids.slice(0, 2))
    expect(ids[0]).not.toBe(ids[1])
    expect(ids[0]).toMatch(/^[\da-f]{8}-[\da-f]{4}-8[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/u)
  })

  it('looks nothing up while reporting is off [spec: downloads/hash-cache/look-ups/no-look-ups-while-off]', async () => {
    const t = setup(hashCacheSettings({ isReporting: false }))
    await expect(t.copy()).rejects.toBeInstanceOf(ShareTransferUnavailableError)
    expect(t.lookUp).not.toHaveBeenCalled()
    expect(t.transfers.record()).toBeNull()
  })
})
