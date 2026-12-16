import type { Env } from '@server/env'
import { MetadataBusyError } from '@server/kernel/errors'
import { albumKey, artistKey, authorKey, bookKey, type CatalogKey, seriesKey } from '@server/modules/library'
import { createMemoryLibraryCatalog } from '@server/modules/library/testing'
import { createMemorySiteSettings } from '@server/modules/platform'
import { fulfilRequest, requestedItem } from '@server/modules/requests'
import { createMemoryRequestsRepo } from '@server/modules/requests/testing'
import { testMediaKinds } from '@server/test-support/media-kinds'
import { plainlyRequested } from '@server/test-support/requested-items'
import type { BookSearchItem, MediaSeasonSummary } from '@shared/types/metadata'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SubscriptionRecord } from '../ports'
import { createMemorySubscriptionsRepo, subscriptionRecord } from '../testing'
import type { Deps } from './deps'
import { checkSubscription, checkSubscriptions, RETRY_MS, subjectTitle } from './subscription-check'
import { CONTINUE_MS, SUBSCRIPTION_CHECK_MS } from './subscription-sources'

const notify = vi.hoisted(() => vi.fn(async () => {}))
const notifyRequest = vi.hoisted(() => vi.fn(async () => {}))
vi.mock('@server/modules/requests/usecases/notifications', () => ({ notifyRequest, notifyDownloadCompleted: vi.fn() }))
vi.mock('@server/modules/notifications', async (original) => ({
  ...(await original<typeof import('@server/modules/notifications')>()),
  notify,
}))
vi.mock('@server/modules/metadata', async (original) => ({
  ...(await original<typeof import('@server/modules/metadata')>()),
  resolveMusicTargets: vi.fn(async () => ({})),
}))
const authorWorks = vi.hoisted(() => ({ value: null as BookSearchItem[] | null }))
vi.mock('./author-follows', async (original) => ({
  ...(await original<typeof import('./author-follows')>()),
  readAuthorWorks: vi.fn(async () => authorWorks.value),
}))
const series = vi.hoisted(() => ({ seasons: [] as MediaSeasonSummary[] }))
vi.mock('./subscriptions', async (original) => ({
  ...(await original<typeof import('./subscriptions')>()),
  readSeries: vi.fn(async () => ({
    display: { title: 'Severance', imageUrl: 'https://img.test/severance.jpg' },
    seasons: series.seasons,
  })),
}))

const DAY = 24 * 60 * 60 * 1000
const FOLLOWED = Date.parse('2026-06-01T08:00:00.000Z')
const ARTIST_ID = 'mb-a74b1b7f-71a5-4011-9441-d0b5e4122711'
const ARTIST = `airmeta:artist:${ARTIST_ID}`
const AUTHOR = 'airmeta:author:ol-OL31353A'
const SERIES = 'tmdb:tv:95396'
const ids = new Map<string, string>()
const mbid = (name: string) => {
  if (!ids.has(name)) ids.set(name, `00000000-0000-4000-8000-${String(ids.size + 1).padStart(12, '0')}`)
  return ids.get(name) as string
}
const albumMediaKey = (id: string) => `airmeta:album:mb-${mbid(id)}`
const album = (
  id: string,
  firstReleaseDate: string,
  kind: { primaryType?: string; secondaryTypes?: string[]; appearance?: boolean } = {},
) => ({
  mediaKey: albumMediaKey(id),
  title: `Album ${id}`,
  releaseYear: firstReleaseDate.slice(0, 4),
  firstReleaseDate,
  primaryType: kind.primaryType ?? 'Album',
  secondaryTypes: kind.secondaryTypes ?? [],
  appearance: kind.appearance ?? false,
  coverArt: { frontUrl: null, frontThumbnailUrl: `https://covers.test/${id}.jpg` },
})
const workKey = (id: string) => `airmeta:book:01a27b62-3357-7afc-a8f4-${id.slice(2, -1).padStart(12, '0')}`
const book = (id: string, year: number): BookSearchItem => ({
  mediaKey: workKey(id),
  title: `Book ${id}`,
  authors: ['Ursula K. Le Guin'],
  languages: [],
  firstPublishYear: year,
  coverUrl: null,
  isbnCandidates: [],
  editionKeys: [],
  aliases: [],
})
const season = (seasonNumber: number, airDate: string | null): MediaSeasonSummary => ({
  id: seasonNumber,
  seasonNumber,
  title: `Season ${seasonNumber}`,
  overview: '',
  posterUrl: null,
  airDate,
  episodeCount: 10,
  rating: null,
})

function memoryRequests() {
  const catalog = createMemoryLibraryCatalog()
  const repo = createMemoryRequestsRepo(catalog)
  return {
    catalog,
    repo,
    async rows() {
      const found = await Promise.all([...repo.store.rows.keys()].map((id) => repo.get(id)))
      return found.filter((request) => request !== null)
    },
    async describe(deps: Deps) {
      for (const request of await this.rows()) if (!request.itemId) await fulfilRequest(deps, {} as Env, request.id)
    },
    async create(input: {
      id: string
      requestedByUserId: string
      mediaKey: string
      title: string
      createdAt: number
      status?: 'pending' | 'approved'
    }) {
      const named = requestedItem(testMediaKinds.request, { mediaKey: input.mediaKey })
      if (!named) throw new Error(`${input.mediaKey} cannot be requested`)
      const itemId = await catalog.put(named.key, { title: input.title })
      return repo.create({
        id: input.id,
        requestedByUserId: input.requestedByUserId,
        itemId,
        createdAt: input.createdAt,
        status: input.status ?? 'pending',
        subscriptionId: null,
      })
    },
  }
}

const SUBJECTS: Record<'artist' | 'author' | 'series', { key: CatalogKey; title: string }> = {
  artist: { key: artistKey(ARTIST_ID), title: 'Radiohead' },
  author: { key: authorKey('ol-OL31353A'), title: 'Ursula K. Le Guin' },
  series: { key: seriesKey(95396), title: 'Severance' },
}

function setup(options: { admins?: string[]; quota?: number | null; autoApprove?: boolean } = {}) {
  const subscriptions = createMemorySubscriptionsRepo(new Set(options.admins ?? []))
  const requests = memoryRequests()
  const artist = vi.fn(async () => ({ name: 'Radiohead', albums: albums.value }))
  const albums = { value: [] as ReturnType<typeof album>[] }
  const quota = options.quota ?? null
  const deps = {
    subscriptionsRepo: subscriptions,
    requestsRepo: requests.repo,
    libraryCatalog: requests.catalog,
    membersRepo: { get: async (id: string) => ({ role: options.admins?.includes(id) ? 'admin' : 'user' }) },
    userSettings: {
      get: async () => ({
        autoApprove: options.autoApprove ?? false,
        weeklyQuotas: { movie: quota, tv: quota, music: quota, book: quota },
      }),
    },
    siteSettings: createMemorySiteSettings(),
    artistAlbums: { read: artist },
    mediaKinds: plainlyRequested(),
  } as unknown as Deps
  const follow = async (
    record: Partial<SubscriptionRecord> & Pick<SubscriptionRecord, 'source'> & { source: keyof typeof SUBJECTS },
  ) => {
    const subject = SUBJECTS[record.source]
    const itemId = await requests.catalog.put(subject.key, { title: subject.title })
    const created = subscriptionRecord({
      id: `follow-${subscriptions.rows.length + 1}`,
      userId: 'alice',
      sourceKey: record.source === 'artist' ? ARTIST : record.source === 'author' ? AUTHOR : SERIES,
      itemId,
      nextCheckAt: FOLLOWED,
      createdAt: FOLLOWED,
      ...record,
    })
    subscriptions.rows.push(created)
    return created
  }
  const handled = async (id = 'follow-1') => {
    const items = subscriptions.handled.get(id) ?? new Map()
    const views = await requests.catalog.views([...items.keys()])
    const name = (itemId: string) => {
      const view = views.get(itemId)
      return view?.seasonNumber ? `Season ${view.seasonNumber}` : (view?.title ?? itemId)
    }
    return Object.fromEntries([...items].map(([itemId, item]) => [name(itemId), item.state]))
  }
  return { deps, subscriptions, requests, albums, artist, follow, handled }
}

afterEach(() => vi.useRealTimers())

beforeEach(() => {
  notify.mockClear()
  notifyRequest.mockClear()
  authorWorks.value = null
  series.seasons = []
})

describe('an artist follow [spec: follows/artist-new-albums]', () => {
  it('that tells counts the albums out from the day of the follow and tells of them once [spec: notifications/new-works]', async () => {
    const f = setup()
    f.albums.value = [album('old', '2001-05-01')]
    await f.follow({ source: 'artist' })

    await checkSubscriptions(f.deps, null, FOLLOWED)
    expect(notify).not.toHaveBeenCalled()
    expect(f.subscriptions.rows[0]).toMatchObject({
      checkedAt: FOLLOWED,
      nextCheckAt: FOLLOWED + SUBSCRIPTION_CHECK_MS,
      newCount: 0,
    })
    expect(await f.handled()).toEqual({ 'Album old': 'seen' })

    f.albums.value = [album('new', '2026-06-20'), album('ep', '2026-06-21'), album('old', '2001-05-01')]
    await checkSubscriptions(f.deps, null, FOLLOWED + SUBSCRIPTION_CHECK_MS)
    expect(notify).toHaveBeenCalledTimes(1)
    expect(notify).toHaveBeenCalledWith(
      f.deps,
      {
        event: 'new-works',
        requesterId: 'alice',
        payload: { title: 'Radiohead', count: 2, works: ['Album new', 'Album ep'], followed: 'artist' },
      },
      FOLLOWED + SUBSCRIPTION_CHECK_MS,
    )
    expect(f.subscriptions.rows[0]?.newCount).toBe(2)
    expect(await f.requests.rows()).toEqual([])

    await checkSubscriptions(f.deps, null, FOLLOWED + 2 * SUBSCRIPTION_CHECK_MS)
    expect(notify).toHaveBeenCalledTimes(1)
    expect(f.subscriptions.rows[0]?.newCount).toBe(2)
    expect(f.subscriptions.rows[0]?.lastResult).toEqual({
      scanned: 3,
      added: 0,
      saved: 0,
      watched: 0,
      requested: 0,
      unmatched: 0,
      pending: 0,
      held: 0,
      remaining: 0,
    })
  })

  it('sends the full count and first five titles when a check finds more than five new works', async () => {
    const f = setup()
    f.albums.value = Array.from({ length: 7 }, (_, i) => album(`n${i + 1}`, '2026-06-20'))
    await f.follow({ source: 'artist' })

    await checkSubscriptions(f.deps, null, FOLLOWED + SUBSCRIPTION_CHECK_MS)
    expect(notify).toHaveBeenCalledWith(
      f.deps,
      {
        event: 'new-works',
        requesterId: 'alice',
        payload: {
          title: 'Radiohead',
          count: 7,
          works: ['Album n1', 'Album n2', 'Album n3', 'Album n4', 'Album n5'],
          followed: 'artist',
        },
      },
      FOLLOWED + SUBSCRIPTION_CHECK_MS,
    )
  })

  it('that requests asks for each new album as the member, under approval [spec: music/artists/airmeta-follow]', async () => {
    const f = setup()
    f.albums.value = [
      album('new', '2026-06-20'),
      album('held', '2026-06-22'),
      album('open', '2026-06-23'),
      album('old', '2001-05-01'),
    ]
    await f.requests.catalog.hold(albumKey(`mb-${mbid('held')}`))
    await f.requests.create({
      id: 'bobs',
      requestedByUserId: 'bob',
      mediaKey: albumMediaKey('open'),
      title: 'Album open',
      createdAt: FOLLOWED,
    })
    await f.follow({ source: 'artist', action: 'request', scope: 'new' })

    await checkSubscriptions(f.deps, null, FOLLOWED + DAY)
    await f.requests.describe(f.deps)

    const made = (await f.requests.rows()).filter((row) => row.requestedByUserId === 'alice')
    expect(made).toEqual([
      expect.objectContaining({ mediaKey: albumMediaKey('new'), status: 'pending', subscriptionId: 'follow-1' }),
    ])
    expect(notifyRequest).toHaveBeenCalledWith(f.deps, 'request-pending', expect.objectContaining({ id: made[0]?.id }))
    expect(f.artist).toHaveBeenCalledTimes(1)
    expect(notify).not.toHaveBeenCalled()
    expect(await f.handled()).toEqual({
      'Album new': 'requested',
      Held: 'skipped',
      'Album open': 'skipped',
      'Album old': 'seen',
    })
    expect(f.subscriptions.rows[0]).toMatchObject({ newCount: 0, lastResult: expect.objectContaining({ held: 1 }) })
  })

  it('never requests the same album twice, even once its request is withdrawn', async () => {
    const f = setup({ autoApprove: true })
    f.albums.value = [album('new', '2026-06-20')]
    await f.follow({ source: 'artist', action: 'request', scope: 'new' })

    await checkSubscriptions(f.deps, null, FOLLOWED + DAY)
    const [made] = await f.requests.rows()
    expect(made).toMatchObject({ mediaKey: albumMediaKey('new'), status: 'approved', nextSearchAt: FOLLOWED + DAY })
    await f.requests.repo.withdraw(made?.id ?? '', 'alice', FOLLOWED + DAY)

    await checkSubscriptions(f.deps, null, FOLLOWED + 2 * DAY)
    await checkSubscriptions(f.deps, null, FOLLOWED + 3 * DAY)
    expect(f.requests.repo.store.rows.size).toBe(1)
    expect(f.artist).toHaveBeenCalledTimes(3)
  })

  it('with every album, requests the earlier ones as well, and resumes at a later check once the quota is spent', async () => {
    const f = setup({ quota: 1, autoApprove: true })
    f.albums.value = [album('b', '2010-01-01'), album('a', '2001-01-01')]
    await f.follow({ source: 'artist', action: 'request', scope: 'all' })
    vi.useFakeTimers({ toFake: ['Date'], now: FOLLOWED })

    await checkSubscriptions(f.deps, null, FOLLOWED)
    expect((await f.requests.rows()).map((row) => [row.mediaKey, row.status, row.nextSearchAt])).toEqual([
      [albumMediaKey('b'), 'approved', FOLLOWED],
    ])
    expect(await f.handled()).toEqual({ 'Album b': 'requested', 'Album a': 'waiting' })
    expect(f.subscriptions.rows[0]?.nextCheckAt).toBe(FOLLOWED + SUBSCRIPTION_CHECK_MS)

    vi.setSystemTime(FOLLOWED + 8 * DAY)
    await checkSubscriptions(f.deps, null, FOLLOWED + 8 * DAY)
    vi.useRealTimers()
    expect((await f.requests.rows()).map((row) => row.mediaKey)).toEqual([albumMediaKey('b'), albumMediaKey('a')])
    expect(await f.handled()).toEqual({ 'Album b': 'requested', 'Album a': 'requested' })
  })

  it('requests twenty albums at a check and continues the rest half an hour later', async () => {
    const f = setup({ autoApprove: true })
    f.albums.value = Array.from({ length: 22 }, (_, index) => album(`many-${index}`, '2001-01-01'))
    await f.follow({ source: 'artist', action: 'request', scope: 'all' })

    await checkSubscriptions(f.deps, null, FOLLOWED)
    expect(await f.requests.rows()).toHaveLength(20)
    expect(f.subscriptions.rows[0]?.nextCheckAt).toBe(FOLLOWED + CONTINUE_MS)

    await checkSubscriptions(f.deps, null, FOLLOWED + CONTINUE_MS)
    expect(await f.requests.rows()).toHaveLength(22)
    expect(f.subscriptions.rows[0]?.nextCheckAt).toBe(FOLLOWED + CONTINUE_MS + SUBSCRIPTION_CHECK_MS)
  })

  it('counts and requests only their own studio albums and EPs, never singles, live albums, compilations or appearances', async () => {
    const f = setup({ autoApprove: true })
    const released = '2026-06-20'
    f.albums.value = [
      album('studio', released),
      album('ep', released, { primaryType: 'EP' }),
      album('single', released, { primaryType: 'Single' }),
      album('live', released, { secondaryTypes: ['Live'] }),
      album('compilation', released, { secondaryTypes: ['Compilation'] }),
      album('remix', released, { primaryType: 'EP', secondaryTypes: ['Remix'] }),
      album('guest', released, { appearance: true }),
    ]
    await f.follow({ source: 'artist' })
    await f.follow({ source: 'artist', userId: 'bob', action: 'request', scope: 'all' })

    await checkSubscriptions(f.deps, null, FOLLOWED + DAY)
    expect(f.artist).toHaveBeenCalledTimes(1)
    expect(notify).toHaveBeenCalledWith(
      f.deps,
      expect.objectContaining({ payload: expect.objectContaining({ count: 2, works: ['Album studio', 'Album ep'] }) }),
      FOLLOWED + DAY,
    )
    expect((await f.requests.rows()).map((row) => row.mediaKey)).toEqual([albumMediaKey('studio'), albumMediaKey('ep')])
  })

  it('adopts at its first check the open requests the member made since it began, and never asks again for a withdrawn one', async () => {
    const f = setup({ admins: ['alice'] })
    f.albums.value = [album('mine', '2026-06-10'), album('gone', '2026-06-11'), album('new', '2026-06-12')]
    const before = await f.requests.create({
      id: 'before',
      requestedByUserId: 'alice',
      mediaKey: albumMediaKey('mine'),
      title: 'Album mine',
      createdAt: FOLLOWED - 1,
    })
    await f.requests.repo.withdraw(before?.id ?? '', 'alice', FOLLOWED - 1)
    const asked = await f.requests.create({
      id: 'mine',
      requestedByUserId: 'alice',
      mediaKey: albumMediaKey('mine'),
      title: 'Album mine',
      createdAt: FOLLOWED + 1,
      status: 'approved',
    })
    const withdrawn = await f.requests.create({
      id: 'gone',
      requestedByUserId: 'alice',
      mediaKey: albumMediaKey('gone'),
      title: 'Album gone',
      createdAt: FOLLOWED + 1,
    })
    await f.requests.repo.withdraw(withdrawn?.id ?? '', 'alice', FOLLOWED + 1)
    await f.follow({ source: 'artist', action: 'request', scope: 'new' })

    await checkSubscriptions(f.deps, null, FOLLOWED + DAY)
    expect((await f.requests.repo.get(asked?.id ?? ''))?.subscriptionId).toBe('follow-1')
    expect((await f.requests.rows()).map((row) => [row.mediaKey, row.status])).toEqual([
      [albumMediaKey('mine'), 'approved'],
      [albumMediaKey('new'), 'approved'],
    ])
    expect(await f.handled()).toEqual({ 'Album mine': 'skipped', 'Album gone': 'skipped', 'Album new': 'requested' })
  })
})

describe('an author follow [spec: follows/author-new-books]', () => {
  it('requests each new book whole, tells of each one it requested, and skips a book the library holds in any format', async () => {
    const f = setup({ autoApprove: true })
    authorWorks.value = [book('OL3W', 2026), book('OL1W', 1968)]
    await f.follow({ source: 'author', action: 'request', scope: 'new', bookFormats: 'both' })

    await checkSubscriptions(f.deps, null, FOLLOWED)
    expect(await f.requests.rows()).toEqual([])
    expect(await f.handled()).toEqual({ 'Book OL3W': 'seen', 'Book OL1W': 'seen' })

    authorWorks.value = [book('OL6W', 2027), book('OL5W', 2026), book('OL4W', 2026), ...authorWorks.value]
    await f.requests.catalog.hold(bookKey(workKey('OL5W'), 'audiobook') as CatalogKey)
    await checkSubscriptions(f.deps, null, FOLLOWED + SUBSCRIPTION_CHECK_MS)
    expect((await f.requests.rows()).map((row) => [row.mediaKey, row.bookFormat, row.subscriptionId])).toEqual([
      [workKey('OL6W'), null, 'follow-1'],
      [workKey('OL4W'), null, 'follow-1'],
    ])
    expect(notify).toHaveBeenCalledTimes(2)
    expect(notify).toHaveBeenCalledWith(
      f.deps,
      {
        event: 'new-book',
        requesterId: 'alice',
        payload: { title: 'Book OL4W', year: '2026', author: 'Ursula K. Le Guin' },
      },
      FOLLOWED + SUBSCRIPTION_CHECK_MS,
    )
    expect(notify).toHaveBeenCalledWith(
      f.deps,
      expect.objectContaining({ payload: { title: 'Book OL6W', year: '2027', author: 'Ursula K. Le Guin' } }),
      FOLLOWED + SUBSCRIPTION_CHECK_MS,
    )
    expect((await f.handled())['Book OL5W']).toBe('skipped')
  })

  it('with every book, requests the earlier works too, and waits without recording while the works cannot be read', async () => {
    const f = setup({ autoApprove: true })
    await f.follow({ source: 'author', action: 'request', scope: 'all', bookFormats: 'audiobook' })

    await checkSubscriptions(f.deps, null, FOLLOWED)
    expect(f.subscriptions.rows[0]).toMatchObject({ checkedAt: null, nextCheckAt: FOLLOWED + SUBSCRIPTION_CHECK_MS })
    expect(f.subscriptions.handled.size).toBe(0)

    authorWorks.value = [book('OL3W', 2026), book('OL1W', 1968)]
    await checkSubscriptions(f.deps, null, FOLLOWED + SUBSCRIPTION_CHECK_MS)
    expect((await f.requests.rows()).map((row) => [row.mediaKey, row.bookFormat])).toEqual([
      [workKey('OL3W'), null],
      [workKey('OL1W'), null],
    ])
    expect(notify).not.toHaveBeenCalled()
  })
})

describe('a series follow [spec: follows/series-new-seasons]', () => {
  it('requests a season that began airing after the follow', async () => {
    const f = setup({ autoApprove: true })
    series.seasons = [season(0, '2021-01-01'), season(1, '2022-02-18'), season(2, '2025-01-17'), season(3, null)]
    await f.follow({ source: 'series', action: 'request' })

    await checkSubscriptions(f.deps, null, FOLLOWED)
    expect(await f.requests.rows()).toEqual([])
    expect(await f.handled()).toEqual({ 'Season 1': 'seen', 'Season 2': 'seen' })

    series.seasons = [...series.seasons.slice(0, 3), season(3, '2026-06-02')]
    await checkSubscriptions(f.deps, null, FOLLOWED + SUBSCRIPTION_CHECK_MS)
    expect((await f.requests.rows()).map((row) => [row.mediaKey, row.seasonNumber, row.subscriptionId])).toEqual([
      [SERIES, 3, 'follow-1'],
    ])
    expect((await f.handled())['Season 3']).toBe('requested')
  })

  it('that tells counts the new season and tells of it once [spec: notifications/new-works]', async () => {
    const f = setup()
    series.seasons = [season(1, '2022-02-18'), season(2, '2026-06-02')]
    await f.follow({ source: 'series' })
    await checkSubscriptions(f.deps, null, FOLLOWED + DAY)
    expect(notify).toHaveBeenCalledWith(
      f.deps,
      {
        event: 'new-works',
        requesterId: 'alice',
        payload: { title: 'Severance', seasonNumber: 2, followed: 'series' },
      },
      FOLLOWED + DAY,
    )
    expect(f.subscriptions.rows[0]?.newCount).toBe(1)
    expect(await f.requests.rows()).toEqual([])

    await checkSubscriptions(f.deps, null, FOLLOWED + 2 * DAY)
    expect(notify).toHaveBeenCalledTimes(1)
  })
})

describe('the check', () => {
  it('stops while AirMeta is busy, and reads a subject that failed again an hour later', async () => {
    const f = setup()
    await f.follow({ source: 'artist' })
    f.artist.mockRejectedValueOnce(new MetadataBusyError(60))
    await expect(checkSubscriptions(f.deps, null, FOLLOWED)).rejects.toBeInstanceOf(MetadataBusyError)

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    f.artist.mockRejectedValueOnce(new Error('MusicBrainz is down'))
    await checkSubscriptions(f.deps, null, FOLLOWED)
    expect(f.subscriptions.rows[0]).toMatchObject({
      checkedAt: null,
      lastError: 'MusicBrainz is down',
      nextCheckAt: FOLLOWED + RETRY_MS,
    })
    f.artist.mockRejectedValueOnce('not an error')
    await checkSubscriptions(f.deps, null, FOLLOWED + RETRY_MS)
    expect(f.subscriptions.rows[0]?.lastError).toBe('The source could not be read.')
    warn.mockRestore()

    f.artist.mockClear()
    await checkSubscriptions(f.deps, null, FOLLOWED + RETRY_MS + 1)
    expect(f.artist).not.toHaveBeenCalled()
  })

  it('checks one subscription at once as its member, and records and rethrows a failure', async () => {
    const f = setup({ admins: ['alice'] })
    f.albums.value = [album('new', '2026-06-20')]
    const follow = await f.follow({ source: 'artist', action: 'request', scope: 'new' })

    await expect(checkSubscription(f.deps, null, follow, FOLLOWED + DAY)).resolves.toEqual({
      scanned: 1,
      added: 1,
      saved: 0,
      watched: 0,
      requested: 1,
      unmatched: 0,
      pending: 0,
      held: 0,
      remaining: 0,
      more: false,
    })
    expect((await f.requests.rows()).map((row) => row.status)).toEqual(['approved'])

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    f.artist.mockRejectedValueOnce(new Error('MusicBrainz is down'))
    await expect(checkSubscription(f.deps, null, follow, FOLLOWED + 2 * DAY)).rejects.toThrow('MusicBrainz is down')
    warn.mockRestore()
    expect(f.subscriptions.rows[0]).toMatchObject({
      lastError: 'MusicBrainz is down',
      nextCheckAt: FOLLOWED + 2 * DAY + RETRY_MS,
    })
  })

  it('names the subject by its item, else by its title or key', async () => {
    const f = setup()
    const follow = await f.follow({ source: 'artist' })
    expect(await subjectTitle(f.deps, follow)).toBe('Radiohead')
    expect(await subjectTitle(f.deps, { ...follow, itemId: 'missing' })).toBe(ARTIST)
    expect(await subjectTitle(f.deps, { ...follow, itemId: null, title: 'My list' })).toBe('My list')
    expect(await subjectTitle(f.deps, { ...follow, itemId: null })).toBe(ARTIST)
  })
})
