import { subscriptionRecord } from '@server/modules/subscriptions/testing'
import { describe, expect, it, vi } from 'vitest'
import { readMusicPageState } from './composed-pages'
import type { Deps } from './deps'

const id = 'a74b1b7f-71a5-4011-9441-d0b5e4122711'
const artist = `musicbrainz:artist:${id}`
const album = `musicbrainz:release-group:${id}`
const song = `musicbrainz:recording:${id}`
const alias = 'musicbrainz:release-group:a74b1b7f-71a5-4011-9441-d0b5e4122712'
const other = 'musicbrainz:release-group:00000000-0000-4000-8000-000000000001'
const played = 'musicbrainz:release-group:00000000-0000-4000-8000-000000000002'
const links = { trackStream: (id: string) => `/stream/${id}` }

function fixture() {
  const listForRequester = vi.fn(async () => [
    { id: 'rejected', status: 'rejected' },
    { id: 'active', status: 'approved' },
  ])
  const listTracks = vi.fn(async () => [
    {
      id: 'file',
      createdAt: 0,
      recordingKey: song,
      discNumber: 1,
      trackNumber: 1,
      format: 'flac',
      album: { id: 'album', albumKey: album, artistKey: artist, genres: [], tracks: [], createdAt: 0 },
    },
  ])
  const listMarked = vi.fn(async () => ({
    rows: [
      { mediaKey: alias, favoritedAt: 1 },
      { mediaKey: other, favoritedAt: 2 },
      { mediaKey: played, favoritedAt: null },
    ],
    total: 3,
  }))
  const entries = vi.fn(async () => ({ rows: [{ itemId: 'song-item', favoritedAt: 1 }], total: 1 }))
  const deps = {
    requestsRepo: {
      listForRequester,
      listForItems: listForRequester,
      listOpenOfTypes: vi.fn(async () => []),
    },
    subscriptionsRepo: {
      find: vi.fn(async () =>
        subscriptionRecord({
          id: 'follow',
          userId: 'member',
          source: 'artist',
          sourceKey: artist,
          itemId: 'artist-item',
          action: 'request',
          scope: 'new',
        }),
      ),
    },
    libraryCatalog: {
      views: vi.fn(async () => new Map([['artist-item', { title: 'Radiohead', imageUrl: null }]])),
    },
    musicLibraryRepo: { listTracks },
    memberStateRepo: { listMarked, favoriteSongs: entries },
    songsRepo: { list: vi.fn(async () => [songRecord(song)]) },
  } as unknown as Deps
  return { deps, listForRequester, listTracks, listMarked, entries }
}

describe('music detail member state', () => {
  it('combines album inventory, requests for both IDs, saved state, and favorites', async () => {
    const f = fixture()
    await expect(readMusicPageState(f.deps, 'member', album, alias, artist, links)).resolves.toMatchObject({
      request: { id: 'active' },
      tracks: [{ id: 'file', streamUrl: '/stream/file' }],
      heldAlbum: { mediaKey: album },
      artistAlbums: [{ mediaKey: album }],
      savedAlbumKeys: [alias],
      favoriteKeys: [song],
    })
    expect(f.deps.requestsRepo.listForItems).toHaveBeenCalledWith('member', [album, alias])
    expect(f.listMarked).toHaveBeenCalledWith('member', { types: ['MusicAlbum'], status: 'all' }, null)
    expect(f.entries).toHaveBeenCalledOnce()
  })

  it('looks up only the recording inventory and its request on a song', async () => {
    const f = fixture()
    f.listForRequester.mockResolvedValueOnce([])
    await expect(readMusicPageState(f.deps, 'member', song, undefined, undefined, links)).resolves.toMatchObject({
      request: null,
      tracks: [{ recordingKey: song }],
      artistAlbums: [],
      savedAlbumKeys: [],
      favoriteKeys: [],
    })
    expect(f.listTracks).toHaveBeenCalledExactlyOnceWith(undefined, song)
    expect(f.listMarked).not.toHaveBeenCalled()
    expect(f.entries).not.toHaveBeenCalled()
  })

  it('loads the artist’s held and saved album views and the member’s follow, without fetching favorites', async () => {
    const f = fixture()
    await expect(readMusicPageState(f.deps, 'member', artist, undefined, undefined, links)).resolves.toMatchObject({
      request: null,
      follow: { subjectKey: artist, mode: 'auto', scope: 'new', title: 'Radiohead' },
      heldAlbum: null,
      artistAlbums: [{ mediaKey: album }],
      savedAlbumKeys: [alias, other],
      tracks: [{ id: 'file', recordingKey: song, albumKey: album }],
      favoriteKeys: [],
    })
    expect(f.entries).not.toHaveBeenCalled()
  })
})

function songRecord(mediaKey: string) {
  return {
    id: 'song-item',
    provider: 'musicbrainz',
    externalId: mediaKey,
    mediaKey,
    title: 'Song',
    artists: [],
    album: null,
    coverUrl: null,
    durationMs: null,
    held: true,
    musicbrainz: { status: 'matched', recordingKey: mediaKey, albumKey: null },
  }
}
