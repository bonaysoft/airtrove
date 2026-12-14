import { describe, expect, it, vi } from 'vitest'
import type { LibraryKindDeps } from './kind'
import { createMusicLibraryKind } from './music'

const GROUP = 'b1392450-e666-3926-a536-22c65f834433'
const RECORDING = 'a3e1b7a9-0c1b-4f3c-9c0e-2d2b9b0f6a12'
const ALBUM_KEY = `musicbrainz:release-group:${GROUP}`
const SONG_KEY = `musicbrainz:recording:${RECORDING}`

function setup(catalogued: Record<string, string>) {
  const reads = { musicAlbum: vi.fn(), musicRecording: vi.fn() }
  const describe = vi.fn(async () => ['described'])
  const findAlbum = vi.fn(async () => null)
  const find = vi.fn(async (key: { externalId: string }) => catalogued[key.externalId] ?? null)
  const deps = { libraryCatalog: { describe, find }, musicLibraryRepo: { findAlbum } } as unknown as LibraryKindDeps
  return { kind: createMusicLibraryKind(reads), deps, reads, describe, find }
}

describe('the item of an album or a song', () => {
  it('is the one the catalog already holds, read and described no further', async () => {
    const { kind, deps, reads, describe, find } = setup({ [GROUP]: 'album-item', [RECORDING]: 'track-item' })
    expect(await kind.itemOf(deps, ALBUM_KEY)).toBe('album-item')
    expect(await kind.itemOf(deps, SONG_KEY, { card: { title: 'Paranoid Android' } })).toBe('track-item')
    expect(find.mock.calls.map(([key]) => key)).toEqual([kind.itemKey(ALBUM_KEY), kind.itemKey(SONG_KEY)])
    expect(reads.musicAlbum).not.toHaveBeenCalled()
    expect(reads.musicRecording).not.toHaveBeenCalled()
    expect(describe).not.toHaveBeenCalled()
  })

  it('reads an album the catalog does not hold', async () => {
    const { kind, deps, reads } = setup({})
    reads.musicAlbum.mockRejectedValue(new Error('read'))
    await expect(kind.itemOf(deps, ALBUM_KEY)).rejects.toThrow('read')
    expect(reads.musicAlbum).toHaveBeenCalledWith(deps, ALBUM_KEY)
  })

  it('places a song read for a request even when the catalog holds its recording', async () => {
    const { kind, deps, find, describe } = setup({ [RECORDING]: 'track-item' })
    const song = { title: 'Paranoid Android', durationMs: 2000, artists: [], album: null }
    expect(await kind.itemOf(deps, SONG_KEY, { read: { song } as never })).toBe('described')
    expect(find).not.toHaveBeenCalled()
    expect(describe).toHaveBeenCalledOnce()
  })

  it('refuses a key that is neither an album nor a song', async () => {
    const { kind, deps, find } = setup({})
    await expect(kind.itemOf(deps, 'tmdb:movie:1')).rejects.toThrow('Not an album or song key')
    expect(find).not.toHaveBeenCalled()
  })
})
