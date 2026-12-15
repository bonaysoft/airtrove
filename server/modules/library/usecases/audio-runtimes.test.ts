import type { Leases } from '@server/modules/platform'
import type { StorageRecord } from '@server/modules/storage'
import { describe, expect, it, vi } from 'vitest'
import type { LibraryCatalog } from '../ports'
import { backfillAudioRuntimes } from './audio-runtimes'

function fixture(pagesByStorage: Record<string, number>) {
  const backfill = vi.fn<NonNullable<LibraryCatalog['backfillAudioRuntimes']>>(async (storageId, after) => {
    const page = after === undefined ? 1 : Number(after) + 1
    return { updated: 8, next: page < pagesByStorage[storageId]! ? String(page) : undefined }
  })
  const leases: Leases = {
    acquire: vi.fn(async () => true),
    release: vi.fn(async () => {}),
    purgeExpired: vi.fn(async () => 0),
  }
  const deps = {
    libraryCatalog: { backfillAudioRuntimes: backfill } as unknown as LibraryCatalog,
    leases,
    storagesRepo: {
      listEnabled: async () => Object.keys(pagesByStorage).map((id) => ({ id }) as StorageRecord),
    } as never,
  }
  return { deps, backfill, leases }
}

describe('filling in the durations of tracks filed earlier', () => {
  it('pages through each enabled storage until its tracks are read', async () => {
    const { deps, backfill, leases } = fixture({ zpan: 2, drive: 3 })
    expect(await backfillAudioRuntimes(deps)).toEqual({ updated: 40 })
    expect(backfill.mock.calls).toEqual([
      ['zpan', undefined],
      ['zpan', '1'],
      ['drive', undefined],
      ['drive', '1'],
      ['drive', '2'],
    ])
    expect(leases.release).toHaveBeenCalledOnce()
  })

  it('stops after sixteen pages in one run, so a large library is read over several runs', async () => {
    const { deps, backfill, leases } = fixture({ drive: 40 })
    expect(await backfillAudioRuntimes(deps)).toEqual({ updated: 128 })
    expect(backfill).toHaveBeenCalledTimes(16)
    expect(leases.release).toHaveBeenCalledOnce()
  })

  it('reads nothing while another run holds the lease', async () => {
    const { deps, backfill, leases } = fixture({ drive: 1 })
    vi.mocked(leases.acquire).mockResolvedValue(false)
    expect(await backfillAudioRuntimes(deps)).toEqual({ updated: 0 })
    expect(backfill).not.toHaveBeenCalled()
  })
})
