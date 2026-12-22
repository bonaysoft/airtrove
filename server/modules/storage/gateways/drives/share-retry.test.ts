import { afterEach, describe, expect, it, vi } from 'vitest'
import type { CopyProgress, StorageConfig } from '../../ports'
import {
  type DriveClient,
  type DriveEntry,
  DriveError,
  type DriveShare,
  SaveUnconfirmedError,
  saveUnconfirmed,
} from './client'
import { openDriveShare } from './share'

const config = { kind: 'quark', bucket: 'drive', credentials: { driveSession: 'cookie' } } as StorageConfig
const input = { url: 'https://pan.quark.cn/s/test?pwd=1234' }
const video = {
  id: 'shared',
  name: 'Film.mkv',
  folder: false,
  sizeBytes: 99,
  revision: 'v1',
  digest: { algorithm: 'md5' as const, value: 'a'.repeat(32) },
  extra: { shareToken: 'private' },
}
const folder = { id: 'folder', name: 'Collection', folder: true, sizeBytes: 0 }
const copy = { ...video, id: 'copy' }
const key = 'Renamed.mkv'

afterEach(() => vi.useRealTimers())

it('rethrows a drive error as an unconfirmed save keeping its reason, detail and cause', async () => {
  const cause = new Error('provider detail')
  const error = await saveUnconfirmed(Promise.reject(new DriveError('rejected', 'out of space', { cause }))).catch(
    (thrown: unknown) => thrown,
  )
  expect(error).toBeInstanceOf(SaveUnconfirmedError)
  expect(error).toMatchObject({ name: 'DriveError', reason: 'rejected', detail: 'out of space' })
  expect((error as SaveUnconfirmedError).cause).toBe(cause)
})

it('leaves a failure that is not a drive error unchanged', async () => {
  const failure = new Error('boom')
  await expect(saveUnconfirmed(Promise.reject(failure))).rejects.toBe(failure)
})

function setup() {
  const disk: DriveEntry[] = []
  const save = vi.fn<DriveShare['save']>(async () => {
    disk.push({ ...copy })
  })
  const rename = vi.fn(async (item: DriveEntry, name: string) => {
    item.name = name
  })
  const share: DriveShare = {
    rootId: 'source',
    list: async (id) => ({
      items: id === 'source' ? [folder] : [video, { ...video, id: 'other', name: 'Unrelated.mkv' }],
      next: null,
    }),
    save,
    digests: vi.fn(),
  }
  const api: DriveClient = {
    rootId: 'target',
    list: async () => ({ items: disk, next: null }),
    createFolder: vi.fn(),
    rename,
    download: vi.fn(),
    openShare: vi.fn(async () => share),
  }
  const open = openDriveShare(() => api)
  return { api, share, open, disk, save, rename }
}

describe('a share save the drive refused [spec: cloud-drives/refused-save-asked-again]', () => {
  it.each([
    'rejected',
    'share',
    'conflict',
    'authorization',
  ] as const)('records a refused save as refused and rethrows the drive error (%s)', async (reason) => {
    const { open, save } = setup()
    save.mockRejectedValueOnce(new DriveError(reason, 'out of space'))
    const session = await open(config, input)
    const checkpoints: CopyProgress[] = []
    const error = await session
      .copy(session.files[0], key, undefined, async (next) => {
        checkpoints.push(next)
      })
      .then(
        () => null,
        (thrown: unknown) => thrown,
      )
    expect(error).toMatchObject({ reason, detail: 'out of space' })
    expect(checkpoints).toEqual([{ phase: 'saving' }, { phase: 'saving', refused: true }])
  })

  it('asks the drive to save again on retry and completes once it accepts', async () => {
    const { open, save, disk, rename } = setup()
    save.mockRejectedValueOnce(new DriveError('rejected', 'out of space'))
    const session = await open(config, input)
    const file = session.files[0]
    const first: CopyProgress[] = []
    await expect(
      session.copy(file, key, undefined, async (next) => {
        first.push(next)
      }),
    ).rejects.toMatchObject({ reason: 'rejected', detail: 'out of space' })
    const retry: CopyProgress[] = []
    await session.copy(file, key, first.at(-1), async (next) => {
      retry.push(next)
    })
    expect(save).toHaveBeenCalledTimes(2)
    expect(retry).toEqual([{ phase: 'saving' }, { phase: 'saved', id: 'copy' }, { phase: 'verified', id: 'copy' }])
    expect(disk[0]).toEqual({ ...copy, name: key })
    expect(rename).toHaveBeenCalledOnce()
  })

  it('adopts a provable copy already at the destination after a refusal without saving again', async () => {
    const { open, disk, save, rename } = setup()
    disk.push({ ...copy })
    const session = await open(config, input)
    const checkpoints: CopyProgress[] = []
    await session.copy(session.files[0], key, { phase: 'saving', refused: true }, async (next) => {
      checkpoints.push(next)
    })
    expect(save).not.toHaveBeenCalled()
    expect(rename).toHaveBeenCalledOnce()
    expect(checkpoints).toEqual([
      { phase: 'saved', id: 'copy' },
      { phase: 'verified', id: 'copy' },
    ])
    expect(disk[0]).toEqual({ ...copy, name: key })
  })

  it('reconciles an unprovable or different same-name copy after a refusal without saving again', async () => {
    for (const [file, reason] of [
      [{ ...copy, digest: undefined }, 'pending'],
      [{ ...copy, sizeBytes: 1 }, 'conflict'],
    ] as const) {
      const { open, disk, save, rename } = setup()
      disk.push(file)
      const session = await open(config, input)
      const checkpoint = vi.fn()
      await expect(
        session.copy(session.files[0], key, { phase: 'saving', refused: true }, checkpoint),
      ).rejects.toMatchObject({ reason })
      expect(save).not.toHaveBeenCalled()
      expect(rename).not.toHaveBeenCalled()
      expect(checkpoint).not.toHaveBeenCalled()
    }
  })

  it('refuses an unrelated file already holding the target name after a refusal without saving', async () => {
    const { open, disk, save } = setup()
    disk.push({ ...copy, id: 'unrelated', name: key })
    const session = await open(config, input)
    const checkpoint = vi.fn()
    await expect(
      session.copy(session.files[0], key, { phase: 'saving', refused: true }, checkpoint),
    ).rejects.toMatchObject({ reason: 'conflict' })
    expect(save).not.toHaveBeenCalled()
    expect(checkpoint).not.toHaveBeenCalled()
  })

  it('creates the destination folder again when it disappeared after a refusal', async () => {
    const { api, open, disk, save } = setup()
    const session = await open(config, input)
    const file = session.files[0]
    const parents: DriveEntry[] = [folder]
    api.list = async (id) => ({ items: id === api.rootId ? parents : disk, next: null })
    api.createFolder = vi.fn(async () => {
      parents.push(folder)
      return folder.id
    })
    save.mockRejectedValueOnce(new DriveError('rejected'))
    const target = 'Collection/Renamed.mkv'
    const first: CopyProgress[] = []
    await expect(
      session.copy(file, target, undefined, async (next) => {
        first.push(next)
      }),
    ).rejects.toMatchObject({ reason: 'rejected' })
    expect(api.createFolder).not.toHaveBeenCalled()
    parents.length = 0
    const retry: CopyProgress[] = []
    await session.copy(file, target, first.at(-1), async (next) => {
      retry.push(next)
    })
    expect(api.createFolder).toHaveBeenCalledOnce()
    expect(save).toHaveBeenLastCalledWith('folder', [video], 'folder')
    expect(retry).toEqual([{ phase: 'saving' }, { phase: 'saved', id: 'copy' }, { phase: 'verified', id: 'copy' }])
    expect(disk[0]).toEqual({ ...copy, name: key })
  })

  it('accepts a just-saved copy with no comparable digest after a refusal', async () => {
    const { open, share, save, disk } = setup()
    const noDigest = { ...video, digest: undefined }
    share.list = async (id) => ({ items: id === 'source' ? [folder] : [noDigest], next: null })
    save.mockImplementationOnce(async () => {
      disk.push({ ...copy, digest: undefined })
    })
    const session = await open(config, input)
    const checkpoints: CopyProgress[] = []
    await session.copy(session.files[0], key, { phase: 'saving', refused: true }, async (next) => {
      checkpoints.push(next)
    })
    expect(save).toHaveBeenCalledOnce()
    expect(checkpoints.at(-1)).toEqual({ phase: 'verified', id: 'copy' })
    expect(disk[0]).toEqual({ ...copy, name: key, digest: undefined })
  })
})

describe('a share save the drive never answered [spec: cloud-drives/unanswered-save-not-repeated]', () => {
  it.each([
    ['unavailable', new DriveError('unavailable')],
    ['invalid', new DriveError('invalid')],
    ['pending', new DriveError('pending')],
    ['plain error', new Error('boom')],
    ['unconfirmed rejection', new SaveUnconfirmedError('rejected')],
  ] as const)('does not mark %s as refused and does not save again on retry', async (_name, failure) => {
    const { open, save } = setup()
    save.mockRejectedValueOnce(failure)
    const session = await open(config, input)
    const file = session.files[0]
    const first: CopyProgress[] = []
    await expect(
      session.copy(file, key, undefined, async (next) => {
        first.push(next)
      }),
    ).rejects.toBeInstanceOf(DriveError)
    expect(first.at(-1)).toEqual({ phase: 'saving' })
    await expect(session.copy(file, key, first.at(-1), vi.fn())).rejects.toMatchObject({ reason: 'pending' })
    expect(save).toHaveBeenCalledOnce()
  })

  it('does not mark a lost reply after a refusal as refused, so a third copy does not save', async () => {
    const { open, save } = setup()
    save.mockRejectedValueOnce(new DriveError('rejected')).mockRejectedValueOnce(new DriveError('unavailable'))
    const session = await open(config, input)
    const file = session.files[0]
    const first: CopyProgress[] = []
    await expect(
      session.copy(file, key, undefined, async (next) => {
        first.push(next)
      }),
    ).rejects.toMatchObject({ reason: 'rejected' })
    const retry: CopyProgress[] = []
    await expect(
      session.copy(file, key, first.at(-1), async (next) => {
        retry.push(next)
      }),
    ).rejects.toMatchObject({ reason: 'unavailable' })
    expect(retry.at(-1)).toEqual({ phase: 'saving' })
    await expect(session.copy(file, key, retry.at(-1), vi.fn())).rejects.toMatchObject({ reason: 'pending' })
    expect(save).toHaveBeenCalledTimes(2)
  })

  it('asks the drive again only once an unanswered save is an hour old', async () => {
    const now = 1_800_000_000_000
    const hour = 60 * 60_000
    vi.useFakeTimers({ now })

    const recent = setup()
    const recentSession = await recent.open(config, input)
    await expect(
      recentSession.copy(recentSession.files[0], key, { phase: 'saving', at: now - hour + 1 }, vi.fn()),
    ).rejects.toMatchObject({ reason: 'pending' })
    expect(recent.save).not.toHaveBeenCalled()

    const corrupt = setup()
    const corruptSession = await corrupt.open(config, input)
    await expect(
      corruptSession.copy(corruptSession.files[0], key, { phase: 'saving', at: '0' as unknown as number }, vi.fn()),
    ).rejects.toMatchObject({ reason: 'pending' })
    expect(corrupt.save).not.toHaveBeenCalled()

    const aged = setup()
    const agedSession = await aged.open(config, input)
    const checkpoints: CopyProgress[] = []
    await agedSession.copy(agedSession.files[0], key, { phase: 'saving', at: now - hour }, async (next) => {
      checkpoints.push(next)
    })
    expect(aged.save).toHaveBeenCalledOnce()
    expect(checkpoints).toEqual([
      { phase: 'saving' },
      { phase: 'saved', id: 'copy' },
      { phase: 'verified', id: 'copy' },
    ])
    expect(aged.disk[0]).toEqual({ ...copy, name: key })

    const present = setup()
    present.disk.push({ ...copy })
    const presentSession = await present.open(config, input)
    await presentSession.copy(presentSession.files[0], key, { phase: 'saving', at: now - hour }, vi.fn())
    expect(present.save).not.toHaveBeenCalled()
    expect(present.disk[0]).toEqual({ ...copy, name: key })
  })
})
