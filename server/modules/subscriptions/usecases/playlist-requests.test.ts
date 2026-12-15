import type { SongRecord } from '@server/modules/library'
import type { RequestRecord } from '@server/modules/requests'
import {
  createRequest,
  RequestAlreadyOpenError,
  RequestQuotaExceededError,
} from '@server/modules/requests/usecases/requests'
import type { ListEntry } from '@server/modules/shelf/ports'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createMemorySubscriptionsRepo, subscriptionRecord } from '../testing'
import type { Deps } from './deps'
import {
  checkRequestingPlaylists,
  disablePlaylistRequests,
  enablePlaylistRequests,
  PlaylistRequestsError,
  SONGS_REQUESTED_PER_CHECK,
} from './playlist-requests'

vi.mock('@server/modules/requests/usecases/requests', async (original) => ({
  ...(await original<typeof import('@server/modules/requests/usecases/requests')>()),
  createRequest: vi.fn(),
}))

const RECORDING = (id: string) => `musicbrainz:recording:${id}`
const ALBUM = 'musicbrainz:release-group:album-1'

function song(id: string, recording: string | null): SongRecord {
  return {
    id,
    provider: 'netease',
    externalId: id,
    mediaKey: `netease:track:${id}`,
    title: id,
    artists: ['Artist'],
    album: null,
    coverUrl: null,
    durationMs: null,
    held: false,
    musicbrainz: recording
      ? { status: 'matched', recordingKey: RECORDING(recording), albumKey: ALBUM }
      : { status: 'not_found', recordingKey: null, albumKey: null },
  }
}

function request(mediaKey: string, status: RequestRecord['status'] = 'approved'): RequestRecord {
  return { id: `request-${mediaKey}`, mediaKey, status, seasonNumber: null } as RequestRecord
}

function fixture(songs: SongRecord[], existing: RequestRecord[] = []) {
  const subscriptions = createMemorySubscriptionsRepo()
  const entries = { value: songs }
  const setFulfilment = vi.fn(async () => undefined)
  const deps = {
    subscriptionsRepo: subscriptions,
    songListsRepo: {
      get: async (userId: string, id: string) =>
        userId === 'user-1' && (id === 'list-1' || id === 'liked') ? { id } : null,
      entries: async (listId: string): Promise<ListEntry[]> =>
        listId === 'list-1' ? entries.value.map((item) => ({ entryId: item.id, song: item, addedAt: 0 })) : [],
    },
    membersRepo: { get: async () => ({ role: 'member' }) },
    requestsRepo: {
      listForRequester: async (_userId: string, keys: readonly string[]) =>
        existing.filter((item) => keys.includes(item.mediaKey)),
      adoptForSubscription: vi.fn(async () => {}),
      setFulfilment,
    },
    libraryCatalog: {
      holds: async (keys: unknown[]) => keys.map(() => false),
      holdsItems: async (ids: string[]) => ids.map(() => false),
      views: async () => new Map(),
    },
  } as unknown as Deps
  const playlist = subscriptionRecord({
    id: 'playlist-1',
    userId: 'user-1',
    source: 'playlist',
    sourceKey: 'netease:remote-1',
    listId: 'list-1',
    action: 'mark',
  })
  subscriptions.rows.push(playlist)
  return { deps, subscriptions, setFulfilment, entries, playlist }
}

const requested = () => vi.mocked(createRequest).mock.calls.map(([, , input]) => input.mediaKey)

beforeEach(() => {
  vi.mocked(createRequest).mockReset()
  vi.mocked(createRequest).mockImplementation(async (_deps, _actor, input) => request(input.mediaKey))
})

describe('playlist automatic requests [spec: music/playlists/auto-request-matched]', () => {
  it('requests each matched song as the member, and counts the songs not on MusicBrainz', async () => {
    const f = fixture([song('t1', 'rec-1'), song('t2', null), song('t3', 'rec-3')])

    const result = await enablePlaylistRequests(f.deps, 'user-1', 'list-1')

    expect(result).toMatchObject({ requested: 2, unmatched: 1, automaticRequests: { enabled: true } })
    expect(result.automaticRequests.checkedAt).toEqual(expect.any(String))
    expect(f.subscriptions.rows[0]).toMatchObject({ action: 'request', nextCheckAt: null })
    expect(createRequest).toHaveBeenCalledWith(
      f.deps,
      { userId: 'user-1', isAdmin: false },
      { mediaKey: RECORDING('rec-1'), albumKey: ALBUM, sourceTrackId: 't1', subscriptionId: 'playlist-1' },
    )
    expect(requested()).toEqual([RECORDING('rec-1'), RECORDING('rec-3')])
    expect(f.setFulfilment).toHaveBeenCalledWith(
      `request-${RECORDING('rec-1')}`,
      expect.objectContaining({ nextSearchAt: expect.any(Number) }),
      expect.any(Number),
    )
  })

  it('requests a song once, and one matched later at the next check', async () => {
    const f = fixture([song('t1', 'rec-1'), song('t2', null)])
    await enablePlaylistRequests(f.deps, 'user-1', 'list-1')
    vi.mocked(createRequest).mockClear()

    f.entries.value = [song('t1', 'rec-1'), song('t2', 'rec-2')]
    await checkRequestingPlaylists(f.deps)

    expect(requested()).toEqual([RECORDING('rec-2')])
    expect(f.subscriptions.handled.get('playlist-1')).toEqual(
      new Map([
        ['t1', expect.objectContaining({ state: 'requested' })],
        ['t2', expect.objectContaining({ state: 'requested' })],
      ]),
    )
  })

  it('skips a song the member asked for already', async () => {
    const f = fixture([song('t1', 'rec-1'), song('t3', 'rec-3')], [request(RECORDING('rec-1'))])
    await expect(enablePlaylistRequests(f.deps, 'user-1', 'list-1')).resolves.toMatchObject({ requested: 1 })
    expect(requested()).toEqual([RECORDING('rec-3')])
  })

  it('requests a batch per check, so a long playlist is requested over several checks', async () => {
    const f = fixture(
      Array.from({ length: SONGS_REQUESTED_PER_CHECK + 5 }, (_, index) => song(`t${index}`, `rec-${index}`)),
    )
    expect(await enablePlaylistRequests(f.deps, 'user-1', 'list-1')).toMatchObject({
      requested: SONGS_REQUESTED_PER_CHECK,
    })
    expect(createRequest).toHaveBeenCalledTimes(SONGS_REQUESTED_PER_CHECK)

    await checkRequestingPlaylists(f.deps)
    expect(createRequest).toHaveBeenCalledTimes(SONGS_REQUESTED_PER_CHECK + 5)
  })

  it('skips a song already requested elsewhere, and stops on an unexpected failure', async () => {
    vi.mocked(createRequest)
      .mockRejectedValueOnce(new RequestAlreadyOpenError('open'))
      .mockImplementationOnce(async (_deps, _actor, input) => request(input.mediaKey))
    const f = fixture([song('t1', 'rec-1'), song('t3', 'rec-3')])
    expect(await enablePlaylistRequests(f.deps, 'user-1', 'list-1')).toMatchObject({ requested: 1 })
    expect(f.subscriptions.handled.get('playlist-1')?.get('t1')?.state).toBe('skipped')

    f.entries.value = [...f.entries.value, song('t4', 'rec-4')]
    vi.mocked(createRequest).mockRejectedValueOnce(new Error('D1 is down'))
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    await expect(enablePlaylistRequests(f.deps, 'user-1', 'list-1')).rejects.toThrow('D1 is down')
  })

  it('waits when the member has used their weekly quota, and requests the songs at a later check', async () => {
    vi.mocked(createRequest).mockRejectedValueOnce(new RequestQuotaExceededError('music', 1, null))
    const f = fixture([song('t1', 'rec-1'), song('t3', 'rec-3')])

    expect(await enablePlaylistRequests(f.deps, 'user-1', 'list-1')).toMatchObject({ requested: 0 })
    expect(createRequest).toHaveBeenCalledTimes(1)
    expect(f.subscriptions.handled.get('playlist-1')?.get('t3')?.state).toBe('waiting')

    await checkRequestingPlaylists(f.deps)
    expect(requested()).toEqual([RECORDING('rec-1'), RECORDING('rec-1'), RECORDING('rec-3')])
  })

  it('offers automatic requests on synced playlists only', async () => {
    const f = fixture([])
    await expect(enablePlaylistRequests(f.deps, 'user-1', 'liked')).rejects.toMatchObject({ status: 400 })
    await expect(enablePlaylistRequests(f.deps, 'user-1', 'no-such-list')).rejects.toMatchObject({ status: 404 })
    await expect(enablePlaylistRequests(f.deps, 'user-2', 'list-1')).rejects.toBeInstanceOf(PlaylistRequestsError)
    await expect(disablePlaylistRequests(f.deps, 'user-2', 'list-1')).rejects.toMatchObject({ status: 404 })
    f.subscriptions.update = async () => null
    await expect(enablePlaylistRequests(f.deps, 'user-1', 'list-1')).rejects.toMatchObject({ status: 404 })
  })

  it('turning it off keeps what was requested and requests nothing more', async () => {
    const f = fixture([song('t1', 'rec-1')])
    await checkRequestingPlaylists(f.deps)
    expect(createRequest).not.toHaveBeenCalled()

    await enablePlaylistRequests(f.deps, 'user-1', 'list-1')
    await expect(disablePlaylistRequests(f.deps, 'user-1', 'list-1')).resolves.toEqual({
      automaticRequests: { enabled: false, checkedAt: null },
      requested: 0,
      unmatched: 0,
    })
    expect(f.subscriptions.rows[0]?.action).toBe('mark')
    vi.mocked(createRequest).mockClear()
    f.entries.value = [song('t1', 'rec-1'), song('t2', 'rec-2')]
    await checkRequestingPlaylists(f.deps)
    expect(createRequest).not.toHaveBeenCalled()
  })

  it('logs a playlist whose check failed and goes on to the next', async () => {
    const f = fixture([song('t1', 'rec-1')])
    f.subscriptions.rows.push(
      subscriptionRecord({
        id: 'playlist-2',
        userId: 'user-1',
        source: 'playlist',
        sourceKey: 'netease:remote-2',
        listId: 'list-1',
        action: 'request',
      }),
    )
    Object.assign(f.subscriptions.rows[0] as object, { action: 'request' })
    vi.mocked(createRequest).mockRejectedValueOnce(new Error('D1 is down')).mockRejectedValueOnce('down')
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    await checkRequestingPlaylists(f.deps)
    expect(error).toHaveBeenCalledTimes(2)
    expect(error.mock.calls[0]?.[0]).toContain('D1 is down')
    error.mockRestore()
  })
})
