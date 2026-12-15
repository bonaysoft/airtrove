import { saveLibraryState } from '@server/modules/shelf'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { RequestRecord } from '../ports'
import type { Deps } from './deps'
import { requestItem } from './request-items'
import { createRequest } from './requests'

vi.mock('./requests', async (actual) => ({
  ...(await actual<typeof import('./requests')>()),
  createRequest: vi.fn(async (_deps: Deps, actor: { userId: string }, input: { mediaKey: string }) => ({
    id: 'request',
    requestedByUserId: actor.userId,
    mediaKey: input.mediaKey,
  })),
}))
vi.mock('@server/modules/shelf', async (original) => ({
  ...(await original<typeof import('@server/modules/shelf')>()),
  saveLibraryState: vi.fn(async () => ({})),
}))

const member = { userId: 'member', isAdmin: false }
const mbid = 'a74b1b7f-71a5-4011-9441-d0b5e4122711'
const albumKey = `airmeta:album:mb-${mbid}`
const songKey = `airmeta:song:mb-${mbid}`

function fakeDeps() {
  const findByMediaKey = vi.fn()
  return {
    musicDetail: { album: vi.fn(), recording: vi.fn() },
    musicPlatforms: new Map([['netease', { capabilities: ['profiles'] }]]),
    songsRepo: { findByMediaKey },
    memberStateRepo: { marksOf: vi.fn(async () => new Map()) },
    playlistsRepo: { holdsSong: vi.fn(async () => false) },
  } as unknown as Deps
}

describe('requesting a work from its page', () => {
  beforeEach(() => vi.clearAllMocks())

  it("marks a film, a season's series and a book wanted on the requester's list [spec: requests/marks-list]", async () => {
    const deps = fakeDeps()
    await requestItem(deps, member, { mediaKey: 'tmdb:movie:550' })
    await requestItem(deps, member, { mediaKey: 'tmdb:tv:1399', seasonNumber: 1 })
    await requestItem(deps, member, { mediaKey: 'airmeta:book:ol-OL893415W', bookFormat: 'audiobook' })
    expect(vi.mocked(saveLibraryState).mock.calls.map(([, userId, input]) => [userId, input])).toEqual([
      ['member', { mediaKey: 'tmdb:movie:550', kind: 'movie' }],
      ['member', { mediaKey: 'tmdb:tv:1399', kind: 'tv' }],
      ['member', { mediaKey: 'airmeta:book:ol-OL893415W', kind: 'book' }],
    ])
    expect(vi.mocked(saveLibraryState).mock.calls.map((call) => call.length)).toEqual([3, 3, 3])
  })

  it('likes an album and a song through the same mark as any other work [spec: requests/marks-list]', async () => {
    const deps = fakeDeps()
    await requestItem(deps, member, { mediaKey: albumKey })
    expect(createRequest).toHaveBeenLastCalledWith(deps, member, { mediaKey: albumKey })
    expect(saveLibraryState).toHaveBeenLastCalledWith(deps, 'member', { mediaKey: albumKey, kind: 'music' })

    await requestItem(deps, member, { mediaKey: songKey })
    expect(createRequest).toHaveBeenLastCalledWith(deps, member, { mediaKey: songKey })
    expect(saveLibraryState).toHaveBeenLastCalledWith(deps, 'member', { mediaKey: songKey, kind: 'music' })
    expect(deps.musicDetail?.album).not.toHaveBeenCalled()
    expect(deps.musicDetail?.recording).not.toHaveBeenCalled()
  })

  it('keeps the request when the mark cannot be made', async () => {
    const deps = fakeDeps()
    vi.mocked(saveLibraryState).mockRejectedValueOnce(new Error('D1 is busy'))
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    await expect(requestItem(deps, member, { mediaKey: 'tmdb:movie:550' })).resolves.toMatchObject({
      id: 'request',
    } satisfies Partial<RequestRecord>)
    expect(warn).toHaveBeenCalled()
    warn.mockRestore()
  })

  it('asks for the identified AirMeta song and preserves the playlist track [spec: music/playlists/request-with-original]', async () => {
    const deps = fakeDeps()
    vi.mocked(deps.songsRepo.findByMediaKey).mockResolvedValue({
      id: 'track-287319',
      identity: { status: 'matched', songKey: songKey, albumKey },
    } as Awaited<ReturnType<Deps['songsRepo']['findByMediaKey']>>)
    vi.mocked(deps.playlistsRepo.holdsSong).mockResolvedValue(true)

    await requestItem(deps, member, { mediaKey: 'netease:track:287319' })
    expect(deps.playlistsRepo.holdsSong).toHaveBeenCalledWith(member.userId, 'track-287319')
    expect(createRequest).toHaveBeenLastCalledWith(deps, member, {
      mediaKey: songKey,
      albumKey,
      sourceTrackId: 'track-287319',
    })
    expect(saveLibraryState).toHaveBeenLastCalledWith(deps, member.userId, { mediaKey: songKey, kind: 'music' })

    vi.mocked(deps.playlistsRepo.holdsSong).mockResolvedValue(false)
    await expect(requestItem(deps, member, { mediaKey: 'netease:track:287319' })).rejects.toThrow(
      'This track is not in your music lists.',
    )
    expect(createRequest).toHaveBeenCalledTimes(1)
  })
  it('refuses a playlist track AirMeta has not identified yet, so nothing is requested under the service id', async () => {
    const deps = fakeDeps()
    vi.mocked(deps.playlistsRepo.holdsSong).mockResolvedValue(true)
    for (const identity of [
      { status: 'pending', songKey: null, albumKey: null },
      { status: 'not_found', songKey: null, albumKey: null },
      { status: 'matched', songKey, albumKey: null },
    ]) {
      vi.mocked(deps.songsRepo.findByMediaKey).mockResolvedValue({ id: 'track-1', identity } as Awaited<
        ReturnType<Deps['songsRepo']['findByMediaKey']>
      >)
      await expect(requestItem(deps, member, { mediaKey: 'netease:track:1' })).rejects.toThrow(
        'This track has not been identified yet.',
      )
    }
    expect(createRequest).not.toHaveBeenCalled()
  })
})
