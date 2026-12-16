import { createMemoryLibraryCatalog } from '@server/modules/library/testing'
import { memorySongs } from '@server/test-support/memory-music'
import { plainlyRequested } from '@server/test-support/requested-items'
import { describe, expect, it, vi } from 'vitest'
import { createMemoryRequestsRepo } from '../testing'
import type { Deps } from './deps'
import { requestIndexTrack } from './music-index'

const actor = { isAdmin: true, userId: 'admin' }
const indexOrigin = 'https://music.test'
const selected = { q: 'Paranoid Android', source: 'netease', id: '123' }
const answer = {
  source: 'netease',
  id: '123',
  title: 'Paranoid Android',
  artists: ['Radiohead'],
  album: 'OK Computer',
  durationMs: 383000,
}
const connected = { enabled: true, status: 'connected', indexOrigin }
function setup(source: typeof connected | null = connected) {
  const libraryCatalog = createMemoryLibraryCatalog()
  const songs = memorySongs()
  const enqueue = vi.fn()
  const search = vi.fn(async () => [{ ...answer, id: '3' }, { ...answer, source: 'qqmusic' }, answer])
  const findByPlatform = vi.fn(async () => source)
  const record = vi.spyOn(songs.repo, 'record')
  const deps = {
    libraryCatalog,
    mediaKinds: plainlyRequested(),
    requestsRepo: createMemoryRequestsRepo(libraryCatalog),
    songsRepo: songs.repo,
    musicIndex: { url: indexOrigin, search },
    musicSourcesRepo: { findByPlatform },
    requestFulfilmentQueue: { enqueue },
  } as unknown as Deps
  return { deps, record, search, findByPlatform, enqueue }
}

describe('requesting a music index result', () => {
  it('gets only the matching source and track, preserves the supplied tags, and enqueues a regular direct song request', async () => {
    const { deps, record, search, findByPlatform, enqueue } = setup()
    const result = await requestIndexTrack(deps, actor, selected)
    expect(search).toHaveBeenCalledWith(selected.q)
    expect(findByPlatform).toHaveBeenCalledWith('netease')
    expect(record).toHaveBeenCalledExactlyOnceWith([
      {
        provider: 'netease',
        externalId: '123',
        title: answer.title,
        artists: answer.artists,
        originalAlbum: answer.album,
        durationMs: answer.durationMs,
        coverUrl: null,
        album: null,
      },
    ])
    expect(result).toMatchObject({
      mediaKey: 'netease:track:123',
      sourceTrackId: 'song-1',
      status: 'approved',
      requestedByUserId: 'admin',
      asked: { markOnDescribe: true },
    })
    expect(enqueue).toHaveBeenCalledExactlyOnceWith({ requestId: result.id, directSong: true })
    await expect(requestIndexTrack(deps, actor, selected)).rejects.toThrow('already been requested')
    expect(record).toHaveBeenCalledTimes(1)
    expect(enqueue).toHaveBeenCalledTimes(1)
  })
  it('preserves an existing catalog song, its album and its original source', async () => {
    const { deps } = setup()
    const mediaKey = 'airmeta:song:mb-11111111-1111-4111-8111-111111111111'
    deps.songsRepo = memorySongs([
      {
        id: 'old',
        provider: 'netease',
        externalId: '123',
        identity: { status: 'matched', songKey: mediaKey, albumKey: 'airmeta:album:album-1' },
      },
    ]).repo
    const spy = vi.spyOn(deps.songsRepo, 'record')
    await expect(requestIndexTrack(deps, actor, selected)).resolves.toMatchObject({ sourceTrackId: 'old', mediaKey })
    expect(spy).not.toHaveBeenCalled()
  })
  it('rejects a result not returned by the index', async () => {
    const { deps, record } = setup()
    await expect(requestIndexTrack(deps, actor, { ...selected, id: 'gone' })).rejects.toThrow(
      'no longer in the search results',
    )
    expect(record).not.toHaveBeenCalled()
  })
  it.each([
    null,
    { ...connected, enabled: false },
    { ...connected, status: 'reauth_required' },
    { ...connected, indexOrigin: 'https://old.test' },
  ])('does not request from an unusable connection %j', async (source) => {
    const { deps, record } = setup(source)
    await expect(requestIndexTrack(deps, actor, selected)).rejects.toThrow('Connect and enable')
    expect(record).not.toHaveBeenCalled()
  })
})
