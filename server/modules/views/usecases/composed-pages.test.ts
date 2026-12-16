import { ResourceNotFoundError } from '@server/kernel/errors'
import {
  connectorRecord,
  createMemoryConnectorsRepo,
  createMemorySubscriptionsRepo,
  subscriptionRecord,
} from '@server/modules/subscriptions/testing'
import { memoryPlaylists, memorySongAvailability, memorySongs } from '@server/test-support/memory-music'
import { describe, expect, it, vi } from 'vitest'
import { listOpenBookRequests, readPlaylistPage } from './composed-pages'
import type { Deps } from './deps'

function createDeps(requests: Array<{ id: string; mediaKey: string; status: string }> = []) {
  const songs = memorySongs()
  const playlists = memoryPlaylists(songs)
  const connectors = createMemoryConnectorsRepo([
    connectorRecord({
      id: 'connector-1',
      userId: 'user-1',
      kind: 'netease',
      playlists: [
        {
          id: 'playlist-p-1',
          externalId: 'p-1',
          title: 'Road trip',
          description: null,
          coverUrl: null,
          ownerName: 'Me',
          trackCount: 3,
          remoteUpdatedAt: null,
        },
      ],
    }),
  ])
  const subscriptions = createMemorySubscriptionsRepo()
  const availability = memorySongAvailability()
  const deps = {
    songsRepo: songs.repo,
    playlistsRepo: playlists.repo,
    connectorsRepo: connectors,
    subscriptionsRepo: subscriptions,
    songAvailabilityRepo: availability.repo,
    musicSourcesRepo: {
      findByPlatform: async (platform: string) => (platform === 'netease' ? { id: 'source-1' } : null),
    },
    requestsRepo: {
      listForRequester: async (_userId: string, keys: string[]) =>
        requests.filter((request) => keys.includes(request.mediaKey)),
    },
  } as unknown as Deps
  return { deps, songs, playlists, subscriptions, availability }
}

const recording = 'musicbrainz:recording:6c1f2e0a-0000-4000-8000-000000000001'
const album = 'musicbrainz:release-group:6c1f2e0a-0000-4000-8000-000000000002'

describe('a playlist page', () => {
  it('reads a synced playlist in one answer: each song with its request and source answer, and where it syncs from', async () => {
    const { deps, songs, playlists, subscriptions, availability } = createDeps([
      { id: 'request-1', mediaKey: recording, status: 'pending' },
    ])
    const matched = songs.add({ provider: 'netease', externalId: '1', title: 'Matched' })
    await songs.repo.identify(matched.id, { songKey: recording, albumKey: album }, 1)
    const unmatched = songs.add({ provider: 'netease', externalId: '2', title: 'Unmatched' })
    await availability.repo.save('source-1', [
      {
        itemId: unmatched.id,
        status: 'unavailable',
        reason: 'membership_required',
        providerCode: '-10',
        providerDetails: {},
        checkedAt: 5,
      },
    ])
    const list = await playlists.repo.create({
      ownerUserId: 'user-1',
      name: 'Road trip',
      itemIds: [matched.id, unmatched.id],
    })
    await subscriptions.subscribe(
      subscriptionRecord({
        userId: 'user-1',
        source: 'playlist',
        sourceKey: 'netease:p-1',
        connectorId: 'connector-1',
        listId: list.id,
        checkedAt: Date.parse('2026-12-01T00:00:00.000Z'),
      }),
    )

    const page = await readPlaylistPage(deps, 'user-1', list.id)

    expect(page.source).toEqual({ provider: 'netease', ownerName: 'Me', lastSyncedAt: '2026-12-01T00:00:00.000Z' })
    expect(
      page.entries.map((entry) =>
        entry.kind === 'track' ? [entry.title, entry.identity, entry.request, entry.availability] : entry,
      ),
    ).toEqual([
      ['Matched', 'matched', { id: 'request-1', stage: 'pending' }, { status: 'unknown', reason: null }],
      ['Unmatched', 'pending', null, { status: 'unavailable', reason: 'membership_required' }],
    ])
  })

  it('reports requests for synced songs before AirMeta has identified them [spec: music/playlists/held]', async () => {
    const { deps, songs, playlists } = createDeps([{ id: 'request-1', mediaKey: 'netease:track:1', status: 'pending' }])
    const requested = songs.add({ provider: 'netease', externalId: '1' })
    const missing = songs.add({ provider: 'netease', externalId: '2' })
    const held = songs.add({ provider: 'netease', externalId: '3', held: true })
    const list = await playlists.repo.create({
      ownerUserId: 'user-1',
      name: 'Mine',
      itemIds: [requested.id, missing.id, held.id],
    })
    const page = await readPlaylistPage(deps, 'user-1', list.id)
    expect(page.entries).toMatchObject([
      { mediaKey: requested.mediaKey, held: false, request: { id: 'request-1', stage: 'pending' } },
      { mediaKey: missing.mediaKey, held: false, request: null },
      { mediaKey: held.mediaKey, held: true, request: null },
    ])
  })

  it('reads a playlist nobody syncs without a source, and keeps one of another member out of reach', async () => {
    const { deps, songs, playlists } = createDeps()
    const song = songs.add({ provider: 'musicbrainz', externalId: 'rec-1', title: 'Held', held: true })
    const list = await playlists.repo.create({ ownerUserId: 'user-1', name: 'Mine', itemIds: [song.id] })

    expect(await readPlaylistPage(deps, 'user-1', list.id)).toMatchObject({ name: 'Mine', source: null })
    await expect(readPlaylistPage(deps, 'user-2', list.id)).rejects.toBeInstanceOf(ResourceNotFoundError)
  })
})

describe('author page open book requests [spec: books/author-page]', () => {
  it('reads the open requests for books, asked for whole or as audiobooks', async () => {
    const listOpenOfTypes = vi.fn().mockResolvedValue([])
    const deps = { requestsRepo: { listOpenOfTypes } } as unknown as Deps

    await expect(listOpenBookRequests(deps)).resolves.toEqual([])
    expect(listOpenOfTypes).toHaveBeenCalledWith(['Book', 'AudioBook'])
  })
})
