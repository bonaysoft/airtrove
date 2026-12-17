import { MetadataBusyError } from '@server/kernel/errors'
import type { DueMusicArtwork } from '@server/modules/library'
import type { CheckMusicArtwork } from '@server/modules/metadata'
import { createMemorySiteSettings } from '@server/modules/platform'
import { describe, expect, it, vi } from 'vitest'
import { ARTWORK_BATCH_LIMIT, backfillMusicArtwork } from './album-covers'
import type { ShelfDeps as Deps } from './deps'

const day = 86_400_000
const album: DueMusicArtwork = {
  itemId: 'held',
  airmetaId: '01a27d59-7375-71df-b87e-44511c2ac5d0',
  kind: 'album',
  current: 'https://cover/old',
  updatedAt: 1,
}
const replacement = { status: 'verified' as const, url: 'https://cover/new' }

describe('held album cover refresh', () => {
  function fixture() {
    const listDue = vi.fn(async () => [album])
    const record = vi.fn(async () => {})
    const read = vi.fn<CheckMusicArtwork>().mockResolvedValue(replacement)
    const siteSettings = createMemorySiteSettings()
    const raise = vi.spyOn(siteSettings, 'raise')
    const acquire = vi.fn(async () => true)
    const release = vi.fn(async () => {})
    const deps = {
      checkMusicArtwork: read,
      musicArtworkRepo: { listDue },
      musicLibraryRepo: { recordArtwork: record },
      siteSettings,
      leases: { acquire, release },
    } as unknown as Deps
    return { deps, read, acquire, release, listDue, record, raise }
  }

  it('reads due artwork under a lease and stores the verified cover on the album', async () => {
    const { deps, read, release, listDue, record } = fixture()
    await backfillMusicArtwork(deps, 100)
    expect(listDue).toHaveBeenCalledWith(100, ARTWORK_BATCH_LIMIT)
    expect(read).toHaveBeenCalledWith('album', album.airmetaId, album.current)
    expect(record).toHaveBeenCalledWith(album, replacement, 100, 100 + 7 * day)
    expect(release).toHaveBeenCalledOnce()
  })

  it('refreshes the cover of a saved album no file holds, on its own catalog item', async () => {
    const { deps, listDue, record } = fixture()
    const saved = { ...album, itemId: 'saved' }
    listDue.mockResolvedValueOnce([saved])
    await backfillMusicArtwork(deps, 100)
    expect(record).toHaveBeenCalledExactlyOnceWith(saved, replacement, 100, 100 + 7 * day)
  })

  it('retains the old picture on a missing or failed response and retries the next day [spec: music/library/held-cover-follows-airmeta]', async () => {
    const { deps, read, record } = fixture()
    read.mockResolvedValueOnce({ status: 'missing' })
    read.mockRejectedValueOnce(new Error('upstream unavailable'))
    for (let i = 0; i < 2; i++) await backfillMusicArtwork(deps, 100)
    expect(record.mock.calls).toEqual([
      [album, { status: 'missing' }, 100, 100 + day],
      [album, { status: 'unavailable' }, 100, 100 + day],
    ])
  })

  it('checks art even when the album has no edition and never reads a track list [spec: music/library/held-cover-follows-airmeta]', async () => {
    const { deps, record } = fixture()
    const metadata = vi.fn()
    Object.assign(deps, { musicDetail: { album: metadata } })
    await backfillMusicArtwork(deps, 100)
    expect(metadata).not.toHaveBeenCalled()
    expect(record).toHaveBeenCalledExactlyOnceWith(album, replacement, 100, 100 + 7 * day)
  })

  it('stops when the lease is held or AirMeta asks for a cooldown', async () => {
    const { deps, read, listDue, record, acquire, raise } = fixture()
    acquire.mockResolvedValueOnce(false)
    await backfillMusicArtwork(deps, 100)
    expect(listDue).not.toHaveBeenCalled()
    listDue.mockResolvedValueOnce([album, { ...album, itemId: 'later' }])
    read.mockRejectedValueOnce(new MetadataBusyError(30))
    await backfillMusicArtwork(deps, 100)
    expect(raise).toHaveBeenCalledWith('metadata_busy_until', expect.any(Number), expect.any(Number))
    expect((raise.mock.calls[0]![1] as number) - raise.mock.calls[0]![2]).toBe(30_000)
    await backfillMusicArtwork(deps, 101)
    expect(record).not.toHaveBeenCalled()
    expect(read).toHaveBeenCalledOnce()
  })

  it('reports a failed write and releases the lease so the row remains due', async () => {
    const { deps, record, release } = fixture()
    record.mockRejectedValueOnce(new Error('write failed'))
    await expect(backfillMusicArtwork(deps, 100)).rejects.toThrow('write failed')
    expect(release).toHaveBeenCalledOnce()
  })
})
