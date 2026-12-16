import { describe, expect, it, vi } from 'vitest'
import type { SubscriptionRecord } from '../ports'
import type { Deps } from './deps'
import { moveSongFollows, removeSyncedPlaylist } from './synced-playlists'

const SUBSCRIPTION: SubscriptionRecord = {
  id: 'sub-1',
  userId: 'user-1',
  source: 'playlist',
  sourceKey: 'netease:pl-x',
  itemId: null,
  connectorId: 'conn-1',
  listId: 'list-1',
  action: 'mark',
  scope: null,
  bookFormats: null,
  title: '夜曲单',
  url: null,
  frequency: null,
  newCount: 0,
  lastResult: null,
  lastError: null,
  nextCheckAt: null,
  checkedAt: null,
  createdAt: 1,
  updatedAt: 1,
}

function depsWith(stored: SubscriptionRecord[]) {
  const remove = vi.fn(async (id: string) => stored.find((subscription) => subscription.id === id) ?? null)
  const deps = {
    subscriptionsRepo: {
      findByList: vi.fn(async (listId: string) => stored.find((item) => item.listId === listId) ?? null),
      remove,
    },
  } as never as Deps
  return { deps, remove }
}

describe('synced playlists', () => {
  it('stops syncing a playlist that was removed [spec: playlists/removed-stops-syncing]', async () => {
    const { deps, remove } = depsWith([SUBSCRIPTION])

    await removeSyncedPlaylist(deps, 'list-1')

    expect(remove).toHaveBeenCalledWith('sub-1')
  })

  it('leaves the playlists that are not synced alone', async () => {
    const { deps, remove } = depsWith([])

    await removeSyncedPlaylist(deps, 'list-2')

    expect(remove).not.toHaveBeenCalled()
  })
})

describe('moveSongFollows [spec: music/playlists/one-song]', () => {
  it('moves a merged song’s follows to the song it became, safely twice', async () => {
    const moveItem = vi.fn(async (_from: string, _to: string, _now: number) => undefined)
    const deps = { subscriptionsRepo: { moveItem } } as unknown as Pick<Deps, 'subscriptionsRepo'>
    await moveSongFollows(deps, { fromItemId: 'platform', toItemId: 'song' })
    await moveSongFollows(deps, { fromItemId: 'platform', toItemId: 'song' })
    expect(moveItem.mock.calls.map(([from, to]) => [from, to])).toEqual([
      ['platform', 'song'],
      ['platform', 'song'],
    ])
  })
})
