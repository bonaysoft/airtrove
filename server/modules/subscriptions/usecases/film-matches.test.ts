import type { Env } from '@server/env'
import { UpstreamNotFoundError } from '@server/kernel/errors'
import { type LibraryKind, type MemoryLibraryCatalog, movieKey, PROVIDERS, seriesKey } from '@server/modules/library'
import { createMemoryLibraryCatalog } from '@server/modules/library/testing'
import { createMemoryRequestsRepo } from '@server/modules/requests/testing'
import { memoryMemberState } from '@server/test-support/memory-music'
import { plainlyRequested } from '@server/test-support/requested-items'
import { proSiteSettings } from '@server/test-support/site-settings'
import { parseTmdbMediaKey } from '@shared/media-key'
import type { SubscriptionItemState } from '@shared/types/subscriptions'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ImportedLibraryEntry, ImportListEntry, SubscriptionRecord } from '../ports'
import {
  connectorRecord,
  createMemoryConnectorsRepo,
  createMemorySubscriptionsRepo,
  subscriptionRecord,
} from '../testing'
import type { Deps } from './deps'
import { correctableFilmMatches, correctFilmMatch, FilmMatchForbiddenError } from './film-matches'
import { checkSubscription } from './subscription-check'

vi.mock('@server/modules/requests/usecases/notifications', () => ({
  notifyRequest: vi.fn(async () => {}),
  notifyDownloadCompleted: vi.fn(),
}))

const env = {} as Env
const DAY = 24 * 60 * 60 * 1000
const NOW = Date.parse('2026-12-01T00:00:00.000Z')
const MIDNIGHT = '2026-11-01T00:00:00.000Z'

function plainMediaKinds(): Deps['mediaKinds'] {
  const kinds = plainlyRequested()
  const library: LibraryKind = {
    ...kinds.video.library,
    async itemOf(deps, mediaKey) {
      const title = parseTmdbMediaKey(mediaKey) as { kind: 'movie' | 'tv'; tmdbId: number }
      const key = title.kind === 'movie' ? movieKey(title.tmdbId) : seriesKey(title.tmdbId)
      return (deps.libraryCatalog as MemoryLibraryCatalog).put(key, { title: mediaKey })
    },
  }
  return {
    ...kinds,
    video: { ...kinds.video, library },
    library: kinds.library.map((kind) => (kind.id === 'video' ? library : kind)),
  }
}

function setup(options: { films?: Record<string, { kind: 'movie' | 'tv'; tmdbId: number } | null> } = {}) {
  const catalog = createMemoryLibraryCatalog()
  const memberState = memoryMemberState()
  const subscriptions = createMemorySubscriptionsRepo()
  const connectors = createMemoryConnectorsRepo()
  const requestsRepo = createMemoryRequestsRepo(catalog)
  const films = options.films ?? {}
  const match = vi.fn(async (queries: Array<{ source: string; id: string }>) =>
    queries.map((query) => films[`${query.source}:${query.id}`]),
  )
  const fetch = vi.fn(async () => ({ title: 'Films', entries: [] as ImportListEntry[] }))
  const douban = { value: [] as ImportedLibraryEntry[] }
  const deps = {
    subscriptionsRepo: subscriptions,
    connectorsRepo: connectors,
    requestsRepo,
    libraryCatalog: catalog,
    memberStateRepo: memberState.repo,
    playStateRepo: memberState.playStates,
    membersRepo: { get: async () => ({ role: 'user' }) },
    userSettings: {
      get: async () => ({ autoApprove: true, weeklyQuotas: { movie: null, tv: null, music: null, book: null } }),
    },
    siteSettings: proSiteSettings(),
    filmIds: { match },
    importListFetcher: { fetch },
    libraryImporters: { douban: { fetchEntries: async () => douban.value } },
    mediaKinds: plainMediaKinds(),
  } as unknown as Deps
  const subscribe = (
    input: Partial<SubscriptionRecord> & Pick<SubscriptionRecord, 'userId' | 'source' | 'sourceKey'>,
  ) => {
    const created = subscriptionRecord({
      id: `${input.source}-${subscriptions.rows.length + 1}`,
      createdAt: NOW,
      ...input,
    })
    subscriptions.rows.push(created)
    return created
  }
  const doubanAccount = (userId: string, action: SubscriptionRecord['action'] = 'mark') => {
    const connector = connectorRecord({ userId, kind: 'douban', externalAccountId: `douban-${userId}` })
    connectors.rows.set(connector.id, connector)
    return subscribe({ userId, source: 'account', sourceKey: 'douban', connectorId: connector.id, action })
  }
  const handle = async (
    subscription: SubscriptionRecord,
    itemId: string,
    state: SubscriptionItemState,
    firstSeenAt = NOW,
  ) => {
    await subscriptions.recordItems(subscription.id, [{ itemId, state }], firstSeenAt)
  }
  return { deps, catalog, memberState, subscriptions, match, fetch, douban, subscribe, doubanAccount, handle }
}

const wish = (sourceId: string, markedAt: string | null = MIDNIGHT): ImportedLibraryEntry => ({
  sourceId,
  status: 'wish',
  title: sourceId,
  aliases: [],
  year: null,
  markedAt,
})

beforeEach(() => vi.clearAllMocks())
afterEach(() => vi.restoreAllMocks())

describe('correcting a film match', () => {
  it('takes the mark back when none of the titles fits and skips the entry on later syncs [spec: imports/correct-match-none]', async () => {
    const f = setup()
    const oldItem = await f.catalog.put(movieKey(9501), { title: 'Wrong' })
    await f.catalog.addExternalIds(oldItem, [{ provider: PROVIDERS.doubanFilm, externalId: '9401' }])
    const account = f.doubanAccount('member-1')
    await f.handle(account, oldItem, 'seen')
    f.memberState.mark('member-1', oldItem, { favoritedAt: Date.parse(MIDNIGHT) })
    f.douban.value = [wish('9401')]

    await expect(
      correctFilmMatch(
        f.deps,
        { userId: 'member-1', isAdmin: false },
        { source: 'douban', sourceId: '9401' },
        null,
        NOW,
      ),
    ).resolves.toEqual({ source: 'douban', sourceId: '9401', mediaKey: null })
    expect(f.memberState.marks.get('member-1')?.get(oldItem)?.favoritedAt).toBeNull()
    await expect(f.deps.subscriptionsRepo.handledItems([oldItem])).resolves.toEqual([])

    f.match.mockClear()
    await expect(checkSubscription(f.deps, env, account, NOW + DAY)).resolves.toMatchObject({
      unmatched: 1,
      saved: 0,
      watched: 0,
    })
    expect(f.match).not.toHaveBeenCalled()
    expect(f.memberState.marks.get('member-1')?.get(oldItem)?.favoritedAt ?? null).toBeNull()

    await expect(
      correctFilmMatch(
        f.deps,
        { userId: 'member-1', isAdmin: false },
        { source: 'douban', sourceId: '9401' },
        'tmdb:movie:9501',
        NOW + 2 * DAY,
      ),
    ).resolves.toEqual({ source: 'douban', sourceId: '9401', mediaKey: 'tmdb:movie:9501' })
  })

  it('reaches every member who imported the entry and leaves their own marks alone [spec: imports/correct-match-members]', async () => {
    const f = setup()
    const oldItem = await f.catalog.put(movieKey(9501), { title: 'Wrong' })
    await f.catalog.addExternalIds(oldItem, [{ provider: PROVIDERS.doubanFilm, externalId: '9401' }])
    const first = f.doubanAccount('member-1')
    const second = f.doubanAccount('member-2')
    const alreadyRight = f.doubanAccount('member-3')
    const watched = f.doubanAccount('member-4')
    const requested = f.doubanAccount('member-5')
    await f.handle(first, oldItem, 'seen')
    await f.handle(second, oldItem, 'seen')
    await f.handle(alreadyRight, oldItem, 'seen')
    await f.handle(watched, oldItem, 'watched')
    await f.handle(requested, oldItem, 'requested')
    f.memberState.mark('member-1', oldItem, { favoritedAt: Date.parse(MIDNIGHT) })
    f.memberState.mark('member-2', oldItem, { favoritedAt: Date.parse('2026-11-20T13:14:15.000Z') })
    const rightBefore = await f.catalog.put(movieKey(9502), { title: 'Right' })
    f.memberState.mark('member-3', rightBefore, { favoritedAt: Date.parse('2026-10-01T12:00:00.000Z') })
    f.memberState.mark('member-4', oldItem, { playedAt: Date.parse(MIDNIGHT) })
    await f.deps.requestsRepo.create({
      id: 'request-1',
      requestedByUserId: 'member-5',
      itemId: oldItem,
      createdAt: NOW,
      status: 'approved',
      subscriptionId: requested.id,
    } as never)

    await correctFilmMatch(
      f.deps,
      { userId: 'member-1', isAdmin: false },
      { source: 'douban', sourceId: '9401' },
      'tmdb:movie:9502',
      NOW,
    )
    const rightItem = (await f.catalog.find(movieKey(9502))) as string
    expect(rightItem).toBe(rightBefore)
    expect(f.memberState.marks.get('member-1')?.get(oldItem)?.favoritedAt).toBeNull()
    expect(f.memberState.marks.get('member-1')?.get(rightItem)?.favoritedAt).toBe(Date.parse(MIDNIGHT))
    expect(f.memberState.marks.get('member-2')?.get(oldItem)?.favoritedAt).toBe(Date.parse('2026-11-20T13:14:15.000Z'))
    expect(f.memberState.marks.get('member-2')?.get(rightItem)?.favoritedAt).toBe(NOW)
    expect(f.memberState.marks.get('member-3')?.get(rightItem)?.favoritedAt).toBe(
      Date.parse('2026-10-01T12:00:00.000Z'),
    )
    expect(f.memberState.marks.get('member-3')?.get(oldItem)?.favoritedAt ?? null).toBeNull()
    expect(f.memberState.marks.get('member-4')?.get(oldItem)?.playedAt).toBeNull()
    expect(f.memberState.marks.get('member-4')?.get(rightItem)?.playedAt).toBe(Date.parse(MIDNIGHT))
    expect(f.memberState.marks.get('member-5')?.get(rightItem)?.favoritedAt).toBe(NOW)
    expect((await f.deps.subscriptionsRepo.items(requested.id)).get(rightItem)?.state).toBe('waiting')
    expect((await f.deps.subscriptionsRepo.items(first.id)).get(rightItem)?.state).toBe('seen')
    expect(await f.deps.requestsRepo.get('request-1')).toMatchObject({ id: 'request-1', itemId: oldItem })
  })

  it('keeps the wrong title when another subscription of the same member also brought it', async () => {
    const f = setup()
    const oldItem = await f.catalog.put(movieKey(9501), { title: 'Wrong' })
    await f.catalog.addExternalIds(oldItem, [{ provider: PROVIDERS.doubanFilm, externalId: '9401' }])
    const account = f.doubanAccount('member-1')
    const list = f.subscribe({
      userId: 'member-1',
      source: 'list',
      sourceKey: 'letterboxd:someone/list',
      action: 'mark',
    })
    await f.handle(account, oldItem, 'seen')
    await f.handle(list, oldItem, 'seen')
    f.memberState.mark('member-1', oldItem, { favoritedAt: Date.parse(MIDNIGHT) })

    await correctFilmMatch(
      f.deps,
      { userId: 'member-1', isAdmin: false },
      { source: 'douban', sourceId: '9401' },
      'tmdb:movie:9502',
      NOW,
    )
    const rightItem = (await f.catalog.find(movieKey(9502))) as string
    expect(f.memberState.marks.get('member-1')?.get(oldItem)?.favoritedAt).toBe(Date.parse(MIDNIGHT))
    expect(f.memberState.marks.get('member-1')?.get(rightItem)?.favoritedAt).toBe(Date.parse(MIDNIGHT))
    expect((await f.deps.subscriptionsRepo.items(account.id)).get(oldItem)).toBeUndefined()
    expect((await f.deps.subscriptionsRepo.items(account.id)).get(rightItem)?.state).toBe('seen')
    expect((await f.deps.subscriptionsRepo.items(list.id)).get(oldItem)?.state).toBe('seen')
  })

  it('moves a series to the right title at once, and the next sync brings the old one back with the other subject’s date', async () => {
    const f = setup()
    const oldItem = await f.catalog.put(seriesKey(100), { title: 'Wrong series' })
    await f.catalog.addExternalIds(oldItem, [
      { provider: PROVIDERS.doubanFilm, externalId: '1' },
      { provider: PROVIDERS.doubanFilm, externalId: '2' },
    ])
    const account = f.doubanAccount('member-1')
    await f.handle(account, oldItem, 'seen')
    f.memberState.mark('member-1', oldItem, { favoritedAt: Date.parse(MIDNIGHT) })
    f.douban.value = [wish('1'), wish('2', '2026-11-02T00:00:00.000Z')]

    await correctFilmMatch(
      f.deps,
      { userId: 'member-1', isAdmin: false },
      { source: 'douban', sourceId: '1' },
      'tmdb:tv:200',
      NOW,
    )
    const rightItem = (await f.catalog.find(seriesKey(200))) as string
    expect(f.memberState.marks.get('member-1')?.get(oldItem)?.favoritedAt).toBeNull()
    expect(f.memberState.marks.get('member-1')?.get(rightItem)?.favoritedAt).toBe(Date.parse(MIDNIGHT))
    expect((await f.deps.subscriptionsRepo.items(account.id)).get(oldItem)).toBeUndefined()
    expect((await f.deps.subscriptionsRepo.items(account.id)).get(rightItem)?.state).toBe('seen')

    f.match.mockClear()
    await expect(checkSubscription(f.deps, env, account, NOW + DAY)).resolves.toMatchObject({
      added: 1,
      saved: 1,
      unmatched: 0,
    })
    expect(f.match).not.toHaveBeenCalled()
    expect(f.memberState.marks.get('member-1')?.get(oldItem)?.favoritedAt).toBe(Date.parse('2026-11-02T00:00:00.000Z'))
    expect(f.memberState.marks.get('member-1')?.get(rightItem)?.favoritedAt).toBe(Date.parse(MIDNIGHT))
    expect((await f.deps.subscriptionsRepo.items(account.id)).get(oldItem)?.state).toBe('seen')
    expect((await f.deps.subscriptionsRepo.items(account.id)).get(rightItem)?.state).toBe('seen')
  })

  it('wins over a remembered external id in a sync for Douban and for Letterboxd', async () => {
    const f = setup()
    const wrong = await f.catalog.put(movieKey(9501), { title: 'Wrong' })
    await f.catalog.addExternalIds(wrong, [{ provider: PROVIDERS.doubanFilm, externalId: '9401' }])
    await f.deps.subscriptionsRepo.saveFilmMatchCorrection(
      { source: 'douban', sourceId: '9401', mediaKey: 'tmdb:movie:9502', correctedBy: 'admin' },
      NOW,
    )
    f.douban.value = [wish('9401')]
    const account = f.doubanAccount('member-1')
    await checkSubscription(f.deps, env, account, NOW)
    expect(f.match).not.toHaveBeenCalled()
    expect([...(await f.deps.subscriptionsRepo.items(account.id)).keys()]).toEqual([
      await f.catalog.find(movieKey(9502)),
    ])

    const letterboxdWrong = await f.catalog.put(movieKey(603), { title: 'Wrong' })
    await f.catalog.addExternalIds(letterboxdWrong, [{ provider: PROVIDERS.letterboxdFilm, externalId: 'harakiri' }])
    await f.deps.subscriptionsRepo.saveFilmMatchCorrection(
      { source: 'letterboxd', sourceId: 'harakiri', mediaKey: 'tmdb:movie:9502', correctedBy: 'admin' },
      NOW,
    )
    f.fetch.mockResolvedValue({ title: 'Films', entries: [{ type: 'letterboxd', slug: 'harakiri' }] })
    const list = f.subscribe({
      userId: 'member-1',
      source: 'list',
      sourceKey: 'letterboxd:someone/list',
      action: 'mark',
    })
    await checkSubscription(f.deps, env, list, NOW)
    expect(f.match).not.toHaveBeenCalled()
    expect([...(await f.deps.subscriptionsRepo.items(list.id)).keys()]).toEqual([await f.catalog.find(movieKey(9502))])
  })

  it('turns a title TMDB no longer has into unmatched, saving the other entries, and lets another error fail the sync [spec: imports/title-gone]', async () => {
    const f = setup({
      films: { 'douban:1': { kind: 'movie', tmdbId: 404404 }, 'douban:2': { kind: 'movie', tmdbId: 12 } },
    })
    const itemOf = f.deps.mediaKinds.video.library.itemOf.bind(f.deps.mediaKinds.video.library)
    f.deps.mediaKinds.video.library.itemOf = async (deps, mediaKey, options) => {
      if (mediaKey === 'tmdb:movie:404404') throw new UpstreamNotFoundError('TMDB request failed: 404')
      if (mediaKey === 'tmdb:movie:404405') throw new Error('TMDB is down')
      return itemOf(deps, mediaKey, options)
    }
    f.douban.value = [wish('1'), wish('2')]
    const account = f.doubanAccount('member-1')
    await expect(checkSubscription(f.deps, env, account, NOW)).resolves.toMatchObject({
      saved: 1,
      unmatched: 1,
    })
    const savedItem = (await f.catalog.find(movieKey(12))) as string
    expect((await f.deps.subscriptionsRepo.items(account.id)).get(savedItem)?.state).toBe('seen')
    expect((await f.catalog.itemsByExternalIds(PROVIDERS.doubanFilm, ['1'])).size).toBe(0)
    expect((await f.catalog.itemsByExternalIds(PROVIDERS.doubanFilm, ['2'])).get('2')).toBe(savedItem)

    f.douban.value = [wish('3')]
    f.deps.filmIds = { match: vi.fn(async () => [{ kind: 'movie' as const, tmdbId: 404405 }]) }
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    await expect(checkSubscription(f.deps, env, account, NOW + DAY)).rejects.toThrow('TMDB is down')
  })
  it('does not let another member’s entry on the old title keep the wrong title on the corrector’s list', async () => {
    const f = setup()
    const oldItem = await f.catalog.put(movieKey(9501), { title: 'Wrong' })
    await f.catalog.addExternalIds(oldItem, [
      { provider: PROVIDERS.doubanFilm, externalId: '9401' },
      { provider: PROVIDERS.doubanFilm, externalId: '9999' },
    ])
    const mine = f.doubanAccount('member-1')
    const theirs = f.doubanAccount('member-2')
    await f.handle(mine, oldItem, 'seen')
    await f.handle(theirs, oldItem, 'seen')
    f.memberState.mark('member-1', oldItem, { favoritedAt: Date.parse(MIDNIGHT) })
    f.memberState.mark('member-2', oldItem, { favoritedAt: Date.parse(MIDNIGHT) })

    await correctFilmMatch(
      f.deps,
      { userId: 'member-1', isAdmin: false },
      { source: 'douban', sourceId: '9401' },
      'tmdb:movie:9502',
      NOW,
    )
    const rightItem = (await f.catalog.find(movieKey(9502))) as string
    expect(f.memberState.marks.get('member-1')?.get(oldItem)?.favoritedAt).toBeNull()
    expect(f.memberState.marks.get('member-1')?.get(rightItem)?.favoritedAt).toBe(Date.parse(MIDNIGHT))
    expect((await f.deps.subscriptionsRepo.items(mine.id)).get(oldItem)).toBeUndefined()
    expect((await f.deps.subscriptionsRepo.items(mine.id)).get(rightItem)?.state).toBe('seen')
    expect((await f.catalog.itemsByExternalIds(PROVIDERS.doubanFilm, ['9999'])).get('9999')).toBe(oldItem)
  })

  it('takes the mark back when two Letterboxd lists of the same member hold the entry and it is cleared', async () => {
    const f = setup()
    const oldItem = await f.catalog.put(movieKey(9501), { title: 'Wrong' })
    await f.catalog.addExternalIds(oldItem, [{ provider: PROVIDERS.letterboxdFilm, externalId: 'harakiri' }])
    const first = f.subscribe({
      userId: 'member-1',
      source: 'list',
      sourceKey: 'letterboxd:someone/list-one',
      action: 'mark',
    })
    const second = f.subscribe({
      userId: 'member-1',
      source: 'list',
      sourceKey: 'letterboxd:someone/list-two',
      action: 'mark',
    })
    await f.handle(first, oldItem, 'seen')
    await f.handle(second, oldItem, 'seen')
    f.memberState.mark('member-1', oldItem, { favoritedAt: Date.parse(MIDNIGHT) })

    await correctFilmMatch(
      f.deps,
      { userId: 'member-1', isAdmin: false },
      { source: 'letterboxd', sourceId: 'harakiri' },
      null,
      NOW,
    )
    expect(f.memberState.marks.get('member-1')?.get(oldItem)?.favoritedAt).toBeNull()
    await expect(f.deps.subscriptionsRepo.handledItems([oldItem])).resolves.toEqual([])
  })

  it('lets the same non-admin member retry a correction after saving the correction failed, for a new title', async () => {
    const f = setup()
    const oldItem = await f.catalog.put(movieKey(9501), { title: 'Wrong' })
    await f.catalog.addExternalIds(oldItem, [{ provider: PROVIDERS.doubanFilm, externalId: '9401' }])
    const account = f.doubanAccount('member-1')
    await f.handle(account, oldItem, 'seen')
    f.memberState.mark('member-1', oldItem, { favoritedAt: Date.parse(MIDNIGHT) })
    const save = f.deps.subscriptionsRepo.saveFilmMatchCorrection.bind(f.deps.subscriptionsRepo)
    let attempts = 0
    f.deps.subscriptionsRepo.saveFilmMatchCorrection = async (input, at) => {
      attempts += 1
      if (attempts === 1) throw new Error('write failed')
      return save(input, at)
    }

    await expect(
      correctFilmMatch(
        f.deps,
        { userId: 'member-1', isAdmin: false },
        { source: 'douban', sourceId: '9401' },
        'tmdb:movie:9502',
        NOW,
      ),
    ).rejects.toThrow('write failed')
    const rightItem = (await f.catalog.find(movieKey(9502))) as string
    expect(f.memberState.marks.get('member-1')?.get(oldItem)?.favoritedAt).toBeNull()
    expect(f.memberState.marks.get('member-1')?.get(rightItem)?.favoritedAt).toBe(Date.parse(MIDNIGHT))
    expect((await f.deps.subscriptionsRepo.items(account.id)).get(oldItem)?.state).toBe('seen')
    await expect(f.deps.subscriptionsRepo.filmMatchCorrections('douban')).resolves.toEqual([])

    await expect(
      correctFilmMatch(
        f.deps,
        { userId: 'member-1', isAdmin: false },
        { source: 'douban', sourceId: '9401' },
        'tmdb:movie:9502',
        NOW + 1,
      ),
    ).resolves.toEqual({ source: 'douban', sourceId: '9401', mediaKey: 'tmdb:movie:9502' })
    expect(f.memberState.marks.get('member-1')?.get(oldItem)?.favoritedAt).toBeNull()
    expect(f.memberState.marks.get('member-1')?.get(rightItem)?.favoritedAt).toBe(Date.parse(MIDNIGHT))
    expect((await f.deps.subscriptionsRepo.items(account.id)).get(oldItem)).toBeUndefined()
    expect((await f.deps.subscriptionsRepo.items(account.id)).get(rightItem)?.state).toBe('seen')
  })

  it('lets the same non-admin member retry a cleared entry after saving the correction failed', async () => {
    const f = setup()
    const oldItem = await f.catalog.put(movieKey(9501), { title: 'Wrong' })
    await f.catalog.addExternalIds(oldItem, [{ provider: PROVIDERS.doubanFilm, externalId: '9401' }])
    const account = f.doubanAccount('member-1')
    await f.handle(account, oldItem, 'seen')
    f.memberState.mark('member-1', oldItem, { favoritedAt: Date.parse(MIDNIGHT) })
    const save = f.deps.subscriptionsRepo.saveFilmMatchCorrection.bind(f.deps.subscriptionsRepo)
    let attempts = 0
    f.deps.subscriptionsRepo.saveFilmMatchCorrection = async (input, at) => {
      attempts += 1
      if (attempts === 1) throw new Error('write failed')
      return save(input, at)
    }

    await expect(
      correctFilmMatch(
        f.deps,
        { userId: 'member-1', isAdmin: false },
        { source: 'douban', sourceId: '9401' },
        null,
        NOW,
      ),
    ).rejects.toThrow('write failed')
    expect(f.memberState.marks.get('member-1')?.get(oldItem)?.favoritedAt).toBeNull()
    expect((await f.deps.subscriptionsRepo.items(account.id)).get(oldItem)?.state).toBe('seen')
    await expect(f.deps.subscriptionsRepo.filmMatchCorrections('douban')).resolves.toEqual([])

    await expect(
      correctFilmMatch(
        f.deps,
        { userId: 'member-1', isAdmin: false },
        { source: 'douban', sourceId: '9401' },
        null,
        NOW + 1,
      ),
    ).resolves.toEqual({ source: 'douban', sourceId: '9401', mediaKey: null })
    expect(f.memberState.marks.get('member-1')?.get(oldItem)?.favoritedAt).toBeNull()
    expect((await f.deps.subscriptionsRepo.items(account.id)).size).toBe(0)
  })

  it('recognises the mark the first correction made when the member corrects the right title again', async () => {
    const f = setup()
    const firstItem = await f.catalog.put(movieKey(9501), { title: 'First' })
    await f.catalog.addExternalIds(firstItem, [{ provider: PROVIDERS.doubanFilm, externalId: '9401' }])
    const account = f.doubanAccount('member-1')
    const initialSeen = Date.parse('2026-11-15T00:00:00.000Z')
    await f.handle(account, firstItem, 'seen', initialSeen)
    const ownTime = Date.parse('2026-10-01T12:00:00.000Z')
    f.memberState.mark('member-1', firstItem, { favoritedAt: ownTime })

    await correctFilmMatch(
      f.deps,
      { userId: 'member-1', isAdmin: false },
      { source: 'douban', sourceId: '9401' },
      'tmdb:movie:9502',
      NOW,
    )
    const secondItem = (await f.catalog.find(movieKey(9502))) as string
    expect(f.memberState.marks.get('member-1')?.get(firstItem)?.favoritedAt).toBe(ownTime)
    expect(f.memberState.marks.get('member-1')?.get(secondItem)?.favoritedAt).toBe(NOW)
    expect((await f.deps.subscriptionsRepo.items(account.id)).get(secondItem)?.firstSeenAt).toBe(NOW)

    await correctFilmMatch(
      f.deps,
      { userId: 'member-1', isAdmin: false },
      { source: 'douban', sourceId: '9401' },
      'tmdb:movie:9503',
      NOW + 1000,
    )
    const thirdItem = (await f.catalog.find(movieKey(9503))) as string
    expect(f.memberState.marks.get('member-1')?.get(firstItem)?.favoritedAt).toBe(ownTime)
    expect(f.memberState.marks.get('member-1')?.get(secondItem)?.favoritedAt).toBeNull()
    expect(f.memberState.marks.get('member-1')?.get(thirdItem)?.favoritedAt).toBe(NOW)
    expect((await f.deps.subscriptionsRepo.items(account.id)).get(thirdItem)?.firstSeenAt).toBe(NOW)
  })

  it('does not overwrite a member’s own watched time on the right title when a watched entry moves', async () => {
    const f = setup()
    const oldItem = await f.catalog.put(movieKey(9501), { title: 'Wrong' })
    await f.catalog.addExternalIds(oldItem, [{ provider: PROVIDERS.doubanFilm, externalId: '9401' }])
    const rightItem = await f.catalog.put(movieKey(9502), { title: 'Right' })
    const account = f.doubanAccount('member-1')
    await f.handle(account, oldItem, 'watched')
    f.memberState.mark('member-1', oldItem, { playedAt: Date.parse(MIDNIGHT) })
    const ownWatched = Date.parse('2026-12-05T18:00:00.000Z')
    f.memberState.mark('member-1', rightItem, { playedAt: ownWatched })

    await correctFilmMatch(
      f.deps,
      { userId: 'member-1', isAdmin: false },
      { source: 'douban', sourceId: '9401' },
      'tmdb:movie:9502',
      NOW,
    )
    expect(f.memberState.marks.get('member-1')?.get(oldItem)?.playedAt).toBeNull()
    expect(f.memberState.marks.get('member-1')?.get(rightItem)?.playedAt).toBe(ownWatched)
    expect((await f.deps.subscriptionsRepo.items(account.id)).get(rightItem)?.state).toBe('watched')
  })

  it('refuses a member whose only handled subscription is of another source', async () => {
    const f = setup()
    const oldItem = await f.catalog.put(movieKey(9501), { title: 'Wrong' })
    await f.catalog.addExternalIds(oldItem, [{ provider: PROVIDERS.doubanFilm, externalId: '9401' }])
    const list = f.subscribe({
      userId: 'member-1',
      source: 'list',
      sourceKey: 'letterboxd:someone/list',
      action: 'mark',
    })
    await f.handle(list, oldItem, 'seen')

    await expect(
      correctFilmMatch(
        f.deps,
        { userId: 'member-1', isAdmin: false },
        { source: 'douban', sourceId: '9401' },
        'tmdb:movie:9502',
        NOW,
      ),
    ).rejects.toBeInstanceOf(FilmMatchForbiddenError)
    await expect(f.deps.subscriptionsRepo.filmMatchCorrections('douban')).resolves.toEqual([])
  })
  describe('who is offered a correction', () => {
    it('offers a handled film to the member who imported it and to an administrator, but not to another member [spec: imports/correct-match-who]', async () => {
      const f = setup()
      const item = await f.catalog.put(movieKey(9501), { title: 'Film' })
      await f.catalog.addExternalIds(item, [{ provider: PROVIDERS.doubanFilm, externalId: '9401' }])
      const account = f.doubanAccount('member-1')
      await f.handle(account, item, 'seen')
      const key = 'tmdb:movie:9501'

      await expect(correctableFilmMatches(f.deps, { userId: 'member-1', isAdmin: false }, [key])).resolves.toEqual(
        new Map([[key, [{ source: 'douban', sourceId: '9401' }]]]),
      )
      await expect(correctableFilmMatches(f.deps, { userId: 'member-2', isAdmin: false }, [key])).resolves.toEqual(
        new Map(),
      )
      await expect(correctableFilmMatches(f.deps, { userId: 'admin', isAdmin: true }, [key])).resolves.toEqual(
        new Map([[key, [{ source: 'douban', sourceId: '9401' }]]]),
      )
    })

    it('offers a member only the refs of the source their subscription handled', async () => {
      const f = setup()
      const item = await f.catalog.put(movieKey(9501), { title: 'Film' })
      await f.catalog.addExternalIds(item, [
        { provider: PROVIDERS.doubanFilm, externalId: '9401' },
        { provider: PROVIDERS.letterboxdFilm, externalId: 'harakiri' },
      ])
      const list = f.subscribe({
        userId: 'member-1',
        source: 'list',
        sourceKey: 'letterboxd:someone/list',
        action: 'mark',
      })
      await f.handle(list, item, 'seen')

      await expect(
        correctableFilmMatches(f.deps, { userId: 'member-1', isAdmin: false }, ['tmdb:movie:9501']),
      ).resolves.toEqual(new Map([['tmdb:movie:9501', [{ source: 'letterboxd', sourceId: 'harakiri' }]]]))
    })

    it('offers a corrected entry on the new title only, including to the member who corrected it', async () => {
      const f = setup()
      const wrong = await f.catalog.put(movieKey(9501), { title: 'Wrong' })
      await f.catalog.addExternalIds(wrong, [{ provider: PROVIDERS.doubanFilm, externalId: '9401' }])
      await f.catalog.put(movieKey(9502), { title: 'Right' })
      const account = f.doubanAccount('member-1')
      await f.handle(account, wrong, 'seen')
      await f.deps.subscriptionsRepo.saveFilmMatchCorrection(
        { source: 'douban', sourceId: '9401', mediaKey: 'tmdb:movie:9502', correctedBy: 'member-1' },
        NOW,
      )

      const mine = await correctableFilmMatches(f.deps, { userId: 'member-1', isAdmin: false }, [
        'tmdb:movie:9501',
        'tmdb:movie:9502',
      ])
      expect(mine.has('tmdb:movie:9501')).toBe(false)
      expect(mine.get('tmdb:movie:9502')).toEqual([{ source: 'douban', sourceId: '9401' }])
      await expect(
        correctableFilmMatches(f.deps, { userId: 'member-2', isAdmin: false }, ['tmdb:movie:9502']),
      ).resolves.toEqual(new Map())
    })

    it('offers an entry corrected to null nowhere', async () => {
      const f = setup()
      const wrong = await f.catalog.put(movieKey(9501), { title: 'Wrong' })
      await f.catalog.addExternalIds(wrong, [{ provider: PROVIDERS.doubanFilm, externalId: '9401' }])
      await f.deps.subscriptionsRepo.saveFilmMatchCorrection(
        { source: 'douban', sourceId: '9401', mediaKey: null, correctedBy: 'member-1' },
        NOW,
      )

      await expect(
        correctableFilmMatches(f.deps, { userId: 'member-1', isAdmin: false }, ['tmdb:movie:9501']),
      ).resolves.toEqual(new Map())
      await expect(
        correctableFilmMatches(f.deps, { userId: 'admin', isAdmin: true }, ['tmdb:movie:9501']),
      ).resolves.toEqual(new Map())
    })

    it('offers refs for films and series asked together and ignores non-TMDB or unknown keys', async () => {
      const f = setup()
      const film = await f.catalog.put(movieKey(9501), { title: 'Film' })
      await f.catalog.addExternalIds(film, [{ provider: PROVIDERS.doubanFilm, externalId: '9401' }])
      const series = await f.catalog.put(seriesKey(200), { title: 'Series' })
      await f.catalog.addExternalIds(series, [{ provider: PROVIDERS.letterboxdFilm, externalId: 'show' }])

      const result = await correctableFilmMatches(f.deps, { userId: 'admin', isAdmin: true }, [
        'tmdb:movie:9501',
        'tmdb:tv:200',
        'airmeta:book:x',
        'tmdb:movie:999999',
      ])
      expect([...result.keys()].sort()).toEqual(['tmdb:movie:9501', 'tmdb:tv:200'])
      expect(result.get('tmdb:movie:9501')).toEqual([{ source: 'douban', sourceId: '9401' }])
      expect(result.get('tmdb:tv:200')).toEqual([{ source: 'letterboxd', sourceId: 'show' }])
    })

    it('reads the same number of repository rows for one key and for twenty', async () => {
      const f = setup()
      const keys = Array.from({ length: 20 }, (_, index) => `tmdb:movie:${1000 + index}`)
      for (const [index, key] of keys.entries()) {
        const item = await f.catalog.put(movieKey(1000 + index), { title: key })
        await f.catalog.addExternalIds(item, [{ provider: PROVIDERS.doubanFilm, externalId: `d${index}` }])
      }
      const spies = [
        vi.spyOn(f.catalog, 'itemsByExternalIds'),
        vi.spyOn(f.catalog, 'externalIdsOf'),
        vi.spyOn(f.subscriptions, 'filmMatchCorrections'),
        vi.spyOn(f.subscriptions, 'handledItems'),
      ]
      const total = () => spies.reduce((sum, spy) => sum + spy.mock.calls.length, 0)

      const one = await correctableFilmMatches(f.deps, { userId: 'admin', isAdmin: true }, [keys[0] as string])
      const oneReads = total()
      for (const spy of spies) spy.mockClear()
      const twenty = await correctableFilmMatches(f.deps, { userId: 'admin', isAdmin: true }, keys)
      const twentyReads = total()
      expect(one.size).toBe(1)
      expect(twenty.size).toBe(20)
      expect(twentyReads).toBe(oneReads)
    })
  })
})
