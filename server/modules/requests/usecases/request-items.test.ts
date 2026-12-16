import { createMemoryUserSettings } from '@server/modules/identity/testing'
import { createMemoryLibraryCatalog } from '@server/modules/library/testing'
import { saveLibraryState } from '@server/modules/shelf'
import { plainlyRequested } from '@server/test-support/requested-items'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createMemoryRequestsRepo } from '../testing'
import type { Deps } from './deps'
import { requestItem } from './request-items'
import { createRequest, describeRequest } from './requests'

vi.mock('./requests', async (actual) => {
  const real = await actual<typeof import('./requests')>()
  return { ...real, createRequest: vi.fn(real.createRequest) }
})
vi.mock('@server/modules/shelf', async (original) => ({
  ...(await original<typeof import('@server/modules/shelf')>()),
  saveLibraryState: vi.fn(async () => ({})),
}))

const member = { userId: 'member', isAdmin: false }
const mbid = 'a74b1b7f-71a5-4011-9441-d0b5e4122711'
const albumKey = `airmeta:album:mb-${mbid}`
const songKey = `airmeta:song:mb-${mbid}`

function fakeDeps() {
  const libraryCatalog = createMemoryLibraryCatalog()
  return {
    libraryCatalog,
    requestsRepo: createMemoryRequestsRepo(libraryCatalog),
    userSettings: createMemoryUserSettings({
      member: {
        request_policy: { autoApprove: true, weeklyQuotas: { movie: null, tv: null, music: null, book: null } },
      },
    }),
    mediaKinds: plainlyRequested(),
    events: { publish: vi.fn(async () => undefined) },
    musicDetail: { album: vi.fn(), recording: vi.fn() },
    musicPlatforms: new Map([['netease', { capabilities: ['profiles'] }]]),
    songsRepo: { findByMediaKey: vi.fn() },
    memberStateRepo: { marksOf: vi.fn(async () => new Map()) },
    playlistsRepo: { holdsSong: vi.fn(async () => false) },
    notificationsRepo: { record: vi.fn() },
  } as unknown as Deps
}

async function requestAndDescribe(deps: Deps, input: Parameters<typeof requestItem>[2]) {
  const created = await requestItem(deps, member, input)
  return describeRequest(deps, created, Date.now(), { marks: true })
}

describe('requesting a work from its page', () => {
  beforeEach(() => vi.clearAllMocks())

  it('records the request and asks the background to mark it on the list', async () => {
    const deps = fakeDeps()
    await requestItem(deps, member, { mediaKey: 'tmdb:movie:550' })
    expect(createRequest).toHaveBeenLastCalledWith(deps, member, { mediaKey: 'tmdb:movie:550' }, expect.any(Number), {
      marks: true,
    })
    expect(saveLibraryState).not.toHaveBeenCalled()
  })

  it("marks a film, a season's series and a book wanted on the requester's list [spec: requests/marks-list]", async () => {
    const deps = fakeDeps()
    await requestAndDescribe(deps, { mediaKey: 'tmdb:movie:550' })
    await requestAndDescribe(deps, { mediaKey: 'tmdb:tv:1399', seasonNumber: 1 })
    await requestAndDescribe(deps, { mediaKey: 'airmeta:book:ol-OL893415W', bookFormat: 'audiobook' })
    expect(vi.mocked(saveLibraryState).mock.calls.map(([, userId, input]) => [userId, input])).toEqual([
      ['member', { mediaKey: 'tmdb:movie:550', kind: 'movie' }],
      ['member', { mediaKey: 'tmdb:tv:1399', kind: 'tv' }],
      ['member', { mediaKey: 'airmeta:book:ol-OL893415W', kind: 'book' }],
    ])
  })

  it('likes an album and a song through the same mark as any other work [spec: requests/marks-list]', async () => {
    const deps = fakeDeps()
    await requestAndDescribe(deps, { mediaKey: albumKey })
    expect(saveLibraryState).toHaveBeenLastCalledWith(deps, 'member', { mediaKey: albumKey, kind: 'music' })
    await requestAndDescribe(deps, { mediaKey: songKey })
    expect(saveLibraryState).toHaveBeenLastCalledWith(deps, 'member', { mediaKey: songKey, kind: 'music' })
  })

  it('marks nothing for a request a follow made', async () => {
    const deps = fakeDeps()
    const created = await createRequest(deps, member, { mediaKey: albumKey, subscriptionId: 'follow-1' })
    await describeRequest(deps, created)
    expect(saveLibraryState).not.toHaveBeenCalled()
  })

  it('keeps the request when the mark cannot be made', async () => {
    const deps = fakeDeps()
    vi.mocked(saveLibraryState).mockRejectedValueOnce(new Error('D1 is busy'))
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    await expect(requestAndDescribe(deps, { mediaKey: 'tmdb:movie:550' })).resolves.toMatchObject({
      mediaKey: 'tmdb:movie:550',
      itemId: expect.any(String),
    })
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('request.mark.failed'))
    warn.mockRestore()
  })

  it('asks for the identified AirMeta song and preserves the playlist track [spec: music/playlists/request-with-original]', async () => {
    const deps = fakeDeps()
    vi.mocked(deps.songsRepo.findByMediaKey).mockResolvedValue({
      id: 'track-287319',
      mediaKey: songKey,
      identity: { status: 'matched', songKey: songKey, albumKey },
    } as Awaited<ReturnType<Deps['songsRepo']['findByMediaKey']>>)
    vi.mocked(deps.playlistsRepo.holdsSong).mockResolvedValue(true)

    await requestItem(deps, member, { mediaKey: 'netease:track:287319' })
    expect(deps.playlistsRepo.holdsSong).toHaveBeenCalledWith(member.userId, 'track-287319')
    expect(createRequest).toHaveBeenLastCalledWith(
      deps,
      member,
      { mediaKey: songKey, albumKey, sourceTrackId: 'track-287319' },
      expect.any(Number),
      { marks: true },
    )

    vi.mocked(deps.playlistsRepo.holdsSong).mockResolvedValue(false)
    await expect(requestItem(deps, member, { mediaKey: 'netease:track:287319' })).rejects.toThrow(
      'This track is not in your music lists.',
    )
    expect(createRequest).toHaveBeenCalledTimes(1)
  })

  it('requests an unknown playlist track by its original id [spec: music/playlists/request-by-synced-id]', async () => {
    const deps = fakeDeps()
    vi.mocked(deps.playlistsRepo.holdsSong).mockResolvedValue(true)
    vi.mocked(deps.songsRepo.findByMediaKey).mockResolvedValue({
      id: 'track-1',
      mediaKey: 'netease:track:1',
      identity: { status: 'pending', songKey: null, albumKey: null },
    } as Awaited<ReturnType<Deps['songsRepo']['findByMediaKey']>>)
    await requestItem(deps, member, { mediaKey: 'netease:track:1' })
    expect(createRequest).toHaveBeenCalledWith(
      deps,
      member,
      { mediaKey: 'netease:track:1', sourceTrackId: 'track-1' },
      expect.any(Number),
      { marks: true },
    )
    expect(deps.musicDetail?.recording).not.toHaveBeenCalled()
  })
})
