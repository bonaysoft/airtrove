import { ResourceNotFoundError } from '@server/kernel/errors'
import { authorKey } from '@server/modules/library'
import { createMemoryLibraryCatalog } from '@server/modules/library/testing'
import type { MediaSeasonSummary } from '@shared/types/metadata'
import { describe, expect, it, vi } from 'vitest'
import { createMemorySubscriptionsRepo } from '../testing'
import type { Deps } from './deps'
import {
  airedSeasons,
  changeSubscription,
  followSubject,
  getSubscription,
  listSubscriptions,
  markSubscriptionSeen,
  readSeries,
  SubscriptionInvalidError,
  subscriptionSubject,
  unfollowSubject,
} from './subscriptions'

vi.mock('@server/modules/metadata', async (original) => ({
  ...(await original<typeof import('@server/modules/metadata')>()),
  resolveSourceTarget: vi.fn(async () => ({ provider: 'tmdb' })),
}))
vi.mock('./item-cards', () => ({
  titleCard: vi.fn(async () => ({ title: 'Severance', posterUrl: 'https://img.test/severance.jpg' })),
}))
const seriesItem = vi.hoisted(() => ({
  followSeries: vi.fn(async (deps: Deps, _subjectKey: string) => {
    const ids = await deps.libraryCatalog.describe({
      collection: 'tvshows',
      items: [
        {
          key: { type: 'Series', provider: 'tmdb-tv', externalId: '95396' },
          card: { title: 'Severance', details: { posterPath: 'https://img.test/severance.jpg' } },
        },
      ],
    })
    return ids.at(-1) as string
  }),
  followedSeriesItem: vi.fn(),
}))
vi.mock('@server/modules/library', async (original) => ({
  ...(await original<typeof import('@server/modules/library')>()),
  ...seriesItem,
}))
const artistPage = vi.hoisted(() =>
  vi.fn(async () => ({
    id: '019ff41a-7da6-708f-8b05-44d4d0373685',
    name: 'Radiohead',
    photoUrl: 'https://img.test/radiohead.jpg',
  })),
)
vi.mock('@server/modules/metadata/usecases/music-artist', () => ({ getMusicArtistPage: artistPage }))
vi.mock('@server/modules/metadata/usecases/book-authors', () => ({
  getBookAuthor: vi.fn(async () => ({
    id: '019ff41a-7da6-708f-8b05-44d4d0373686',
    name: 'Ursula K. Le Guin',
    photoUrl: null,
  })),
}))

const NOW = Date.parse('2026-06-01T08:00:00.000Z')
const ARTIST = 'airmeta:artist:019ff41a-7da6-708f-8b05-44d4d0373685'
const AUTHOR = 'airmeta:author:019ff41a-7da6-708f-8b05-44d4d0373686'
const SERIES = 'tmdb:tv:95396'

function setup() {
  const subscriptions = createMemorySubscriptionsRepo()
  const catalog = createMemoryLibraryCatalog()
  const withdrawForSubscription = vi.fn(async () => ['pending-request'])
  const seasons = vi.fn(async () => [
    { seasonNumber: 0, airDate: '2021-01-01' },
    { seasonNumber: 1, airDate: '2022-02-18' },
    { seasonNumber: 2, airDate: '2025-01-17' },
    { seasonNumber: 3, airDate: '2027-01-01' },
  ])
  const deps = {
    subscriptionsRepo: subscriptions,
    libraryCatalog: catalog,
    requestsRepo: { withdrawForSubscription },
    mediaProvider: { seasons },
    events: { publish: vi.fn(async () => undefined) },
  } as unknown as Deps
  artistPage.mockClear()
  return { deps, subscriptions, catalog, withdrawForSubscription, seasons }
}

describe('following', () => {
  it('tells what can be followed', () => {
    expect(subscriptionSubject(ARTIST)).toBe('artist')
    expect(subscriptionSubject(AUTHOR)).toBe('author')
    expect(subscriptionSubject('airmeta:author:am-01a27b62-3357-7afc-a8f4-40381b5ded59')).toBe('author')
    expect(subscriptionSubject('musicbrainz:artist:a74b1b7f-71a5-4011-9441-d0b5e4122711')).toBeNull()
    expect(subscriptionSubject('doubanbook:author:4561353')).toBeNull()
    expect(subscriptionSubject(SERIES)).toBe('series')
    expect(subscriptionSubject('qidian:novel:1')).toBeNull()
    expect(subscriptionSubject('tmdb:movie:1')).toBeNull()
  })

  it('follows to be told by default, and takes a scope and formats only where they apply', async () => {
    const { deps, subscriptions } = setup()
    await expect(followSubject(deps, 'alice', ARTIST, {}, 'en', NOW)).resolves.toMatchObject({
      subject: 'artist',
      subjectKey: ARTIST,
      mode: 'notify',
      scope: null,
      bookFormats: null,
      title: 'Radiohead',
      imageUrl: 'https://img.test/radiohead.jpg',
      newCount: 0,
      createdAt: new Date(NOW).toISOString(),
    })
    expect(subscriptions.rows[0]).toMatchObject({
      source: 'artist',
      action: 'notify',
      nextCheckAt: NOW,
      checkedAt: null,
    })
    await expect(
      followSubject(deps, 'alice', AUTHOR, { mode: 'auto', bookFormats: 'both' }, 'en', NOW),
    ).resolves.toMatchObject({
      mode: 'auto',
      scope: 'new',
      bookFormats: 'both',
      title: 'Ursula K. Le Guin',
      imageUrl: null,
    })
    await expect(followSubject(deps, 'alice', SERIES, { scope: 'all' })).rejects.toBeInstanceOf(
      SubscriptionInvalidError,
    )
    await expect(followSubject(deps, 'alice', ARTIST, { bookFormats: 'ebook' })).rejects.toBeInstanceOf(
      SubscriptionInvalidError,
    )
    await expect(followSubject(deps, 'alice', 'tmdb:movie:1', {})).rejects.toBeInstanceOf(SubscriptionInvalidError)
  })

  it('follows an artist and an author under the ids their old addresses resolve to', async () => {
    const { deps, subscriptions } = setup()
    await followSubject(deps, 'alice', 'airmeta:artist:mb-a74b1b7f-71a5-4011-9441-d0b5e4122711', {})
    await followSubject(deps, 'alice', 'airmeta:author:ol-OL31353A', {})
    expect(subscriptions.rows.map((row) => row.sourceKey)).toEqual([ARTIST, AUTHOR])
  })

  it('describes the subject in the catalog once, and shows each follow by it', async () => {
    const { deps, catalog } = setup()
    const alice = await followSubject(deps, 'alice', ARTIST, {}, 'en', NOW)
    const bob = await followSubject(deps, 'bob', ARTIST, {}, 'en', NOW)
    expect(artistPage).toHaveBeenCalledTimes(1)
    expect(catalog.items.size).toBe(1)
    expect(bob).toMatchObject({ title: 'Radiohead', imageUrl: 'https://img.test/radiohead.jpg' })
    expect(alice.id).not.toBe(bob.id)
  })

  it('reads an author the catalog knows from it, not from its page', async () => {
    const { deps, catalog } = setup()
    await catalog.put(authorKey('019ff41a-7da6-708f-8b05-44d4d0373686'), { title: 'Le Guin' })
    await expect(followSubject(deps, 'alice', AUTHOR, {}, 'en', NOW)).resolves.toMatchObject({
      subject: 'author',
      title: 'Le Guin',
      bookFormats: 'ebook',
    })
  })

  it('refuses an author whose id names no source', async () => {
    const { deps } = setup()
    await expect(followSubject(deps, 'alice', 'airmeta:author:not an id', {})).rejects.toBeInstanceOf(
      SubscriptionInvalidError,
    )
  })

  it('follows a series by its show [spec: follows/series-new-seasons]', async () => {
    const { deps, seasons } = setup()
    seriesItem.followSeries.mockClear()
    await expect(followSubject(deps, 'alice', SERIES, { mode: 'auto' }, 'en', NOW)).resolves.toMatchObject({
      subject: 'series',
      mode: 'auto',
      scope: null,
      title: 'Severance',
      imageUrl: 'https://img.test/severance.jpg',
    })
    expect(seriesItem.followSeries).toHaveBeenCalledWith(deps, SERIES)
    expect(airedSeasons((await seasons()) as MediaSeasonSummary[], NOW)).toEqual([1, 2])
    expect(airedSeasons([], NOW)).toEqual([])
    await expect(readSeries(deps, 'tmdb:movie:1')).rejects.toBeInstanceOf(SubscriptionInvalidError)
  })

  it('following again keeps how it was followed unless asked otherwise', async () => {
    const { deps, subscriptions } = setup()
    await followSubject(deps, 'alice', AUTHOR, { mode: 'auto', scope: 'all', bookFormats: 'audiobook' }, 'en', NOW)
    await expect(followSubject(deps, 'alice', AUTHOR, {}, 'en', NOW + 1)).resolves.toMatchObject({
      mode: 'auto',
      scope: 'all',
      bookFormats: 'audiobook',
    })
    expect(subscriptions.rows).toHaveLength(1)
  })

  it('changes how a follow is followed, and reads it at the next run when it starts requesting', async () => {
    const { deps, subscriptions } = setup()
    await followSubject(deps, 'alice', ARTIST, {}, 'en', NOW)
    Object.assign(subscriptions.rows[0] as object, { nextCheckAt: NOW + 1000 })
    await expect(
      changeSubscription(deps, 'alice', ARTIST, { mode: 'auto', scope: 'all' }, NOW + 5),
    ).resolves.toMatchObject({ mode: 'auto', scope: 'all', title: 'Radiohead' })
    expect(subscriptions.rows[0]?.nextCheckAt).toBe(NOW + 5)
    await changeSubscription(deps, 'alice', ARTIST, { scope: 'new' }, NOW + 6)
    expect(subscriptions.rows[0]).toMatchObject({ scope: 'new', nextCheckAt: NOW + 5 })
    await expect(changeSubscription(deps, 'alice', ARTIST, { mode: 'notify' })).resolves.toMatchObject({
      mode: 'notify',
      scope: null,
    })
    await expect(changeSubscription(deps, 'bob', ARTIST, {})).rejects.toBeInstanceOf(ResourceNotFoundError)
    await expect(changeSubscription(deps, 'alice', 'tmdb:movie:1', {})).rejects.toBeInstanceOf(ResourceNotFoundError)
  })

  it('gives up a change to a follow that ended meanwhile', async () => {
    const { deps, subscriptions } = setup()
    await followSubject(deps, 'alice', ARTIST, {}, 'en', NOW)
    subscriptions.update = async () => null
    await expect(changeSubscription(deps, 'alice', ARTIST, { mode: 'auto' })).rejects.toBeInstanceOf(
      ResourceNotFoundError,
    )
  })

  it('lists the member’s follows by subject, and finds one by its key', async () => {
    const { deps } = setup()
    await followSubject(deps, 'alice', ARTIST, {}, 'en', NOW)
    await followSubject(deps, 'alice', SERIES, {}, 'en', NOW + 1)
    await followSubject(deps, 'bob', AUTHOR, {}, 'en', NOW)
    expect(
      (await listSubscriptions(deps, 'alice', undefined, { limit: 100, offset: 0 })).items.map(
        (follow) => follow.title,
      ),
    ).toEqual(['Severance', 'Radiohead'])
    expect(
      (await listSubscriptions(deps, 'alice', 'artist', { limit: 100, offset: 0 })).items.map(
        (follow) => follow.subjectKey,
      ),
    ).toEqual([ARTIST])
    await expect(getSubscription(deps, 'alice', SERIES)).resolves.toMatchObject({ subject: 'series' })
    await expect(getSubscription(deps, 'alice', AUTHOR)).resolves.toBeNull()
    await expect(getSubscription(deps, 'alice', 'tmdb:movie:1')).resolves.toBeNull()
  })

  it('shows a follow whose subject is not in the catalog by its key', async () => {
    const { deps, subscriptions } = setup()
    await followSubject(deps, 'alice', ARTIST, {}, 'en', NOW)
    Object.assign(subscriptions.rows[0] as object, { itemId: null })
    await expect(getSubscription(deps, 'alice', ARTIST)).resolves.toMatchObject({ title: ARTIST, imageUrl: null })
  })

  it('marks a follow’s new works seen', async () => {
    const { deps, subscriptions } = setup()
    await followSubject(deps, 'alice', ARTIST, {}, 'en', NOW)
    Object.assign(subscriptions.rows[0] as object, { newCount: 3 })
    await markSubscriptionSeen(deps, 'alice', ARTIST)
    expect(subscriptions.rows[0]?.newCount).toBe(0)
    await expect(markSubscriptionSeen(deps, 'bob', ARTIST)).rejects.toBeInstanceOf(ResourceNotFoundError)
  })

  it('withdraws the requests a follow made that are not downloading when it ends [spec: follows/unfollow-withdraws-requests]', async () => {
    const { deps, subscriptions, withdrawForSubscription } = setup()
    const follow = await followSubject(deps, 'alice', ARTIST, { mode: 'auto' }, 'en', NOW)
    await expect(unfollowSubject(deps, 'alice', ARTIST, NOW + 1)).resolves.toEqual(['pending-request'])
    expect(withdrawForSubscription).toHaveBeenCalledWith(follow.id, NOW + 1)
    expect(deps.events.publish).toHaveBeenCalledWith({
      name: 'request.withdrawn',
      payload: { requestId: 'pending-request' },
    })
    expect(subscriptions.rows).toEqual([])
    await expect(unfollowSubject(deps, 'alice', ARTIST)).rejects.toBeInstanceOf(ResourceNotFoundError)
  })
})
