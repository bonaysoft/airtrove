import { env } from 'cloudflare:test'
import { app } from '@server/app'
import { createDeps } from '@server/composition'
import { generateUuidV7 } from '@server/kernel/domain/uuidv7'
import { movieKey } from '@server/modules/library'
import { refreshItemCards } from '@server/modules/library/usecases/item-refresh'
import { subscriptionRecord } from '@server/modules/subscriptions/testing'
import { followSubject } from '@server/modules/subscriptions/usecases/subscriptions'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { fileVideo, markTitle, saveFilms, testLibrary } from './library-fixtures'
import { onePage } from './pagination'
import { sessionCookie, sessionInsert } from './sessions'
import { addTmdbSource } from './tmdb-source'

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

function request(path: string, init?: RequestInit & { cookie?: string }) {
  const headers = new Headers(init?.headers)
  if (init?.cookie) headers.set('cookie', init.cookie)
  return app.fetch(new Request(`https://app.test${path}`, { ...init, headers }), env)
}

async function signIn(id: string, role: 'admin' | 'user'): Promise<string> {
  const token = crypto.randomUUID()
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO users
        (id, name, email, role, disabled, created_at, updated_at)
       VALUES (?, ?, ?, ?, 0, ?, ?)`,
    ).bind(id, id, `${id}@app.test`, role, Date.now(), Date.now()),
    sessionInsert(env.DB, id, token),
  ])
  return await sessionCookie(token)
}

async function saveFilm(userId: string, tmdbId: number, premiereDate: string) {
  const itemId = await markTitle({ userId, mediaType: 'movie', tmdbId, title: `Film ${tmdbId}` })
  await testLibrary().libraryCatalog.refreshCard(movieKey(tmdbId), {
    premiereDate,
    details: { posterPath: `/film-${tmdbId}.jpg` },
  })
  return itemId
}

async function followSeries(userId: string, tmdbId: number) {
  const [itemId] = await testLibrary().libraryCatalog.describe({
    collection: 'tvshows',
    items: [
      { key: { type: 'Series', provider: 'tmdb-tv', externalId: String(tmdbId) }, card: { title: 'Beta Series' } },
    ],
  })
  const now = Date.now()
  await createDeps(env).subscriptionsRepo.subscribe(
    subscriptionRecord({
      id: generateUuidV7(now),
      userId,
      source: 'series',
      sourceKey: `tmdb:tv:${tmdbId}`,
      itemId: itemId ?? null,
      action: 'notify',
      nextCheckAt: now,
      createdAt: now,
      updatedAt: now,
    }),
  )
}

type ScheduledEpisode = { date: string; season: number; episode: number; finale?: boolean }
type ScheduledRelease = { date: string; release: 'theatrical' | 'digital' | 'physical' }

async function refresh(itemIds: string[], episodes: ScheduledEpisode[], releases: ScheduledRelease[] = []) {
  await addTmdbSource()
  const deps = createDeps(env)
  const now = Date.now()
  await refreshItemCards(
    {
      ...deps,
      mediaProvider: {
        ...deps.mediaProvider,
        details: async (_source, kind, id) =>
          (kind === 'movie'
            ? { kind, title: `Film ${id}`, rating: null, releaseInfo: null, ids: {} }
            : { kind, title: 'Beta Series', status: 'Returning Series', rating: null, ids: {} }) as never,
        titleFacts: async () => ({ collectionId: null }) as never,
        schedule: async (_source, kind) => ({
          title: 'Beta Series',
          posterUrl: null,
          animation: false,
          releases: kind === 'movie' ? releases : [],
          externalIds: null,
          episodes:
            kind === 'movie'
              ? []
              : episodes.map(({ date, season, episode, finale }) => ({
                  date,
                  seasonNumber: season,
                  episodeNumber: episode,
                  episodeTitle: `Episode title ${episode}`,
                  seasonFinale: finale ?? false,
                })),
        }),
      },
    },
    { before: now, dailyBefore: now },
    10,
    itemIds,
  )
}

const DECEMBER = '/api/library/calendar-entries?from=2026-12-01&to=2026-12-31'

describe('library calendar', () => {
  it('shows each member the films they saved and the episodes of the series they follow [spec: calendar/own-only, calendar/shown-from-kept-dates]', async () => {
    const alice = await signIn('calendar-alice', 'admin')
    const bob = await signIn('calendar-bob', 'user')
    await saveFilm('calendar-alice', 550, '2026-12-11')
    await followSeries('calendar-bob', 1399)
    const series = await testLibrary().libraryCatalog.find({ type: 'Series', provider: 'tmdb-tv', externalId: '1399' })
    await refresh(
      [series as string],
      [
        { date: '2026-12-08', season: 2, episode: 4 },
        { date: '2027-01-05', season: 2, episode: 5 },
      ],
    )

    const aliceEntries = await request(DECEMBER, { cookie: alice })
    expect(aliceEntries.status).toBe(200)
    expect(await aliceEntries.json()).toEqual({
      items: [
        {
          id: 'tmdb:movie:550:theatrical',
          type: 'release',
          kind: 'movie',
          date: '2026-12-11',
          mediaKey: 'tmdb:movie:550',
          tmdbId: 550,
          title: 'Film 550',
          posterUrl: 'https://image.tmdb.org/t/p/w342/film-550.jpg',
          status: 'saved',
          release: 'theatrical',
        },
      ],
      pagination: onePage(1),
    })

    const bobEntries = await request(DECEMBER, { cookie: bob })
    expect(await bobEntries.json()).toEqual({
      items: [
        {
          id: 'tmdb:tv:1399:s2e4',
          type: 'episode',
          kind: 'series',
          date: '2026-12-08',
          mediaKey: 'tmdb:tv:1399',
          tmdbId: 1399,
          title: 'Beta Series',
          posterUrl: null,
          status: 'following',
          seasonNumber: 2,
          episodeNumber: 4,
          episodeTitle: 'Episode title 4',
          seasonFinale: false,
          airTime: null,
        },
      ],
      pagination: onePage(1),
    })
    const january = await request('/api/library/calendar-entries?from=2027-01-01&to=2027-01-31', { cookie: bob })
    expect(await january.json()).toMatchObject({ items: [{ id: 'tmdb:tv:1399:s2e5' }] })
  })

  it('reads a series a member starts following once, card and episodes, and shows its episodes', async () => {
    const cookie = await signIn('calendar-follower', 'user')
    await addTmdbSource()
    const base = createDeps(env)
    const details = vi.fn(
      async (_source: unknown, kind: string) =>
        ({ kind, title: 'Gamma Series', status: 'Returning Series', rating: null, ids: {} }) as never,
    )
    const schedule = vi.fn(async () => ({
      title: 'Gamma Series',
      posterUrl: null,
      animation: false,
      releases: [],
      externalIds: null,
      episodes: [{ date: '2026-12-09', seasonNumber: 1, episodeNumber: 2, episodeTitle: 'Two', seasonFinale: false }],
    }))
    const deferred: Array<() => Promise<void>> = []
    const deps = {
      ...base,
      defer: (task: () => Promise<void>) => deferred.push(task),
      mediaProvider: {
        ...base.mediaProvider,
        details,
        titleFacts: async () => ({ collectionId: null }) as never,
        schedule,
      },
    } as typeof base
    await followSubject(deps, 'calendar-follower', 'tmdb:tv:1401', {})
    for (const task of deferred) await task()

    expect(details).toHaveBeenCalledTimes(1)
    expect(schedule).toHaveBeenCalledTimes(1)
    expect(await (await request(DECEMBER, { cookie })).json()).toMatchObject({
      items: [{ id: 'tmdb:tv:1401:s1e2', title: 'Gamma Series', status: 'following' }],
    })
  })

  it('shows each kind of a saved film release on its date [spec: calendar/release-types]', async () => {
    const cookie = await signIn('calendar-releases', 'user')
    const itemId = await saveFilm('calendar-releases', 680, '2026-12-04')
    await refresh(
      [itemId],
      [],
      [
        { date: '2026-12-04', release: 'theatrical' },
        { date: '2026-12-22', release: 'digital' },
        { date: '2027-01-19', release: 'physical' },
      ],
    )

    const december = await (await request(DECEMBER, { cookie })).json()
    expect(december).toMatchObject({
      items: [
        { id: 'tmdb:movie:680:theatrical', date: '2026-12-04', type: 'release', release: 'theatrical' },
        { id: 'tmdb:movie:680:digital', date: '2026-12-22', type: 'release', release: 'digital' },
      ],
    })
    expect((december as { items: unknown[] }).items).toHaveLength(2)
    const january = await request('/api/library/calendar-entries?from=2027-01-01&to=2027-01-31', { cookie })
    expect(await january.json()).toMatchObject({
      items: [{ id: 'tmdb:movie:680:physical', date: '2027-01-19', release: 'physical' }],
    })
  })

  it('marks the last episode of a season as its finale [spec: calendar/season-finale]', async () => {
    const cookie = await signIn('calendar-finale', 'user')
    await followSeries('calendar-finale', 1400)
    const series = await testLibrary().libraryCatalog.find({ type: 'Series', provider: 'tmdb-tv', externalId: '1400' })
    await refresh(
      [series as string],
      [
        { date: '2026-12-09', season: 3, episode: 7 },
        { date: '2026-12-16', season: 3, episode: 8, finale: true },
      ],
    )

    const entries = await (await request(DECEMBER, { cookie })).json()
    expect(entries).toMatchObject({
      items: [
        { id: 'tmdb:tv:1400:s3e7', seasonFinale: false },
        { id: 'tmdb:tv:1400:s3e8', seasonFinale: true },
      ],
    })
  })

  it('shows a large library and what it holds, and keeps showing it and Saved while AirMeta is away [spec: calendar/large-library, calendar/shown-from-kept-dates, metadata/held-works-shown-without-the-service]', async () => {
    const userId = 'calendar-large-library'
    const cookie = await signIn(userId, 'user')
    const dates: Record<number, string> = {
      1000: '2026-12-11',
      1001: '2026-11-01',
      1100: '2026-12-12',
    }
    await saveFilms(
      userId,
      Array.from({ length: 101 }, (_, index) => {
        const tmdbId = 1000 + index
        return { tmdbId, premiereDate: dates[tmdbId] ?? '2026-10-01' }
      }),
    )
    await env.DB.prepare(
      `INSERT INTO storages (id, name, kind, endpoint, bucket, credentials_encrypted, created_at, updated_at)
       VALUES ('calendar-storage', 'Calendar', 's3', 'https://s3.test', 'media', 'encrypted', 1, 1)`,
    ).run()
    await fileVideo({ storageId: 'calendar-storage', tmdbId: 1100, mediaType: 'movie', fileName: 'film.mkv' })
    const fetch = vi.fn(async () => {
      throw new Error('offline')
    })
    vi.stubGlobal('fetch', fetch)

    const entries = await request(DECEMBER, { cookie })
    expect(entries.status).toBe(200)
    expect(await entries.json()).toMatchObject({
      items: [
        { tmdbId: 1000, date: '2026-12-11', status: 'saved' },
        { tmdbId: 1100, date: '2026-12-12', status: 'available' },
      ],
    })
    await fileVideo({ storageId: 'calendar-storage', tmdbId: 1001, mediaType: 'movie', fileName: 'new.mkv' })
    const november = await request('/api/library/calendar-entries?from=2026-11-01&to=2026-11-30', { cookie })
    expect(await november.json()).toMatchObject({ items: [{ tmdbId: 1001, date: '2026-11-01', status: 'available' }] })

    const saved = await request('/api/library/items?kind=movie&page=1&pageSize=100', { cookie })
    expect(saved.status).toBe(200)
    const page = (await saved.json()) as {
      items: Array<{ title: string; posterUrl: string | null }>
      pagination: { totalItems: number }
    }
    expect(page.pagination.totalItems).toBe(101)
    expect(page.items).toHaveLength(100)
    for (const item of page.items) {
      expect(item.posterUrl).toBe(`https://image.tmdb.org/t/p/w342/film-${item.title.slice(5)}.jpg`)
    }
    expect(fetch).not.toHaveBeenCalled()
  })

  it('requires a session and a bounded, ordered range', async () => {
    expect((await request(DECEMBER)).status).toBe(401)

    const cookie = await signIn('calendar-carol', 'user')
    for (const query of [
      '',
      'from=2026-12-01',
      'from=2026-12-31&to=2026-12-01',
      'from=2026-12-01&to=2027-02-15',
      'from=2026-12-01&to=2026-13-01',
    ]) {
      const response = await request(`/api/library/calendar-entries?${query}`, { cookie })
      expect(response.status, query).toBe(422)
      expect(response.headers.get('content-type'), query).toContain('application/problem+json')
    }

    const empty = await request('/api/library/calendar-entries?from=2026-12-01&to=2027-01-31', { cookie })
    expect(empty.status).toBe(200)
    expect(await empty.json()).toEqual({ items: [], pagination: onePage(0) })
  })
})
