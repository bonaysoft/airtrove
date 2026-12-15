import { MetadataBusyError } from '@server/kernel/errors'
import { describe, expect, it, vi } from 'vitest'
import type { Deps } from './deps'
import { readRelatedMusicAlbums } from './related-albums'

const id = 'mb-a74b1b7f-71a5-4011-9441-d0b5e4122711'
const alias = 'mb-a74b1b7f-71a5-4011-9441-d0b5e4122712'

describe('the related shelf of an album page', () => {
  it('uses one composed discography for the related shelf, its studio albums and EPs, and keeps optional failures separate', async () => {
    const deps = {} as Deps
    const source = { artists: [{ id: null }, { id }], albumId: id, idAliases: [alias] } as never
    const studio = { primaryType: 'Album', secondaryTypes: [], appearance: false }
    const other = { ...studio, albumId: 'another' }
    const read = vi.fn(async () => ({
      albums: [
        { ...studio, albumId: id },
        { ...studio, albumId: alias },
        other,
        { ...studio, albumId: 'single', primaryType: 'Single' },
        { ...studio, albumId: 'live', secondaryTypes: ['Live'] },
        { ...studio, albumId: 'guest', appearance: true },
      ],
    }))
    Object.assign(deps, { artistAlbums: { read } })
    await expect(readRelatedMusicAlbums(deps, source)).resolves.toEqual([other])
    expect(read).toHaveBeenCalledExactlyOnceWith(id)
    read.mockRejectedValueOnce(new Error('offline'))
    await expect(readRelatedMusicAlbums(deps, source)).resolves.toEqual([])
    read.mockRejectedValueOnce(new MetadataBusyError(30))
    await expect(readRelatedMusicAlbums(deps, source)).rejects.toBeInstanceOf(MetadataBusyError)
    await expect(readRelatedMusicAlbums(deps, { artists: [] } as never)).resolves.toEqual([])
  })
})
