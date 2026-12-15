import { ResourceNotFoundError } from '@server/kernel/errors'
import type { SongRecord } from '@server/modules/library'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { RequestAlreadyOpenError, RequestQuotaExceededError } from '../errors'
import type { Deps } from './deps'
import { requestPlaylist, SONGS_REQUESTED_PER_CALL } from './playlist-requests'
import { createRequest } from './requests'

vi.mock('./requests', async (actual) => ({
  ...(await actual<typeof import('./requests')>()),
  createRequest: vi.fn(async (_deps: Deps, _actor: unknown, input: { mediaKey: string }) => ({
    id: `request-${input.mediaKey}`,
    status: 'approved',
  })),
}))

const member = { userId: 'member', isAdmin: false }

function song(n: number, overrides: Partial<SongRecord> = {}): SongRecord {
  return {
    id: `track-${n}`,
    provider: 'netease',
    externalId: String(n),
    mediaKey: `netease:track:${n}`,
    title: `Song ${n}`,
    artists: [],
    album: null,
    coverUrl: null,
    durationMs: null,
    held: false,
    musicbrainz: {
      status: 'matched',
      recordingKey: `musicbrainz:recording:${n}`,
      albumKey: `musicbrainz:release-group:${n}`,
    },
    ...overrides,
  }
}

function fixture(songs: SongRecord[], asked: string[] = [], ownerUserId = member.userId) {
  const setFulfilment = vi.fn(async () => undefined)
  const deps = {
    playlistsRepo: {
      get: vi.fn(async () => ({ id: 'list-1', ownerUserId })),
      songs: vi.fn(async () => songs.map((item, index) => ({ entryId: `e${index}`, song: item, addedAt: index }))),
    },
    requestsRepo: {
      listForRequester: vi.fn(async (_userId: string, keys: string[]) =>
        asked.filter((key) => keys.includes(key)).map((mediaKey) => ({ mediaKey })),
      ),
      setFulfilment,
    },
  } as unknown as Deps
  return { deps, setFulfilment }
}

describe('requesting a playlist [spec: music/playlists/request-missing]', () => {
  beforeEach(() => vi.clearAllMocks())

  it('requests each matched song the library lacks once, keeping its track, and leaves the others', async () => {
    const { deps, setFulfilment } = fixture(
      [
        song(1),
        song(1, { id: 'track-1-again' }),
        song(2, { held: true }),
        song(3, { musicbrainz: { status: 'not_found', recordingKey: null, albumKey: null } }),
        song(4),
        song(5),
      ],
      ['musicbrainz:recording:4'],
    )

    await expect(requestPlaylist(deps, member, 'list-1')).resolves.toEqual({ requested: 2, remaining: 0 })
    expect(vi.mocked(createRequest).mock.calls.map(([, actor, input]) => [actor, input])).toEqual([
      [
        member,
        { mediaKey: 'musicbrainz:recording:1', albumKey: 'musicbrainz:release-group:1', sourceTrackId: 'track-1' },
      ],
      [
        member,
        { mediaKey: 'musicbrainz:recording:5', albumKey: 'musicbrainz:release-group:5', sourceTrackId: 'track-5' },
      ],
    ])
    expect(setFulfilment).toHaveBeenCalledTimes(2)
  })

  it('makes at most a call’s worth of requests and says how many are left', async () => {
    const many = Array.from({ length: SONGS_REQUESTED_PER_CALL + 3 }, (_, index) => song(index + 1))
    const { deps } = fixture(many)

    await expect(requestPlaylist(deps, member, 'list-1')).resolves.toEqual({
      requested: SONGS_REQUESTED_PER_CALL,
      remaining: 3,
    })
  })

  it('stops at the weekly quota, and refuses with it when nothing could be requested', async () => {
    const { deps } = fixture([song(1), song(2), song(3)])
    vi.mocked(createRequest)
      .mockResolvedValueOnce({ id: 'r1', status: 'pending' } as never)
      .mockRejectedValueOnce(new RequestAlreadyOpenError('open', 'r0'))
      .mockRejectedValueOnce(new RequestQuotaExceededError('music', 10, null))
    await expect(requestPlaylist(deps, member, 'list-1')).resolves.toEqual({ requested: 1, remaining: 1 })

    vi.mocked(createRequest).mockRejectedValueOnce(new RequestQuotaExceededError('music', 10, null))
    await expect(requestPlaylist(deps, member, 'list-1')).rejects.toBeInstanceOf(RequestQuotaExceededError)
  })

  it("does not reach another member's playlist", async () => {
    const { deps } = fixture([song(1)], [], 'someone-else')
    await expect(requestPlaylist(deps, member, 'list-1')).rejects.toBeInstanceOf(ResourceNotFoundError)
    expect(createRequest).not.toHaveBeenCalled()
  })
})
