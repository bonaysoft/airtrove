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
const albumKey = `musicbrainz:release-group:${mbid}`
const songKey = `musicbrainz:recording:${mbid}`

function fakeDeps() {
  return {
    musicDetail: { album: vi.fn(), recording: vi.fn() },
  } as unknown as Deps
}

describe('requesting a work from its page', () => {
  beforeEach(() => vi.clearAllMocks())

  it("marks a film, a season's series and a book wanted on the requester's list [spec: requests/marks-list]", async () => {
    const deps = fakeDeps()
    await requestItem(deps, member, { mediaKey: 'tmdb:movie:550' })
    await requestItem(deps, member, { mediaKey: 'tmdb:tv:1399', seasonNumber: 1 })
    await requestItem(deps, member, { mediaKey: 'isbn:book:9780441013593', bookFormat: 'audiobook' })
    expect(vi.mocked(saveLibraryState).mock.calls.map(([, userId, input]) => [userId, input])).toEqual([
      ['member', { mediaKey: 'tmdb:movie:550', kind: 'movie' }],
      ['member', { mediaKey: 'tmdb:tv:1399', kind: 'tv' }],
      ['member', { mediaKey: 'isbn:book:9780441013593', kind: 'book' }],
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
})
