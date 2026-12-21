import { describe, expect, it, vi } from 'vitest'
import type { StorageConfig } from '../../ports'
import { type DriveClient, DriveError, type DriveShare } from './client'
import { openDriveShare } from './share'

const config = { kind: 'quark', bucket: 'drive', credentials: { driveSession: 'cookie' } } as StorageConfig
const input = { url: 'https://pan.quark.cn/s/test?pwd=1234' }
const video = { id: 'shared', name: 'Film.mkv', folder: false, sizeBytes: 99, revision: 'v1' }
const folder = { id: 'folder', name: 'Collection', folder: true, sizeBytes: 0 }

describe('a share save the destination never lists [spec: cloud-drives/share-save-refusal-named]', () => {
  it('names a save the drive accepted without a receipt that is not listed in the destination', async () => {
    const save = vi.fn<DriveShare['save']>(async () => undefined)
    const share: DriveShare = {
      rootId: 'source',
      list: async (id) => ({ items: id === 'source' ? [folder] : [video], next: null }),
      save,
    }
    const api: DriveClient = {
      rootId: 'target',
      list: async () => ({ items: [], next: null }),
      createFolder: vi.fn(),
      rename: vi.fn(),
      download: vi.fn(),
      openShare: vi.fn(async () => share),
    }
    const session = await openDriveShare(() => api)(config, input)
    const file = session.files[0]
    if (!file) throw new Error('expected one listed file')

    const error = await session.copy(file, 'Renamed.mkv', undefined, vi.fn()).then(
      () => null,
      (thrown: unknown) => thrown,
    )

    expect(save).toHaveBeenCalledOnce()
    expect(error).toBeInstanceOf(DriveError)
    const drive = error as DriveError
    expect(drive.reason).toBe('pending')
    expect(drive.detail).toBeUndefined()
    const inner = drive.cause instanceof DriveError ? drive.cause : null
    expect(inner?.cause instanceof Error ? inner.cause.message : '').toBe(
      'The drive accepted the save, but the saved copy is not listed in the destination folder.',
    )
  })
})
