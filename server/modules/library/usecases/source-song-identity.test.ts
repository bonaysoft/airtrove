import { MetadataPendingError } from '@server/kernel/errors'
import { memorySongs } from '@server/test-support/memory-music'
import { expect, it, vi } from 'vitest'
import { identifySourceSong } from './source-song-identity'

it('uses only the source track id and keeps a positive answer for future filing', async () => {
  const songs = memorySongs()
  const track = songs.add({ provider: 'netease', externalId: '501', title: 'One' })
  const get = vi.fn(async () => ({
    airmeta: { song: 'am-song', album: 'am-album', artist: null },
    title: 'One',
    artist: null,
  }))
  const deps = { songsRepo: songs.repo, events: { publish: vi.fn() }, musicIds: { get, match: vi.fn() } }

  const identity = { songKey: 'airmeta:song:am-song', albumKey: 'airmeta:album:am-album' }
  await expect(identifySourceSong(deps, track)).resolves.toEqual(identity)
  expect(get).toHaveBeenCalledExactlyOnceWith({ source: 'netease', type: 'track', id: '501' })
  const stored = await songs.repo.get(track.id)
  expect(stored).toMatchObject({ identity })
  await expect(identifySourceSong(deps, stored!)).resolves.toEqual(identity)
  expect(get).toHaveBeenCalledOnce()
})

it('retries incomplete identity and never records it as an identified song', async () => {
  const songs = memorySongs()
  const track = songs.add({ provider: 'netease', externalId: '501' })
  const get = vi
    .fn()
    .mockResolvedValueOnce(null)
    .mockResolvedValueOnce({ airmeta: { song: 'am-song', album: null } })
    .mockRejectedValueOnce(new MetadataPendingError(23))
  const deps = { songsRepo: songs.repo, events: { publish: vi.fn() }, musicIds: { get, match: vi.fn() } }
  await expect(identifySourceSong(deps, track)).rejects.toEqual(new MetadataPendingError(60))
  await expect(identifySourceSong(deps, track)).rejects.toEqual(new MetadataPendingError(60))
  await expect(identifySourceSong(deps, track)).rejects.toEqual(new MetadataPendingError(23))
  expect(await songs.repo.get(track.id)).toMatchObject({ identity: { songKey: null, albumKey: null } })
  await expect(
    identifySourceSong(deps, { ...track, source: { ...track.source!, provider: 'unsupported' } }),
  ).resolves.toBeNull()
  await expect(identifySourceSong({ songsRepo: songs.repo, events: deps.events }, track)).resolves.toBeNull()
  expect(get).toHaveBeenCalledTimes(3)
})
