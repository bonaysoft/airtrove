import { ResourceNotFoundError } from '@server/kernel/errors'
import { albumKey, movieKey, PROVIDERS, seasonKey, seriesKey } from '@server/modules/library'
import { createMemoryLibraryCatalog } from '@server/modules/library/testing'
import { createMemoryRequestsRepo } from '@server/modules/requests/testing'
import { plainlyRequested } from '@server/test-support/requested-items'
import { describe, expect, it, vi } from 'vitest'
import type { SubscriptionRecord } from '../ports'
import { createMemorySubscriptionsRepo, subscriptionRecord } from '../testing'
import type { Deps } from './deps'
import { deleteImportList } from './import-lists'
import { unfollowSubject } from './subscriptions'

const NOW = 1000
const ARTIST = 'airmeta:artist:019ff41a-7da6-708f-8b05-44d4d0373685'

function setup() {
  const catalog = createMemoryLibraryCatalog()
  const requests = createMemoryRequestsRepo(catalog)
  const subscriptions = createMemorySubscriptionsRepo()
  const publish = vi.fn(async () => undefined)
  const deps = {
    subscriptionsRepo: subscriptions,
    requestsRepo: requests,
    libraryCatalog: catalog,
    mediaKinds: plainlyRequested(),
    events: { publish },
  } as unknown as Deps
  const list = (id: string, extra: Partial<SubscriptionRecord> = {}) => {
    const record = subscriptionRecord({
      id,
      userId: 'alice',
      source: 'list',
      sourceKey: `tmdb:${id}`,
      action: 'request',
      createdAt: 1,
      ...extra,
    })
    subscriptions.rows.push(record)
    return record
  }
  const request = (
    id: string,
    itemId: string,
    subscriptionId: string | null,
    status: 'pending' | 'approved' = 'pending',
  ) =>
    requests.create({
      id,
      requestedByUserId: 'alice',
      itemId,
      createdAt: 10,
      status,
      subscriptionId,
    })
  const holds = (subscriptionId: string, itemId: string, state: 'seen' | 'skipped' | 'waiting') =>
    subscriptions.recordItems(subscriptionId, [{ itemId, state }], NOW)
  return { deps, catalog, requests, subscriptions, publish, list, request, holds }
}

describe('ending a subscription', () => {
  it('keeps a shared request on the other list, then withdraws it when the last one ends [spec: imports/shared-request-stays]', async () => {
    const f = setup()
    const a = f.list('a')
    const b = f.list('b', { createdAt: 2 })
    const film = await f.catalog.put(movieKey(1), { title: 'Film X' })
    await f.request('r1', film, a.id)
    await f.holds(b.id, film, 'skipped')

    await deleteImportList(f.deps, 'alice', a.id)
    expect((await f.requests.get('r1'))?.subscriptionId).toBe(b.id)
    expect(f.publish).not.toHaveBeenCalled()

    await deleteImportList(f.deps, 'alice', b.id)
    expect(await f.requests.get('r1')).toBeNull()
    expect(f.publish).toHaveBeenCalledTimes(1)
    expect(f.publish).toHaveBeenCalledWith({ name: 'request.withdrawn', payload: { requestId: 'r1' } })
  })

  it('passes a request to another list that is waiting for it', async () => {
    const f = setup()
    const a = f.list('a')
    const b = f.list('b', { createdAt: 2 })
    const film = await f.catalog.put(movieKey(2), { title: 'Film X' })
    await f.request('r1', film, a.id)
    await f.holds(b.id, film, 'waiting')

    await deleteImportList(f.deps, 'alice', a.id)
    expect((await f.requests.get('r1'))?.subscriptionId).toBe(b.id)
  })

  it('withdraws a request another list has only seen, or holds while set to save only', async () => {
    const first = setup()
    const a1 = first.list('a')
    const seen = first.list('b', { createdAt: 2 })
    const film1 = await first.catalog.put(movieKey(3), { title: 'Film X' })
    await first.request('r1', film1, a1.id)
    await first.holds(seen.id, film1, 'seen')
    await deleteImportList(first.deps, 'alice', a1.id)
    expect(await first.requests.get('r1')).toBeNull()

    const second = setup()
    const a2 = second.list('a')
    const marking = second.list('b', { createdAt: 2, action: 'mark' })
    const film2 = await second.catalog.put(movieKey(4), { title: 'Film X' })
    await second.request('r2', film2, a2.id)
    await second.holds(marking.id, film2, 'skipped')
    await deleteImportList(second.deps, 'alice', a2.id)
    expect(await second.requests.get('r2')).toBeNull()
  })

  it('does not pass a request to another member’s list', async () => {
    const f = setup()
    const a = f.list('a')
    const bobs = f.list('b', { userId: 'bob', createdAt: 2 })
    const film = await f.catalog.put(movieKey(5), { title: 'Film X' })
    await f.request('r1', film, a.id)
    await f.holds(bobs.id, film, 'skipped')

    await deleteImportList(f.deps, 'alice', a.id)
    expect(await f.requests.get('r1')).toBeNull()
  })

  it('passes on season 1 of a series to a list holding its series, but not a later season', async () => {
    const first = setup()
    const a = first.list('a')
    const b = first.list('b', { createdAt: 2 })
    const series = await first.catalog.put(seriesKey(95396), { title: 'Severance' })
    const seasonOne = await first.catalog.put(seasonKey(95396, 1), { title: 'Season 1' })
    await first.request('r1', seasonOne, a.id)
    await first.holds(b.id, series, 'skipped')

    await deleteImportList(first.deps, 'alice', a.id)
    expect((await first.requests.get('r1'))?.subscriptionId).toBe(b.id)

    const second = setup()
    const follow = second.list('follow', {
      source: 'series',
      sourceKey: 'tmdb:tv:95396',
      createdAt: 1,
    })
    const other = second.list('b', { createdAt: 2 })
    const seriesItem = await second.catalog.put(seriesKey(95396), { title: 'Severance' })
    const seasonThree = await second.catalog.put(seasonKey(95396, 3), { title: 'Season 3' })
    await second.request('r2', seasonThree, follow.id)
    await second.holds(other.id, seriesItem, 'skipped')

    await unfollowSubject(second.deps, 'alice', 'tmdb:tv:95396', NOW)
    expect(await second.requests.get('r2')).toBeNull()
  })

  it('finds the catalog item of an undescribed request to pass it on', async () => {
    const f = setup()
    const a = f.list('a')
    const b = f.list('b', { createdAt: 2 })
    const film = await f.catalog.put(movieKey(6), { title: 'Film X' })
    await f.requests.create({
      id: 'r1',
      requestedByUserId: 'alice',
      asked: {
        workKey: `Movie:${PROVIDERS.tmdbMovie}:6`,
        mediaKey: 'tmdb:movie:6',
        seasonNumber: null,
        bookFormat: null,
        markOnDescribe: false,
      },
      createdAt: 10,
      status: 'pending',
      subscriptionId: a.id,
    })
    await f.holds(b.id, film, 'skipped')

    await deleteImportList(f.deps, 'alice', a.id)
    expect((await f.requests.get('r1'))?.subscriptionId).toBe(b.id)
  })

  it('keeps a shared album request when an artist follow ends', async () => {
    const f = setup()
    f.list('artist', {
      source: 'artist',
      sourceKey: ARTIST,
      action: 'request',
      createdAt: 1,
    })
    const b = f.list('b', { createdAt: 2 })
    const album = await f.catalog.put(albumKey('mb-b1392450-e666-3926-a536-22c65f834433'), {
      title: 'OK Computer',
    })
    await f.request('r1', album, 'artist')
    await f.holds(b.id, album, 'skipped')

    await unfollowSubject(f.deps, 'alice', ARTIST, NOW)
    expect((await f.requests.get('r1'))?.subscriptionId).toBe(b.id)
  })

  it('does not throw when a request’s item has no catalog card, and withdraws it', async () => {
    const f = setup()
    const a = f.list('a')
    f.list('b', { createdAt: 2 })
    await f.requests.store.create({
      id: 'r1',
      requestedByUserId: 'alice',
      itemId: 'missing-item',
      createdAt: 10,
      status: 'pending',
      subscriptionId: a.id,
    })

    await expect(deleteImportList(f.deps, 'alice', a.id)).resolves.toBeUndefined()
    expect(f.requests.store.rows.get('r1')?.deletedAt).not.toBeNull()
  })

  it('removes a list with no requests and no other subscriptions quietly', async () => {
    const f = setup()
    const a = f.list('a')

    await deleteImportList(f.deps, 'alice', a.id)
    expect(await f.subscriptions.get(a.id)).toBeNull()
    expect(f.publish).not.toHaveBeenCalled()
  })

  it('refuses another member’s list or another kind of follow without withdrawing anything', async () => {
    const f = setup()
    const a = f.list('a')
    f.list('artist', { source: 'artist', sourceKey: ARTIST, action: 'request', createdAt: 2 })
    const film = await f.catalog.put(movieKey(7), { title: 'Film X' })
    await f.request('r1', film, a.id)

    await expect(deleteImportList(f.deps, 'bob', a.id)).rejects.toBeInstanceOf(ResourceNotFoundError)
    await expect(deleteImportList(f.deps, 'alice', 'artist')).rejects.toBeInstanceOf(ResourceNotFoundError)
    expect(await f.requests.get('r1')).not.toBeNull()
    expect(await f.subscriptions.get(a.id)).not.toBeNull()
    expect(f.publish).not.toHaveBeenCalled()
  })
})
