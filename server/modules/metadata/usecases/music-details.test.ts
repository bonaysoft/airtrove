import { expect, it, vi } from 'vitest'
import type { MusicReadDeps } from './music-details'
import { readMusicAlbum, readMusicRecording } from './music-details'

const mbid = 'a74b1b7f-71a5-4011-9441-d0b5e4122711'
const id = `mb-${mbid}`

it('routes albums, editions and songs by their respective identifiers [spec: music/get/albums/airmeta-edition]', async () => {
  const album = vi.fn(async () => ({ title: 'Album' }))
  const recording = vi.fn(async () => ({ title: 'Song' }))
  const deps = { musicDetail: { album, recording } } as unknown as MusicReadDeps
  await expect(readMusicAlbum(deps, `airmeta:album:${id}`)).resolves.toEqual({ title: 'Album' })
  expect(album).toHaveBeenLastCalledWith(id)
  await expect(readMusicAlbum(deps, `musicbrainz:release:${mbid}`)).resolves.toEqual({ title: 'Album' })
  expect(album).toHaveBeenLastCalledWith(mbid, true)
  await expect(readMusicRecording(deps, `airmeta:song:${id}`)).resolves.toEqual({ title: 'Song' })
  expect(recording).toHaveBeenCalledExactlyOnceWith(id)
})

it('rejects identifiers of the wrong resource type', () => {
  const deps = { musicDetail: {} } as MusicReadDeps
  expect(() => readMusicAlbum(deps, `airmeta:song:${id}`)).toThrow('Invalid album identifier')
  expect(() => readMusicAlbum(deps, `musicbrainz:release-group:${mbid}`)).toThrow('Invalid album identifier')
  expect(() => readMusicRecording(deps, `airmeta:album:${id}`)).toThrow('Invalid recording identifier')
  expect(() => readMusicRecording(deps, `musicbrainz:recording:${mbid}`)).toThrow('Invalid recording identifier')
})
