import type { CatalogEntry } from '@server/modules/library'
import { memoryCoverCollage, memoryPlaylists, memorySongs } from '@server/test-support/memory-music'
import { describe, expect, it } from 'vitest'
import type { CoverCollage } from '../ports'
import type { ShelfDeps } from './deps'
import {
  collageSources,
  givePlaylistCover,
  readPlaylistCollage,
  refreshPlaylistCover,
  refreshPlaylistCovers,
} from './playlist-cover'

function entry(itemId: string, posterPath: string | null): { item: CatalogEntry } {
  return {
    item: {
      itemId,
      type: 'Audio',
      tmdbId: null,
      title: itemId,
      episodeTitle: null,
      seasonNumber: null,
      episodeNumber: null,
      year: null,
      overview: null,
      rating: null,
      posterPath,
      backdropPath: null,
      runtimeTicks: null,
    },
  }
}

function fixture(collage: CoverCollage = memoryCoverCollage()) {
  const songs = memorySongs()
  const lists = memoryPlaylists(songs)
  const song = (externalId: string, coverUrl: string | null) =>
    songs.add({ provider: 'netease', externalId, coverUrl }).id
  const deps = { playlistsRepo: lists.repo, coverCollage: collage } as never as ShelfDeps
  return { deps, lists, song }
}

const address = (listId: string, ...covers: string[]) =>
  `https://airtrove.test/api/playlist-covers/${listId}/${encodeURIComponent(covers.join('|'))}.jpg`

describe('playlist collage [spec: playlists/collage-cover]', () => {
  it('draws the first four different covers, in order, a TMDB poster at the size of a cell', () => {
    expect(
      collageSources([
        entry('a', 'https://p1.music.126.net/a.jpg'),
        entry('b', null),
        entry('c', 'https://p1.music.126.net/a.jpg'),
        entry('d', '/poster.jpg'),
        entry('book', '/api/book-covers/douban?url=x'),
        entry('e', 'https://p1.music.126.net/e.jpg'),
        entry('f', 'https://p1.music.126.net/f.jpg'),
        entry('g', 'https://p1.music.126.net/g.jpg'),
      ]),
    ).toEqual([
      'https://p1.music.126.net/a.jpg',
      'https://image.tmdb.org/t/p/w342/poster.jpg',
      'https://p1.music.126.net/e.jpg',
      'https://p1.music.126.net/f.jpg',
    ])
  })

  it('points a playlist at the collage of what it holds, and follows its entries', async () => {
    const { deps, lists, song } = fixture()
    const list = await lists.repo.create({
      ownerUserId: 'user-1',
      name: 'Mix',
      itemIds: [song('1', 'https://img.test/1.jpg'), song('2', 'https://img.test/2.jpg')],
    })

    await refreshPlaylistCover(deps, list.id)
    expect((await lists.repo.get(list.id))?.coverUrl).toBe(
      address(list.id, 'https://img.test/1.jpg', 'https://img.test/2.jpg'),
    )

    await lists.repo.replace(list.id, [song('3', 'https://img.test/3.jpg')])
    await refreshPlaylistCover(deps, list.id)
    expect((await lists.repo.get(list.id))?.coverUrl).toBe(address(list.id, 'https://img.test/3.jpg'))

    await lists.repo.replace(list.id, [song('4', null)])
    await refreshPlaylistCover(deps, list.id)
    expect((await lists.repo.get(list.id))?.coverUrl).toBeNull()
  })

  it('keeps a cover the playlist was given', async () => {
    const { deps, lists, song } = fixture()
    const list = await lists.repo.create({
      ownerUserId: 'user-1',
      name: 'Synced',
      itemIds: [song('1', 'https://img.test/1.jpg')],
    })
    await lists.repo.setCover(list.id, 'https://p1.music.126.net/list.jpg')

    await refreshPlaylistCovers(deps)

    expect((await lists.repo.get(list.id))?.coverUrl).toBe('https://p1.music.126.net/list.jpg')
  })

  it("draws the collage once a playlist's source stops giving it a cover", async () => {
    const { deps, lists, song } = fixture()
    const list = await lists.repo.create({
      ownerUserId: 'user-1',
      name: 'Synced',
      itemIds: [song('1', 'https://img.test/1.jpg')],
    })
    await givePlaylistCover(deps, list.id, 'https://p1.music.126.net/list.jpg')
    expect((await lists.repo.get(list.id))?.coverUrl).toBe('https://p1.music.126.net/list.jpg')

    await givePlaylistCover(deps, list.id, null)

    expect((await lists.repo.get(list.id))?.coverUrl).toBe(address(list.id, 'https://img.test/1.jpg'))
  })

  it('keeps no address while the instance has no origin, so the web shows its entries instead', async () => {
    const { deps, lists, song } = fixture(memoryCoverCollage(null))
    const list = await lists.repo.create({
      ownerUserId: 'user-1',
      name: 'Mix',
      itemIds: [song('1', 'https://img.test/1.jpg')],
    })

    await refreshPlaylistCover(deps, list.id)

    expect((await lists.repo.get(list.id))?.coverUrl).toBeNull()
  })

  it('draws what a playlist holds now, falls back to its first cover, and finds nothing for an empty one', async () => {
    const { deps, lists, song } = fixture()
    const list = await lists.repo.create({
      ownerUserId: 'user-1',
      name: 'Mix',
      itemIds: [song('1', 'https://img.test/1.jpg'), song('2', 'https://img.test/2.jpg')],
    })
    const drawn = await readPlaylistCollage(deps, list.id)
    expect(drawn && 'image' in drawn ? await drawn.image.text() : null).toBe(
      'https://img.test/1.jpg|https://img.test/2.jpg',
    )

    const undrawable = { ...memoryCoverCollage(), compose: async () => null }
    expect(await readPlaylistCollage({ ...deps, coverCollage: undrawable }, list.id)).toEqual({
      fallback: 'https://img.test/1.jpg',
    })

    const empty = await lists.repo.create({ ownerUserId: 'user-1', name: 'Empty', itemIds: [] })
    expect(await readPlaylistCollage(deps, empty.id)).toBeNull()
    expect(await readPlaylistCollage(deps, 'missing')).toBeNull()
  })
})
