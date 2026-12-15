import { memoryMemberState, memoryPlaylists, memorySongs } from '@server/test-support/memory-music'
import type { MusicFavoriteTrackInput } from '@shared/types/shelf'
import { describe, expect, it, vi } from 'vitest'
import type { ShelfDeps } from './deps'
import { isSongKeptBy, listFavoriteSongs, removeFavoriteSong, setFavoriteSong, songItem } from './songs'

const neteaseSong: MusicFavoriteTrackInput = {
  provider: 'netease',
  externalId: '42',
  mediaKey: 'netease:track:42',
  title: 'Favorite Track',
  artists: ['Artist'],
  release: {
    id: 'release-1',
    provider: 'netease',
    externalId: 'album-1',
    title: 'Album',
    artists: ['Artist'],
    releaseDate: '2024-01-01',
    releaseType: 'album',
    providerReleaseType: 'Album',
    coverUrl: null,
    discNumber: 1,
    trackNumber: 1,
  },
  coverUrl: null,
  durationMs: 180_000,
  isrcs: [],
}

function createDeps() {
  const songs = memorySongs([
    { id: 'held-song', provider: 'musicbrainz', externalId: 'rec-held', title: 'Held', held: true },
  ])
  const playlists = memoryPlaylists(songs)
  const members = memoryMemberState()
  const deps = {
    songsRepo: songs.repo,
    playlistsRepo: playlists.repo,
    memberStateRepo: members.repo,
  } as unknown as ShelfDeps
  return { deps, songs, playlists, members }
}

describe('the item of a song a member likes', () => {
  it('names a MusicBrainz recording the songs do not know by the item the music kind makes for it', async () => {
    const { deps } = createDeps()
    const itemOf = vi.fn(async () => 'track-item')
    const withKinds = { ...deps, mediaKinds: { music: { library: { itemOf } } } } as unknown as ShelfDeps
    const recording = 'musicbrainz:recording:rec-new'
    expect(await songItem(withKinds, { mediaKey: recording })).toBe('track-item')
    expect(itemOf).toHaveBeenCalledWith(withKinds, recording)
  })
})

describe('liked songs [spec: music/library/liked-songs-are-favorites]', () => {
  it('likes a song as a favorite of its item, once, and makes no playlist', async () => {
    const { deps, playlists, members } = createDeps()
    await setFavoriteSong(deps, 'user-1', neteaseSong)
    const [liked] = (await listFavoriteSongs(deps, 'user-1', null)).items
    await setFavoriteSong(deps, 'user-1', neteaseSong)

    const { items, total } = await listFavoriteSongs(deps, 'user-1', null)
    expect(total).toBe(1)
    expect(items).toEqual([liked])
    expect(liked).toMatchObject({
      mediaKey: 'netease:track:42',
      title: 'Favorite Track',
      album: { mediaKey: null, title: 'Album' },
      durationSeconds: 180,
      held: false,
      musicbrainz: 'pending',
    })
    expect(playlists.lists.size).toBe(0)
    expect([...(members.marks.get('user-1')?.values() ?? [])].map((mark) => mark.favoritedAt)).toEqual([
      expect.any(Number),
    ])
  })

  it('lists a song a Jellyfin client marked as a favorite, latest first, a page at a time', async () => {
    const { deps, songs, members } = createDeps()
    const older = songs.add({ provider: 'netease', externalId: '1', title: 'Older' })
    const newer = songs.add({ provider: 'netease', externalId: '2', title: 'Newer' })
    members.mark('user-1', older.id, { favoritedAt: 1_000 })
    members.mark('user-1', newer.id, { favoritedAt: 2_000 })

    const first = await listFavoriteSongs(deps, 'user-1', { limit: 1, offset: 0 })
    expect(first.total).toBe(2)
    expect(first.items.map((song) => [song.title, song.favoritedAt])).toEqual([
      ['Newer', new Date(2_000).toISOString()],
    ])
    expect((await listFavoriteSongs(deps, 'user-1', { limit: 1, offset: 1 })).items.map((song) => song.title)).toEqual([
      'Older',
    ])
    expect((await listFavoriteSongs(deps, 'user-2', null)).items).toEqual([])
  })

  it('likes a MusicBrainz song on the item the catalog knows, and shows it held [spec: music/playlists/song-filed]', async () => {
    const { deps } = createDeps()
    await setFavoriteSong(deps, 'user-1', {
      ...neteaseSong,
      provider: 'musicbrainz',
      externalId: 'rec-held',
      mediaKey: 'musicbrainz:recording:rec-held',
    })
    expect((await listFavoriteSongs(deps, 'user-1', null)).items.map((song) => [song.title, song.held])).toEqual([
      ['Held', true],
    ])
  })

  it('unlikes a song by its media key, and permits repeated removal', async () => {
    const { deps } = createDeps()
    await removeFavoriteSong(deps, 'user-1', neteaseSong.mediaKey)
    await setFavoriteSong(deps, 'user-1', neteaseSong)
    await removeFavoriteSong(deps, 'user-1', neteaseSong.mediaKey)
    await removeFavoriteSong(deps, 'user-1', neteaseSong.mediaKey)
    expect(await listFavoriteSongs(deps, 'user-1', null)).toEqual({ items: [], total: 0 })
  })
})

describe('a song a member keeps', () => {
  it('is one they liked or one on a playlist of their own', async () => {
    const { deps, songs, playlists, members } = createDeps()
    const liked = songs.add({ provider: 'netease', externalId: '1' })
    const listed = songs.add({ provider: 'netease', externalId: '2' })
    const other = songs.add({ provider: 'netease', externalId: '3' })
    members.mark('user-1', liked.id, { favoritedAt: 1 })
    await playlists.repo.create({ ownerUserId: 'user-1', name: 'Road trip', itemIds: [listed.id] })
    await playlists.repo.create({ ownerUserId: 'user-2', name: 'Theirs', itemIds: [other.id] })

    expect(await isSongKeptBy(deps, 'user-1', liked.id)).toBe(true)
    expect(await isSongKeptBy(deps, 'user-1', listed.id)).toBe(true)
    expect(await isSongKeptBy(deps, 'user-1', other.id)).toBe(false)
    expect(await isSongKeptBy(deps, 'user-2', liked.id)).toBe(false)
  })
})
