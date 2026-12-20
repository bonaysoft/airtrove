import { ResourceNotFoundError } from '@server/kernel/errors'
import type { SongRecord } from '@server/modules/library'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { RequestAlreadyOpenError, RequestQuotaExceededError } from '../errors'
import type { Deps } from './deps'
import { requestPlaylist } from './playlist-requests'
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
    mediaKey: `airmeta:song:mb-${n}`,
    source: { provider: 'netease', externalId: String(n), mediaKey: `netease:track:${n}` },
    title: `Song ${n}`,
    artists: [],
    album: null,
    coverUrl: null,
    durationMs: null,
    held: false,
    identity: {
      status: 'matched',
      songKey: `airmeta:song:mb-${n}`,
      albumKey: `airmeta:album:mb-${n}`,
    },
    ...overrides,
  }
}

function fixture(songs: SongRecord[], asked: string[] = [], ownerUserId = member.userId) {
  const deps = {
    playlistsRepo: {
      get: vi.fn(async () => ({ id: 'list-1', ownerUserId })),
      songs: vi.fn(async () => songs.map((item, index) => ({ entryId: `e${index}`, song: item, addedAt: index }))),
    },
    requestsRepo: {
      listForRequester: vi.fn(async (_userId: string, keys: string[]) =>
        asked.filter((key) => keys.includes(key)).map((mediaKey) => ({ mediaKey })),
      ),
    },
    musicDetail: { recording: vi.fn(async (id: string) => ({ mediaKey: `airmeta:song:${id}`, idAliases: [] })) },
  } as unknown as Deps
  return { deps }
}

describe('requesting a playlist [spec: music/playlists/request-by-synced-id]', () => {
  beforeEach(() => vi.clearAllMocks())

  it('requests each missing track once, including tracks AirMeta has yet to identify', async () => {
    const { deps } = fixture(
      [
        song(1),
        song(1, { id: 'track-1-again' }),
        song(2, { held: true }),
        song(3, { mediaKey: 'netease:track:3', identity: { status: 'not_found', songKey: null, albumKey: null } }),
        song(4),
        song(5),
      ],
      ['airmeta:song:mb-4'],
    )

    await expect(requestPlaylist(deps, member, 'list-1')).resolves.toEqual({ requested: 3, remaining: 0 })
    expect(vi.mocked(createRequest).mock.calls.map(([, actor, input]) => [actor, input])).toEqual([
      [member, { mediaKey: 'airmeta:song:mb-1', albumKey: 'airmeta:album:mb-1', sourceTrackId: 'track-1' }],
      [member, { mediaKey: 'netease:track:3', sourceTrackId: 'track-3' }],
      [member, { mediaKey: 'airmeta:song:mb-5', albumKey: 'airmeta:album:mb-5', sourceTrackId: 'track-5' }],
    ])
  })

  it('requests every missing song as the member, whether or not MusicBrainz holds it', async () => {
    const composed = (n: number) =>
      song(n, {
        mediaKey: `airmeta:song:am-01a27b53-b461-7caa-a89c-0000000000${n}`,
        identity: {
          status: 'matched',
          songKey: `airmeta:song:am-01a27b53-b461-7caa-a89c-0000000000${n}`,
          albumKey: 'airmeta:album:am-01a27b53-b461-7116-80c0-6fa0d937f9f4',
        },
      })
    const many = [
      song(1, { held: true }),
      composed(10),
      song(2),
      { ...composed(11), held: true },
      ...Array.from({ length: 54 }, (_, index) => composed(20 + index)),
    ]
    const { deps } = fixture(many)

    await expect(requestPlaylist(deps, member, 'list-1')).resolves.toEqual({
      requested: 56,
      remaining: 0,
    })
    const asked = vi.mocked(createRequest).mock.calls.map(([, actor, input]) => [actor, input.mediaKey])
    expect(asked.slice(0, 2)).toEqual([
      [member, 'airmeta:song:am-01a27b53-b461-7caa-a89c-000000000010'],
      [member, 'airmeta:song:mb-2'],
    ])
    expect(asked.every(([actor]) => actor === member)).toBe(true)
    expect(asked.map(([, key]) => key)).not.toContain('airmeta:song:mb-1')
    expect(asked.map(([, key]) => key)).not.toContain('airmeta:song:am-01a27b53-b461-7caa-a89c-000000000011')
  })

  it('passes all 54 songs of a requested playlist to request creation without waiting for another run', async () => {
    const many = Array.from({ length: 54 }, (_, index) => song(index + 1))
    const { deps } = fixture(many)

    await expect(requestPlaylist(deps, member, 'list-1')).resolves.toEqual({
      requested: 54,
      remaining: 0,
    })
    expect(createRequest).toHaveBeenCalledTimes(54)
    expect(vi.mocked(createRequest).mock.calls.map(([, , input]) => input.sourceTrackId)).toEqual(
      many.map(({ id }) => id),
    )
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

describe('requesting a playlist again [spec: music/playlists/request-again]', () => {
  beforeEach(() => vi.clearAllMocks())

  it('requests again a song whose request completed while the library no longer holds it', async () => {
    const { deps } = fixture([song(1), song(2), song(3)])
    vi.mocked(deps.requestsRepo.listForRequester).mockResolvedValueOnce([
      { mediaKey: 'airmeta:song:mb-1', sourceTrackId: 'track-1', status: 'completed' },
      { mediaKey: 'airmeta:song:mb-2', sourceTrackId: 'track-2', status: 'rejected' },
      { mediaKey: 'airmeta:song:mb-3', sourceTrackId: 'track-3', status: 'approved' },
    ] as never)

    await expect(requestPlaylist(deps, member, 'list-1')).resolves.toEqual({ requested: 1, remaining: 0 })
    expect(vi.mocked(createRequest).mock.calls.map(([, , input]) => input.sourceTrackId)).toEqual(['track-1'])
  })
})

describe('a playlist song filed under another of its AirMeta ids [spec: music/playlists/held-under-alias]', () => {
  beforeEach(() => vi.clearAllMocks())

  const SONG = '01a27ed2-9766-70f3-a061-90a861e8cbb8'
  const ALIAS = '01a27d59-7a57-7820-89f8-cd22574acb64'

  it('joins a song whose request completed to the held song AirMeta answers it as, instead of requesting it again', async () => {
    const synced = song(1, {
      mediaKey: `airmeta:song:${ALIAS}`,
      identity: { status: 'matched', songKey: `airmeta:song:${ALIAS}`, albumKey: 'airmeta:album:album-1' },
    })
    const { deps } = fixture([synced, song(2)])
    vi.mocked(deps.requestsRepo.listForRequester).mockResolvedValueOnce([
      { mediaKey: synced.mediaKey, sourceTrackId: synced.id, status: 'completed' },
    ] as never)
    const identify = vi.fn(async () => ({ itemId: 'holder', mergedFrom: synced.id }))
    const publish = vi.fn(async () => {})
    Object.assign(deps, {
      songsRepo: {
        identify,
        get: async (id: string) => (id === 'holder' ? { ...synced, id, held: true } : null),
      },
      musicDetail: { recording: async () => ({ mediaKey: `airmeta:song:${SONG}`, idAliases: [ALIAS] }) },
      events: { publish },
    })

    await expect(requestPlaylist(deps, member, 'list-1')).resolves.toEqual({ requested: 1, remaining: 0 })
    expect(identify).toHaveBeenCalledWith(
      synced.id,
      { songKey: `airmeta:song:${SONG}`, albumKey: 'airmeta:album:album-1', songAliases: [ALIAS] },
      expect.any(Number),
    )
    expect(publish).toHaveBeenCalledWith({
      name: 'song.merged',
      payload: { fromItemId: synced.id, toItemId: 'holder' },
    })
    expect(vi.mocked(createRequest).mock.calls.map(([, , input]) => input.sourceTrackId)).toEqual(['track-2'])
  })
})
