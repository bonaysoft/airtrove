import type { Env } from '@server/env'
import {
  MetadataBusyError,
  ResourceConflictError,
  ResourceNotFoundError,
  ResourceUpstreamError,
  UpstreamNotFoundError,
} from '@server/kernel/errors'
import { type LibraryKind, type MemoryLibraryCatalog, movieKey, seriesKey } from '@server/modules/library'
import { createMemoryLibraryCatalog } from '@server/modules/library/testing'
import type { TmdbTitleRef } from '@server/modules/metadata'
import { createAirMetaFilmIds } from '@server/modules/metadata/gateways/airmeta-film-ids'
import { memoryInbox } from '@server/modules/notifications/testing'
import type { Job } from '@server/modules/platform'
import { encryptConnectorPayload } from '@server/modules/platform/domain/connector-credentials'
import { createMemoryJobsRepo } from '@server/modules/platform/testing'
import type { MediaKinds } from '@server/modules/requests'
import { createMemoryRequestsRepo } from '@server/modules/requests/testing'
import { saveLibraryState, setWatchedState } from '@server/modules/shelf'
import { plainlyRequested } from '@server/test-support/requested-items'
import { proSiteSettings } from '@server/test-support/site-settings'
import { parseTmdbMediaKey } from '@shared/media-key'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ImportedLibraryEntry, ImportListEntry, SubscriptionRecord, TraktLibrary } from '../ports'
import {
  connectorRecord,
  createMemoryConnectorsRepo,
  createMemorySubscriptionsRepo,
  subscriptionRecord,
} from '../testing'
import type { Deps } from './deps'
import {
  addImportList,
  deleteImportList,
  ImportListUrlError,
  listImportLists,
  requestImportListSync,
  runImportListSyncJob,
  syncDueImportLists,
  syncImportList,
  updateImportList,
} from './import-lists'
import { checkSubscription } from './subscription-check'
import { listKey, NEW_TITLES_PER_READ, parseListKey, SUBSCRIPTION_SOURCE_READERS } from './subscription-sources'

vi.mock('@server/modules/requests/usecases/notifications', () => ({
  notifyRequest: vi.fn(async () => {}),
  notifyDownloadCompleted: vi.fn(),
}))
vi.mock('@server/modules/metadata', async (original) => ({
  ...(await original<typeof import('@server/modules/metadata')>()),
  resolveSourceTarget: vi.fn(async () => ({ provider: 'tmdb' })),
  resolveMusicTargets: vi.fn(async () => ({})),
}))
vi.mock('@server/modules/shelf', async (original) => ({
  ...(await original<typeof import('@server/modules/shelf')>()),
  saveLibraryState: vi.fn(async () => null),
  setWatchedState: vi.fn(async () => null),
}))
function plainMediaKinds(): MediaKinds {
  const kinds = plainlyRequested()
  const library: LibraryKind = {
    ...kinds.video.library,
    async itemOf(deps, mediaKey) {
      const title = parseTmdbMediaKey(mediaKey) as { kind: 'movie' | 'tv'; tmdbId: number }
      const key = title.kind === 'movie' ? movieKey(title.tmdbId) : seriesKey(title.tmdbId)
      return (deps.libraryCatalog as MemoryLibraryCatalog).put(key, { title: mediaKey })
    },
  }
  return { ...kinds, video: { ...kinds.video, library } }
}

const SECRET = 'connector-secret-0123456789abcdef0123456789'
const env = { connectorCredentialsSecret: SECRET } as Env
const HOUR = 60 * 60 * 1000
const DAY = 24 * HOUR
const NOW = Date.parse('2026-12-01T00:00:00.000Z')
const RECENT = '2026-11-25T00:00:00.000Z'
const OLD = '2025-01-01T00:00:00.000Z'

const saved = vi.mocked(saveLibraryState)
const watched = vi.mocked(setWatchedState)

function setup(
  options: {
    entries?: ImportListEntry[]
    title?: string
    films?: Record<string, TmdbTitleRef | null>
    tmdbList?: { name: string; items: Array<{ kind: 'movie' | 'tv'; tmdbId: number }> } | null
    douban?: ImportedLibraryEntry[]
    trakt?: TraktLibrary
    quota?: number | null
  } = {},
) {
  const catalog = createMemoryLibraryCatalog()
  const requestsRepo = createMemoryRequestsRepo(catalog)
  const subscriptions = createMemorySubscriptionsRepo()
  const connectors = createMemoryConnectorsRepo()
  const jobsRepo = createMemoryJobsRepo()
  const queued: Array<{ userId: string; subscriptionId: string }> = []
  const films = options.films ?? {}
  const match = vi.fn(async (queries: Array<{ source: string; id: string }>) =>
    queries.map((query) => films[`${query.source}:${query.id}`]),
  )
  const fetch = vi.fn(async () => ({ title: options.title ?? 'Best of the 2020s', entries: options.entries ?? [] }))
  const douban = { value: options.douban ?? [] }
  const quota = options.quota ?? null
  const trakt = {
    library: vi.fn(async () => options.trakt ?? { watchlist: [], watched: [], inProgress: [], lists: [] }),
    refresh: vi.fn(),
  }
  const deps = {
    subscriptionsRepo: subscriptions,
    connectorsRepo: connectors,
    requestsRepo,
    libraryCatalog: catalog,
    membersRepo: { get: async () => ({ role: 'user' }) },
    userSettings: {
      get: async () => ({
        autoApprove: true,
        weeklyQuotas: { movie: quota, tv: quota, music: null, book: null },
      }),
    },
    siteSettings: proSiteSettings(),
    jobsRepo,
    jobQueue: {
      send: async (jobId: string) =>
        void queued.push(jobsRepo.rows.get(jobId)?.payload as { userId: string; subscriptionId: string }),
    },
    filmIds: { match },
    importListFetcher: { fetch },
    mediaProvider: { list: async () => options.tmdbList ?? null },
    libraryImporters: { douban: { fetchEntries: async () => douban.value } },
    trakt,
    mediaKinds: plainMediaKinds(),
  } as unknown as Deps
  const requests = async () =>
    (await Promise.all([...requestsRepo.store.rows.keys()].map((id) => requestsRepo.get(id)))).flatMap((request) =>
      request ? [[request.mediaKey, request.seasonNumber, request.status]] : [],
    )
  const handled = async (id: string) => {
    const items = subscriptions.handled.get(id) ?? new Map()
    const views = await catalog.views([...items.keys()])
    return Object.fromEntries([...items].map(([itemId, item]) => [views.get(itemId)?.mediaKey ?? itemId, item.state]))
  }
  const subscribe = (record: Partial<SubscriptionRecord> & Pick<SubscriptionRecord, 'source' | 'sourceKey'>) => {
    const created = subscriptionRecord({ id: `${record.source}-1`, userId: 'user-1', createdAt: NOW, ...record })
    subscriptions.rows.push(created)
    return created
  }
  const doubanAccount = (action: SubscriptionRecord['action'] = 'request') => {
    const connector = connectorRecord({ userId: 'user-1', kind: 'douban', externalAccountId: 'saltbo' })
    connectors.rows.set(connector.id, connector)
    return subscribe({ source: 'account', sourceKey: 'douban', connectorId: connector.id, action })
  }
  return {
    deps,
    catalog,
    subscriptions,
    connectors,
    queued,
    jobsRepo,
    match,
    fetch,
    douban,
    trakt,
    requests,
    handled,
    subscribe,
    doubanAccount,
  }
}

const film = (tmdbId: number): TmdbTitleRef => ({ kind: 'movie', tmdbId })
const wish = (sourceId: string, markedAt: string | null = RECENT): ImportedLibraryEntry => ({
  sourceId,
  status: 'wish',
  title: sourceId,
  aliases: [],
  year: null,
  markedAt,
})

beforeEach(() => {
  saved.mockClear()
  watched.mockClear()
})
afterEach(() => vi.restoreAllMocks())

describe('a long list', () => {
  it('saves a part of its new titles at a time, saying how many are still to come, and is due again at once [spec: imports/long-list-in-parts]', async () => {
    const ids = Array.from({ length: NEW_TITLES_PER_READ + 5 }, (_, index) => String(1000 + index))
    const f = setup({
      douban: ids.map((id) => wish(id)),
      films: Object.fromEntries(ids.map((id, index) => [`douban:${id}`, film(5000 + index)])),
    })
    const account = f.doubanAccount('mark')

    await expect(checkSubscription(f.deps, env, account, NOW)).resolves.toMatchObject({
      saved: NEW_TITLES_PER_READ,
      remaining: 5,
    })
    const first = await f.deps.subscriptionsRepo.get(account.id)
    expect(first?.lastResult).toMatchObject({ saved: NEW_TITLES_PER_READ, remaining: 5 })
    expect(first?.nextCheckAt).toBe(NOW)

    await expect(checkSubscription(f.deps, env, account, NOW + 1)).resolves.toMatchObject({ saved: 5, remaining: 0 })
    expect(Object.keys(await f.handled(account.id))).toHaveLength(ids.length)
  })

  it('runs its sync job again right away while titles remain, and finishes once every title is in', async () => {
    const ids = Array.from({ length: NEW_TITLES_PER_READ + 1 }, (_, index) => String(1000 + index))
    const f = setup({
      douban: ids.map((id) => wish(id)),
      films: Object.fromEntries(ids.map((id, index) => [`douban:${id}`, film(5000 + index)])),
    })
    const account = f.doubanAccount('mark')
    const job = { id: 'job-1', payload: { userId: 'user-1', subscriptionId: account.id } } as unknown as Job

    await expect(runImportListSyncJob(f.deps, env, job)).resolves.toEqual({ status: 'queued' })
    await expect(runImportListSyncJob(f.deps, env, job)).resolves.toEqual({ status: 'succeeded' })
  })
})

describe('a list subscription', () => {
  it('looks up only the Letterboxd films it has not matched before, and asks again for a miss', async () => {
    const entries: ImportListEntry[] = [
      { type: 'letterboxd', slug: 'harakiri' },
      { type: 'letterboxd', slug: 'the-matrix' },
      { type: 'letterboxd', slug: 'unknown-film' },
    ]
    const f = setup({
      entries,
      films: {
        'letterboxd:harakiri': film(14537),
        'letterboxd:the-matrix': film(603),
        'letterboxd:unknown-film': null,
        'letterboxd:parasite-2019': film(496243),
      },
    })
    const list = f.subscribe({ source: 'list', sourceKey: 'letterboxd:a/films', action: 'mark' })
    await checkSubscription(f.deps, env, list, NOW)
    expect(sentToAirMeta(f.match)).toEqual(['letterboxd:harakiri', 'letterboxd:the-matrix', 'letterboxd:unknown-film'])

    f.match.mockClear()
    await checkSubscription(f.deps, env, list, NOW + DAY)
    expect(sentToAirMeta(f.match)).toEqual(['letterboxd:unknown-film'])

    f.match.mockClear()
    f.fetch.mockResolvedValue({ title: 'Films', entries: [...entries, { type: 'letterboxd', slug: 'parasite-2019' }] })
    await expect(checkSubscription(f.deps, env, list, NOW + 2 * DAY)).resolves.toMatchObject({ added: 1 })
    expect(sentToAirMeta(f.match)).toEqual(['letterboxd:unknown-film', 'letterboxd:parasite-2019'])
  })

  it('counts the films AirMeta is still matching and reads the list again within the hour for them [spec: imports/pending-matches]', async () => {
    const entries: ImportListEntry[] = [
      { type: 'letterboxd', slug: 'harakiri' },
      { type: 'letterboxd', slug: 'the-matrix' },
    ]
    const f = setup({ entries, films: { 'letterboxd:harakiri': film(14537) } })
    const list = f.subscribe({ source: 'list', sourceKey: 'letterboxd:a/films', action: 'mark', frequency: 'weekly' })
    await expect(checkSubscription(f.deps, env, list, NOW)).resolves.toMatchObject({
      scanned: 1,
      saved: 1,
      unmatched: 0,
      pending: 1,
    })
    const checked = await f.deps.subscriptionsRepo.get(list.id)
    expect(checked?.lastResult).toMatchObject({ saved: 1, pending: 1 })
    expect(checked?.nextCheckAt).toBeGreaterThan(NOW)
    expect(checked?.nextCheckAt).toBeLessThanOrEqual(NOW + HOUR)
    await expect(handledKeys(f, list.id)).resolves.toEqual(['tmdb:movie:14537'])

    f.match.mockClear()
    f.match.mockImplementation(async (queries) => queries.map(() => film(603)))
    await expect(checkSubscription(f.deps, env, list, NOW + HOUR)).resolves.toMatchObject({ saved: 1, pending: 0 })
    expect(sentToAirMeta(f.match)).toEqual(['letterboxd:the-matrix'])
    expect((await f.deps.subscriptionsRepo.get(list.id))?.nextCheckAt).toBe(NOW + HOUR + 7 * DAY)
  })

  it('fails a sync that cannot reach AirMeta and keeps the films and count the list had [spec: imports/match-source-away]', async () => {
    const entries: ImportListEntry[] = [
      { type: 'letterboxd', slug: 'harakiri' },
      { type: 'letterboxd', slug: 'the-matrix' },
    ]
    const f = setup({ entries, films: { 'letterboxd:harakiri': film(14537) } })
    const list = f.subscribe({ source: 'list', sourceKey: 'letterboxd:a/films', action: 'mark', frequency: 'weekly' })
    const job = { payload: { userId: 'user-1', subscriptionId: list.id } } as unknown as Job
    await expect(runImportListSyncJob(f.deps, env, job)).resolves.toEqual({ status: 'succeeded' })
    const before = await f.deps.subscriptionsRepo.get(list.id)
    expect(before?.lastResult).toMatchObject({ scanned: 1, pending: 1 })

    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    f.fetch.mockResolvedValue({ title: 'Films', entries: [...entries, { type: 'letterboxd', slug: 'parasite-2019' }] })
    f.match.mockRejectedValue(new ResourceUpstreamError('AirMeta could not be reached to match films (502).'))
    await expect(runImportListSyncJob(f.deps, env, job)).resolves.toEqual({
      status: 'failed',
      error: 'AirMeta could not be reached to match films (502).',
    })
    const after = await f.deps.subscriptionsRepo.get(list.id)
    expect(after?.lastError).toBe('AirMeta could not be reached to match films (502).')
    expect(after?.lastResult).toEqual(before?.lastResult)
    await expect(handledKeys(f, list.id)).resolves.toEqual(['tmdb:movie:14537'])
    expect(after?.nextCheckAt).toBeLessThanOrEqual(Date.now() + HOUR)
  })

  it('reads a connected account again within the hour while AirMeta is still matching its films', async () => {
    const f = setup({ douban: [wish('101'), wish('102')], films: { 'douban:101': film(550) } })
    const account = f.doubanAccount('mark')
    await expect(checkSubscription(f.deps, env, account, NOW)).resolves.toMatchObject({ saved: 1, pending: 1 })
    const due = (await f.deps.subscriptionsRepo.get(account.id))?.nextCheckAt
    expect(due).toBeGreaterThan(NOW)
    expect(due).toBeLessThanOrEqual(NOW + HOUR)
    await expect(syncDueImportLists(f.deps, NOW + HOUR)).resolves.toBe(1)
    expect(f.queued).toEqual([{ userId: 'user-1', subscriptionId: account.id }])
  })

  it('saves the Douban entries AirMeta matched while a film it is still matching stays pending [spec: imports/pending-matches]', async () => {
    const f = setup({ douban: [wish('101'), wish('102')] })
    f.deps.filmIds = createAirMetaFilmIds({
      batch: vi.fn(async () => [
        { status: 200, body: { tmdb: { kind: 'movie', id: 550 } } },
        { status: 202, body: { state: 'pending' }, retryAfterSeconds: 30 },
      ]),
    })
    const account = f.doubanAccount('mark')
    await expect(checkSubscription(f.deps, env, account, NOW)).resolves.toMatchObject({ saved: 1, pending: 1 })
    const checked = await f.deps.subscriptionsRepo.get(account.id)
    expect(checked?.lastResult).toMatchObject({ saved: 1, pending: 1 })
    expect(checked?.nextCheckAt).toBeLessThanOrEqual(NOW + HOUR)
    await expect(handledKeys(f, account.id)).resolves.toEqual(['tmdb:movie:550'])
  })

  it('saves the list, requests new titles under its request policy and skips what is held [spec: imports/list-link-sync]', async () => {
    const f = setup({
      title: 'Letterboxd’s Top 500',
      entries: [
        { type: 'letterboxd', slug: 'harakiri' },
        { type: 'letterboxd', slug: 'unknown-film' },
        { type: 'tmdb', kind: 'movie', tmdbId: 278 },
        { type: 'tmdb', kind: 'tv', tmdbId: 1399 },
      ],
      films: { 'letterboxd:harakiri': film(14537), 'letterboxd:unknown-film': null },
    })
    await f.catalog.hold(movieKey(278))
    const list = f.subscribe({ source: 'list', sourceKey: 'letterboxd:official/top-500', action: 'request' })

    await expect(checkSubscription(f.deps, env, list, NOW)).resolves.toEqual({
      scanned: 3,
      added: 3,
      saved: 3,
      watched: 0,
      requested: 2,
      unmatched: 1,
      pending: 0,
      held: 1,
      remaining: 0,
      more: false,
    })
    expect(f.match).toHaveBeenCalledTimes(1)
    expect(f.match).toHaveBeenCalledWith([
      { source: 'letterboxd', id: 'harakiri' },
      { source: 'letterboxd', id: 'unknown-film' },
    ])
    expect(saved).toHaveBeenCalledTimes(3)
    expect(await f.requests()).toEqual([
      ['tmdb:movie:14537', null, 'approved'],
      ['tmdb:tv:1399', 1, 'approved'],
    ])
    expect(await f.handled(list.id)).toEqual({
      'tmdb:movie:14537': 'requested',
      'tmdb:movie:278': 'skipped',
      'tmdb:tv:1399': 'requested',
    })
    expect(f.subscriptions.rows[0]).toMatchObject({
      title: 'Letterboxd’s Top 500',
      checkedAt: NOW,
      nextCheckAt: NOW + DAY,
      lastError: null,
    })

    f.fetch.mockResolvedValue({
      title: 'Letterboxd’s Top 500',
      entries: [
        { type: 'letterboxd', slug: 'harakiri' },
        { type: 'tmdb', kind: 'movie', tmdbId: 278 },
        { type: 'tmdb', kind: 'tv', tmdbId: 1399 },
        { type: 'tmdb', kind: 'movie', tmdbId: 550 },
      ],
    })
    saved.mockClear()
    await expect(checkSubscription(f.deps, env, list, NOW + DAY)).resolves.toMatchObject({
      added: 1,
      saved: 1,
      requested: 1,
    })
    expect(saved).toHaveBeenCalledTimes(1)
    expect((await f.requests()).map(([mediaKey]) => mediaKey)).toEqual([
      'tmdb:movie:14537',
      'tmdb:tv:1399',
      'tmdb:movie:550',
    ])
  })

  it('does not adopt a member’s own request when a list first syncs, and removing the list leaves it', async () => {
    const f = setup({ entries: [{ type: 'tmdb', kind: 'movie', tmdbId: 9500 }] })
    const item = await f.catalog.put(movieKey(9500), { title: 'Film X' })
    const list = f.subscribe({ source: 'list', sourceKey: 'letterboxd:a/films', action: 'request' })
    await f.deps.requestsRepo.create({
      id: 'mine',
      requestedByUserId: 'user-1',
      itemId: item,
      createdAt: NOW + 1,
      status: 'pending',
      subscriptionId: null,
    })

    await checkSubscription(f.deps, env, list, NOW + 2)
    expect((await f.deps.requestsRepo.get('mine'))?.subscriptionId).toBeNull()
    expect(await f.handled(list.id)).toEqual({ 'tmdb:movie:9500': 'skipped' })

    await deleteImportList(f.deps, 'user-1', list.id)
    expect(await f.deps.requestsRepo.get('mine')).not.toBeNull()
  })

  it('only saves under the save policy, and later requests only titles added after the switch', async () => {
    const f = setup({ entries: [{ type: 'tmdb', kind: 'movie', tmdbId: 1 }] })
    const list = f.subscribe({ source: 'list', sourceKey: 'mdblist:a/b', action: 'mark', frequency: 'weekly' })
    await checkSubscription(f.deps, env, list, NOW)
    expect(await f.requests()).toEqual([])
    expect(f.subscriptions.rows[0]?.nextCheckAt).toBe(NOW + 7 * DAY)

    f.fetch.mockResolvedValue({
      title: 'x',
      entries: [
        { type: 'tmdb', kind: 'movie', tmdbId: 1 },
        { type: 'tmdb', kind: 'movie', tmdbId: 2 },
      ],
    })
    await checkSubscription(f.deps, env, { ...list, action: 'request' }, NOW + DAY)
    expect(await f.requests()).toEqual([['tmdb:movie:2', null, 'approved']])
  })

  it('forgets titles dropped from a list read whole, so one listed again is new again', async () => {
    const f = setup({
      entries: [
        { type: 'tmdb', kind: 'movie', tmdbId: 1 },
        { type: 'tmdb', kind: 'movie', tmdbId: 2 },
      ],
    })
    const list = f.subscribe({ source: 'list', sourceKey: 'mdblist:a/b', action: 'mark' })
    await checkSubscription(f.deps, env, list, NOW)
    f.fetch.mockResolvedValue({ title: 'x', entries: [{ type: 'tmdb', kind: 'movie', tmdbId: 1 }] })
    await checkSubscription(f.deps, env, list, NOW + DAY)
    expect(Object.keys(await f.handled(list.id))).toEqual(['tmdb:movie:1'])
  })

  it('keeps what a list dropped while AirMeta is still matching some of its films', async () => {
    const f = setup({
      entries: [
        { type: 'tmdb', kind: 'movie', tmdbId: 1 },
        { type: 'letterboxd', slug: 'matched' },
      ],
      films: { 'letterboxd:matched': film(2) },
    })
    const list = f.subscribe({ source: 'list', sourceKey: 'letterboxd:a/b', action: 'request' })
    await checkSubscription(f.deps, env, list, NOW)
    expect(Object.keys(await f.handled(list.id))).toEqual(['tmdb:movie:1', 'tmdb:movie:2'])

    f.fetch.mockResolvedValue({ title: 'x', entries: [{ type: 'letterboxd', slug: 'matching' }] })
    await expect(checkSubscription(f.deps, env, list, NOW + DAY)).resolves.toMatchObject({
      scanned: 0,
      unmatched: 0,
    })
    expect(Object.keys(await f.handled(list.id))).toEqual(['tmdb:movie:1', 'tmdb:movie:2'])
  })

  it('leaves a title the weekly quota refused for a later sync', async () => {
    const f = setup({ entries: [{ type: 'tmdb', kind: 'movie', tmdbId: 1 }], quota: 0 })
    const list = f.subscribe({ source: 'list', sourceKey: 'mdblist:a/b', action: 'request' })
    await expect(checkSubscription(f.deps, env, list, NOW)).resolves.toMatchObject({ saved: 1, requested: 0 })
    expect(await f.handled(list.id)).toEqual({ 'tmdb:movie:1': 'waiting' })
  })

  it('reads a TMDB list through the media provider, and records why a list could not be read', async () => {
    const f = setup({ tmdbList: { name: 'Best of 2020', items: [{ kind: 'movie', tmdbId: 550 }] } })
    const list = f.subscribe({ source: 'list', sourceKey: 'tmdb:42', action: 'mark' })
    await expect(checkSubscription(f.deps, env, list, NOW)).resolves.toMatchObject({ scanned: 1, saved: 1 })
    expect(f.subscriptions.rows[0]?.title).toBe('Best of 2020')

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const missing = setup({ tmdbList: null })
    const gone = missing.subscribe({ source: 'list', sourceKey: 'tmdb:404', action: 'mark' })
    await expect(checkSubscription(missing.deps, env, gone, NOW)).rejects.toThrow('The list was not found.')
    expect(missing.subscriptions.rows[0]).toMatchObject({
      lastError: 'The list was not found. Is it public?',
      nextCheckAt: NOW + 60 * 60 * 1000,
    })
    const bad = missing.subscribe({ id: 'bad', source: 'list', sourceKey: 'imdb:ls1' })
    await expect(checkSubscription(missing.deps, env, bad, NOW)).rejects.toThrow('This list cannot be read.')
    expect(warn).toHaveBeenCalled()
  })

  it('needs AirMeta to match Letterboxd films', async () => {
    const f = setup({ entries: [{ type: 'letterboxd', slug: 'harakiri' }] })
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const list = f.subscribe({ source: 'list', sourceKey: 'letterboxd:a/b' })
    await expect(checkSubscription({ ...f.deps, filmIds: undefined }, env, list, NOW)).rejects.toThrow(
      'AirMeta, which matches these films to TMDB, is not available.',
    )
  })

  it('names a list by its provider and id', () => {
    expect(listKey('letterboxd', 'dave/best')).toBe('letterboxd:dave/best')
    expect(parseListKey('letterboxd:dave/best')).toEqual({ provider: 'letterboxd', externalId: 'dave/best' })
    expect(parseListKey('mdblist:a/b')).toEqual({ provider: 'mdblist', externalId: 'a/b' })
    expect(parseListKey('imdb:ls1')).toBeNull()
    expect(parseListKey('no-colon')).toBeNull()
  })
})

describe('a connected account’s subscription', () => {
  it('matches Douban’s entries in one batch, saves the wished, marks the watched and requests only the wished', async () => {
    const f = setup({
      douban: [wish('1'), { ...wish('2'), status: 'collect' }, wish('3')],
      films: { 'douban:1': film(11), 'douban:2': film(12), 'douban:3': null },
    })
    const account = f.doubanAccount()
    await expect(checkSubscription(f.deps, env, account, NOW)).resolves.toMatchObject({
      scanned: 2,
      saved: 1,
      watched: 1,
      requested: 1,
      unmatched: 1,
    })
    expect(f.match).toHaveBeenCalledTimes(1)
    expect(f.match).toHaveBeenCalledWith([
      { source: 'douban', id: '1' },
      { source: 'douban', id: '2' },
      { source: 'douban', id: '3' },
    ])
    expect(saved).toHaveBeenCalledWith(f.deps, 'user-1', { mediaKey: 'tmdb:movie:11', kind: 'movie' }, RECENT, {
      prefetch: false,
    })
    expect(watched).toHaveBeenCalledWith(f.deps, 'user-1', { mediaKey: 'tmdb:movie:12', kind: 'movie' }, true, RECENT, {
      prefetch: false,
    })
    expect(await f.requests()).toEqual([['tmdb:movie:11', null, 'approved']])
    expect(f.subscriptions.rows[0]?.nextCheckAt).toBeNull()
  })

  it('looks up only Douban entries it has not matched before, and handles nothing again [spec: imports/douban-match-once]', async () => {
    const f = setup({
      douban: [wish('1'), { ...wish('2'), status: 'collect' }],
      films: { 'douban:1': film(11), 'douban:2': film(12) },
    })
    const account = f.doubanAccount()
    await checkSubscription(f.deps, env, account, NOW)
    expect(sentToAirMeta(f.match)).toEqual(['douban:1', 'douban:2'])
    saved.mockClear()
    watched.mockClear()
    f.match.mockClear()

    await expect(checkSubscription(f.deps, env, account, NOW + DAY)).resolves.toMatchObject({
      added: 0,
      saved: 0,
      watched: 0,
      requested: 0,
    })
    expect(sentToAirMeta(f.match)).toEqual([])
    expect(saved).not.toHaveBeenCalled()
    expect(watched).not.toHaveBeenCalled()
    expect(await f.requests()).toEqual([['tmdb:movie:11', null, 'approved']])
  })

  it('looks up only the entries new to Douban, and marks a wished title watched once it is [spec: imports/douban-new-entries]', async () => {
    const f = setup({ douban: [wish('1')], films: { 'douban:1': film(11), 'douban:4': film(14) } })
    const account = f.doubanAccount()
    await checkSubscription(f.deps, env, account, NOW)
    saved.mockClear()
    f.match.mockClear()

    f.douban.value = [{ ...wish('1'), status: 'collect' }, wish('4')]
    await expect(checkSubscription(f.deps, env, account, NOW + DAY)).resolves.toMatchObject({
      added: 1,
      saved: 1,
      watched: 1,
      requested: 1,
    })
    expect(sentToAirMeta(f.match)).toEqual(['douban:4'])
    expect(saved).toHaveBeenCalledTimes(1)
    expect(saved).toHaveBeenCalledWith(f.deps, 'user-1', { mediaKey: 'tmdb:movie:14', kind: 'movie' }, RECENT, {
      prefetch: false,
    })
    expect(await f.requests()).toEqual([
      ['tmdb:movie:11', null, 'approved'],
      ['tmdb:movie:14', null, 'approved'],
    ])
    expect(await f.handled(account.id)).toEqual({ 'tmdb:movie:11': 'watched', 'tmdb:movie:14': 'requested' })
  })

  it('requests a first import’s long backlog by its recent marks only', async () => {
    const entries = Array.from({ length: 12 }, (_, index) => wish(String(index + 1), index < 2 ? RECENT : OLD))
    const films = Object.fromEntries(
      entries.map((entry) => [`douban:${entry.sourceId}`, film(100 + Number(entry.sourceId))]),
    )
    const f = setup({ douban: entries, films })
    const account = f.doubanAccount()
    await expect(checkSubscription(f.deps, env, account, NOW)).resolves.toMatchObject({ saved: 12, requested: 2 })
    expect(await f.requests()).toEqual([
      ['tmdb:movie:101', null, 'approved'],
      ['tmdb:movie:102', null, 'approved'],
    ])
    await checkSubscription(f.deps, env, account, NOW + DAY)
    expect(await f.requests()).toHaveLength(2)
  })

  it('brings Trakt’s watchlist, lists and history in, watched winning over wanted [spec: imports/trakt-sync]', async () => {
    const f = setup({
      trakt: {
        watchlist: [
          { kind: 'movie', tmdbId: 1, at: RECENT },
          { kind: 'movie', tmdbId: 4, at: RECENT },
        ],
        inProgress: [{ kind: 'tv', tmdbId: 2, at: null }],
        lists: [{ name: 'Mine', items: [{ kind: 'movie', tmdbId: 3, at: null }] }],
        watched: [{ kind: 'movie', tmdbId: 4, at: '2026-10-01T00:00:00.000Z' }],
      },
    })
    const connector = connectorRecord({
      userId: 'user-1',
      kind: 'trakt',
      credentialsEncrypted: await encryptConnectorPayload(SECRET, {
        accessToken: 'access-1',
        refreshToken: 'refresh-1',
        expiresAt: '2099-01-01T00:00:00.000Z',
      }),
    })
    f.connectors.rows.set(connector.id, connector)
    const account = f.subscribe({ source: 'account', sourceKey: 'trakt', connectorId: connector.id, action: 'request' })

    await expect(checkSubscription(f.deps, env, account, NOW)).resolves.toMatchObject({
      scanned: 4,
      saved: 3,
      watched: 1,
      requested: 3,
    })
    expect(f.trakt.library).toHaveBeenCalledWith('access-1')
    expect(watched).toHaveBeenCalledWith(
      f.deps,
      'user-1',
      { mediaKey: 'tmdb:movie:4', kind: 'movie' },
      true,
      '2026-10-01T00:00:00.000Z',
      { prefetch: false },
    )
    expect((await f.requests()).map(([mediaKey]) => mediaKey)).toEqual(['tmdb:movie:1', 'tmdb:tv:2', 'tmdb:movie:3'])

    vi.spyOn(console, 'warn').mockImplementation(() => {})
    await expect(checkSubscription(f.deps, null, account, NOW)).rejects.toThrow(
      'Trakt is read with the instance secrets.',
    )
  })

  it('leaves out a title TMDB no longer has, counts it unmatched and saves the other entries [spec: imports/title-gone]', async () => {
    const f = setup({
      douban: [wish('1'), wish('2')],
      films: { 'douban:1': film(404404), 'douban:2': film(12) },
    })
    const original = f.deps.mediaKinds.video.library.itemOf.bind(f.deps.mediaKinds.video.library)
    f.deps.mediaKinds.video.library.itemOf = async (deps, mediaKey, options) => {
      if (mediaKey === 'tmdb:movie:404404') throw new UpstreamNotFoundError('TMDB request failed: 404')
      if (mediaKey === 'tmdb:movie:404405') throw new Error('TMDB is down')
      return original(deps, mediaKey, options)
    }
    const account = f.doubanAccount('mark')
    await expect(checkSubscription(f.deps, env, account, NOW)).resolves.toMatchObject({ saved: 1, unmatched: 1 })
    expect((await f.catalog.itemsByExternalIds('douban-film', ['1'])).size).toBe(0)
    const saved = (await f.catalog.itemsByExternalIds('douban-film', ['2'])).get('2')
    expect(saved).toBeTruthy()
    expect(await f.handled(account.id)).toEqual({ 'tmdb:movie:12': 'seen' })

    f.douban.value = [wish('3')]
    f.deps.filmIds = { match: vi.fn(async () => [{ kind: 'movie' as const, tmdbId: 404405 }]) }
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    await expect(checkSubscription(f.deps, env, account, NOW + DAY)).rejects.toThrow('TMDB is down')
  })

  it('gives the place of a gone title back so a read still reaches the good entry and leaves nothing remaining', async () => {
    const goneIds = Array.from({ length: 31 }, (_, index) => String(100 + index))
    const f = setup({
      douban: [...goneIds.map((id) => wish(id)), wish('999')],
      films: {
        ...Object.fromEntries(goneIds.map((id, index) => [`douban:${id}`, film(404001 + index)])),
        'douban:999': film(12),
      },
    })
    const original = f.deps.mediaKinds.video.library.itemOf.bind(f.deps.mediaKinds.video.library)
    f.deps.mediaKinds.video.library.itemOf = async (deps, mediaKey, options) => {
      if (/^tmdb:movie:404\d+$/.test(mediaKey)) throw new UpstreamNotFoundError('TMDB request failed: 404')
      return original(deps, mediaKey, options)
    }
    const account = f.doubanAccount('mark')
    await expect(checkSubscription(f.deps, env, account, NOW)).resolves.toMatchObject({
      saved: 1,
      unmatched: 31,
      remaining: 0,
    })
    expect(f.match).toHaveBeenCalledTimes(1)
    expect(await f.handled(account.id)).toEqual({ 'tmdb:movie:12': 'seen' })
  })

  it('records an account whose connector is gone or lists no films', async () => {
    const f = setup()
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const orphan = f.subscribe({ source: 'account', sourceKey: 'douban', connectorId: 'gone' })
    await expect(checkSubscription(f.deps, env, orphan, NOW)).rejects.toThrow('Connector was not found.')
    await expect(checkSubscription(f.deps, env, { ...orphan, connectorId: null }, NOW)).rejects.toThrow(
      'Connector was not found.',
    )
    const music = connectorRecord({ userId: 'user-1', kind: 'netease' })
    f.connectors.rows.set(music.id, music)
    await expect(checkSubscription(f.deps, env, { ...orphan, connectorId: music.id }, NOW)).rejects.toThrow(
      'netease lists no films.',
    )
  })
})

describe('the source readers', () => {
  it('read nothing without a subscription, or for a key they do not take', async () => {
    const { deps } = setup()
    const record = (source: SubscriptionRecord['source'], sourceKey: string) =>
      subscriptionRecord({ userId: 'user-1', source, sourceKey })
    await expect(SUBSCRIPTION_SOURCE_READERS.list.read(deps, null, [], NOW)).resolves.toBeNull()
    await expect(SUBSCRIPTION_SOURCE_READERS.account.read(deps, null, [], NOW)).resolves.toBeNull()
    await expect(SUBSCRIPTION_SOURCE_READERS.playlist.read(deps, null, [], NOW)).resolves.toBeNull()
    const empty = { works: [], complete: true, unmatched: 0 }
    await expect(SUBSCRIPTION_SOURCE_READERS.artist.read(deps, null, [], NOW)).resolves.toEqual(empty)
    await expect(
      SUBSCRIPTION_SOURCE_READERS.artist.read(deps, null, [record('artist', 'tmdb:tv:1')], NOW),
    ).resolves.toEqual(empty)
    await expect(
      SUBSCRIPTION_SOURCE_READERS.author.read(deps, null, [record('author', 'tmdb:tv:1')], NOW),
    ).resolves.toEqual(empty)
    await expect(
      SUBSCRIPTION_SOURCE_READERS.series.read(deps, null, [record('series', 'tmdb:movie:1')], NOW),
    ).resolves.toEqual(empty)
    await expect(
      SUBSCRIPTION_SOURCE_READERS.playlist.read(deps, null, [record('playlist', 'netease:1')], NOW),
    ).resolves.toEqual(empty)
  })

  it('reads the songs of a synced playlist to mark, without requesting them or counting unknown metadata', async () => {
    const { deps } = setup()
    const song = (id: string, status: 'matched' | 'pending') => ({ song: { id, title: id, identity: { status } } })
    const songs = vi.fn(async () => [song('s1', 'matched'), song('s2', 'pending')])
    const playlist = subscriptionRecord({
      userId: 'user-1',
      source: 'playlist',
      sourceKey: 'netease:1',
      listId: 'list-1',
    })
    const read = await SUBSCRIPTION_SOURCE_READERS.playlist.read(
      { ...deps, playlistsRepo: { ...deps.playlistsRepo, songs } } as unknown as Deps,
      null,
      [playlist],
      NOW,
    )
    expect(songs).toHaveBeenCalledWith('list-1')
    expect(read).toMatchObject({ complete: true, unmatched: 0 })
    expect(read?.works.map((work) => [work.itemId, work.request, work.isNew(playlist)])).toEqual([
      ['s1', null, true],
      ['s2', null, true],
    ])
    expect(SUBSCRIPTION_SOURCE_READERS.playlist.requestsPerCheck).toBe(0)
  })
})

describe('list links', () => {
  it('adds a list from its link, queues its first sync, and refuses the same list twice', async () => {
    const { deps, queued } = setup()
    const list = await addImportList(deps, 'user-1', {
      url: 'https://letterboxd.com/dave/list/best/',
      frequency: 'daily',
      policy: 'request',
    })
    expect(list).toMatchObject({
      provider: 'letterboxd',
      url: 'https://letterboxd.com/dave/list/best/',
      title: 'Letterboxd dave/best',
      frequency: 'daily',
      policy: 'request',
      itemCount: 0,
      inLibraryCount: 0,
      lastSyncedAt: null,
      lastResult: null,
    })
    expect(queued).toEqual([{ userId: 'user-1', subscriptionId: list.id }])
    expect((await listImportLists(deps, 'user-1', { limit: 100, offset: 0 })).items).toHaveLength(1)
    await expect(
      addImportList(deps, 'user-1', { url: 'letterboxd.com/dave/list/best', frequency: 'weekly', policy: 'save' }),
    ).rejects.toBeInstanceOf(ResourceConflictError)
    await expect(
      addImportList(deps, 'user-1', { url: 'https://example.com/x', frequency: 'daily', policy: 'save' }),
    ).rejects.toMatchObject({ reason: 'unsupported' })
  })

  it('answers an IMDb link with the way through MDBList instead of reading IMDb', async () => {
    const { deps, queued } = setup()
    const added = addImportList(deps, 'user-1', {
      url: 'https://www.imdb.com/list/ls055592025/',
      frequency: 'daily',
      policy: 'save',
    })
    await expect(added).rejects.toBeInstanceOf(ImportListUrlError)
    await expect(added).rejects.toMatchObject({ reason: 'imdb', message: expect.stringContaining('MDBList') })
    expect(queued).toEqual([])
  })

  it('changes, syncs on request and removes only the member’s own list', async () => {
    const { deps, queued, subscriptions } = setup()
    const list = await addImportList(deps, 'user-1', {
      url: 'https://mdblist.com/lists/a/b',
      frequency: 'daily',
      policy: 'save',
    })
    await expect(
      updateImportList(deps, 'user-1', list.id, { policy: 'request', frequency: 'weekly' }),
    ).resolves.toMatchObject({ policy: 'request', frequency: 'weekly' })
    await expect(updateImportList(deps, 'user-1', list.id, {})).resolves.toMatchObject({ policy: 'request' })
    await expect(updateImportList(deps, 'user-2', list.id, { policy: 'save' })).rejects.toBeInstanceOf(
      ResourceNotFoundError,
    )
    await requestImportListSync(deps, 'user-1', list.id)
    expect(queued).toHaveLength(2)
    await expect(requestImportListSync(deps, 'user-2', list.id)).rejects.toBeInstanceOf(ResourceNotFoundError)
    await expect(deleteImportList(deps, 'user-2', list.id)).rejects.toBeInstanceOf(ResourceNotFoundError)
    subscriptions.rows.push(subscriptionRecord({ id: 'artist', userId: 'user-1', source: 'artist', sourceKey: 'a' }))
    await expect(deleteImportList(deps, 'user-1', 'artist')).rejects.toBeInstanceOf(ResourceNotFoundError)
    await deleteImportList(deps, 'user-1', list.id)
    expect((await listImportLists(deps, 'user-1', { limit: 100, offset: 0 })).items).toEqual([])
  })

  it('gives up a change to a list removed meanwhile', async () => {
    const { deps, subscriptions } = setup()
    const list = await addImportList(deps, 'user-1', {
      url: 'https://mdblist.com/lists/a/b',
      frequency: 'daily',
      policy: 'save',
    })
    subscriptions.update = async () => null
    await expect(updateImportList(deps, 'user-1', list.id, { policy: 'request' })).rejects.toBeInstanceOf(
      ResourceNotFoundError,
    )
  })

  it('queues the lists whose daily or weekly sync is due', async () => {
    const { deps, subscriptions, queued } = setup()
    for (const [id, nextCheckAt] of [
      ['never', NOW - DAY],
      ['soon', NOW + 30 * 60 * 1000],
      ['later', NOW + 2 * 60 * 60 * 1000],
    ] as const) {
      subscriptions.rows.push(subscriptionRecord({ id, userId: 'u', source: 'list', sourceKey: id, nextCheckAt }))
    }
    await expect(syncDueImportLists(deps, NOW)).resolves.toBe(1)
    expect(queued.map((item) => item.subscriptionId)).toEqual(['never'])
  })

  it('tells the member how a sync they asked for went, and keeps quiet about scheduled ones [spec: notifications/sync-finished]', async () => {
    const f = setup({ title: 'Top', entries: [{ type: 'tmdb', kind: 'movie', tmdbId: 1 }] })
    const inbox = memoryInbox()
    Object.assign(f.deps, { inboxRepo: inbox })
    const list = await addImportList(f.deps, 'user-1', {
      url: 'https://mdblist.com/lists/a/b',
      frequency: 'daily',
      policy: 'request',
    })
    for (const job of f.jobsRepo.rows.values()) job.status = 'succeeded'
    await requestImportListSync(f.deps, 'user-1', list.id)
    expect(f.queued.at(-1)).toEqual({ userId: 'user-1', subscriptionId: list.id, manual: true })

    const asked = {
      id: 'job-1',
      payload: { userId: 'user-1', subscriptionId: list.id, manual: true },
    } as unknown as Job
    await runImportListSyncJob(f.deps, env, asked)
    const scheduled = { id: 'job-2', payload: { userId: 'user-1', subscriptionId: list.id } } as unknown as Job
    await runImportListSyncJob(f.deps, env, scheduled)
    expect(inbox.rows).toHaveLength(1)

    vi.spyOn(console, 'warn').mockImplementation(() => {})
    f.fetch.mockRejectedValueOnce(new Error('MDBList is down'))
    await runImportListSyncJob(f.deps, env, { ...asked, id: 'job-3' } as Job)

    expect(inbox.rows.map((row) => [row.userId, row.event, row.payload])).toEqual([
      ['user-1', 'list-sync-finished', { title: 'Top', sync: { added: 1, requested: 1 } }],
      ['user-1', 'list-sync-finished', { title: 'Top', reason: 'MDBList is down' }],
    ])
  })

  it('syncs a list in its job, recording a failure on the list and waiting out AirMeta', async () => {
    const f = setup({
      title: 'Top',
      entries: [{ type: 'tmdb', kind: 'movie', tmdbId: 1 }],
    })
    const list = await addImportList(f.deps, 'user-1', {
      url: 'https://mdblist.com/lists/a/b',
      frequency: 'daily',
      policy: 'request',
    })
    const job = { payload: { userId: 'user-1', subscriptionId: list.id } } as unknown as Job
    await expect(runImportListSyncJob(f.deps, env, job)).resolves.toEqual({ status: 'succeeded' })
    const [summary] = (await listImportLists(f.deps, 'user-1', { limit: 100, offset: 0 })).items
    expect(summary).toMatchObject({
      title: 'Top',
      itemCount: 1,
      inLibraryCount: 0,
      lastError: null,
      lastResult: { scanned: 1, added: 1, requested: 1, unmatched: 0 },
    })
    expect(summary?.lastSyncedAt).toEqual(expect.any(String))

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    f.fetch.mockRejectedValueOnce(new Error('MDBList is down'))
    await expect(syncImportList(f.deps, env, 'user-1', list.id)).resolves.toEqual({
      error: 'MDBList is down',
      remaining: 0,
    })
    expect((await listImportLists(f.deps, 'user-1', { limit: 100, offset: 0 })).items[0]?.lastError).toBe(
      'MDBList is down',
    )
    expect(warn).toHaveBeenCalled()

    f.fetch.mockRejectedValueOnce(new MetadataBusyError(60))
    await expect(syncImportList(f.deps, env, 'user-1', list.id)).rejects.toBeInstanceOf(MetadataBusyError)
    f.fetch.mockClear()
    await syncImportList(f.deps, env, 'user-2', list.id)
    await syncImportList(f.deps, env, 'user-1', 'missing')
    expect(f.fetch).not.toHaveBeenCalled()
  })
})

function sentToAirMeta(match: { mock: { calls: Array<Array<Array<{ source: string; id: string }>>> } }): string[] {
  return match.mock.calls.flatMap(([queries]) => (queries ?? []).map((query) => `${query.source}:${query.id}`))
}

async function handledKeys(f: ReturnType<typeof setup>, id: string): Promise<string[]> {
  return Object.keys(await f.handled(id)).sort()
}
