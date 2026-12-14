import { env } from 'cloudflare:test'
import { createDb } from '@server/db/client'
import {
  albumKey,
  artistKey,
  type CatalogKey,
  type CatalogNode,
  episodeKey,
  type FilePlacement,
  PROVIDERS,
  seriesKey,
} from '@server/modules/library'
import { createLibrary } from '@server/modules/library/wiring'
import { createPlugins } from '@server/plugins'
import { describe, expect, it } from 'vitest'

function countedCatalog() {
  let roundTrips = 0
  const counted = (statement: D1PreparedStatement): D1PreparedStatement => {
    for (const method of ['all', 'run', 'first', 'raw'] as const) {
      const run = statement[method].bind(statement) as (...args: unknown[]) => unknown
      Object.defineProperty(statement, method, {
        value: (...args: unknown[]) => {
          roundTrips++
          return run(...args)
        },
      })
    }
    const bind = statement.bind.bind(statement)
    Object.defineProperty(statement, 'bind', { value: (...values: unknown[]) => counted(bind(...values)) })
    return statement
  }
  const DB = new Proxy(env.DB, {
    get(target, property) {
      if (property === 'prepare') return (query: string) => counted(target.prepare(query))
      if (property === 'batch')
        return (statements: D1PreparedStatement[]) => {
          roundTrips++
          return target.batch(statements)
        }
      const value = Reflect.get(target, property, target)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
  const { libraryCatalog } = createLibrary(createDb({ DB }), createPlugins())
  return {
    catalog: libraryCatalog,
    async roundTripsOf<T>(work: (catalog: typeof libraryCatalog) => Promise<T>) {
      const before = roundTrips
      const result = await work(libraryCatalog)
      return { result, roundTrips: roundTrips - before }
    },
  }
}

function track(album: string, number: number): CatalogNode {
  return {
    key: { type: 'Audio', provider: PROVIDERS.musicbrainzAlbumTrack, externalId: `${album}/1/${number}` },
    indexNumber: number,
    parentIndexNumber: 1,
    externalIds: [{ provider: PROVIDERS.musicbrainzRecording, externalId: `${album}-recording-${number}` }],
    card: { title: `Track ${number}`, runtimeTicks: 1_800_000_000, details: { creators: ['Artist'] } },
  }
}

function albumPlacement(album: string, tracks: number): Omit<FilePlacement, 'mediaInfo'> {
  const [first, ...rest] = Array.from({ length: tracks }, (_, index) => track(album, index + 1))
  return {
    collection: 'music',
    items: [
      { key: artistKey(`${album}-artist`), card: { title: `${album} artist` } },
      {
        key: albumKey(album),
        externalIds: [{ provider: PROVIDERS.musicbrainzRelease, externalId: `${album}-release` }],
        card: { title: album, year: 2020, details: { genres: ['rock'] } },
      },
      first as CatalogNode,
    ],
    siblings: rest,
  }
}

function seasonPlacement(tmdbId: number, episodes: number, series?: 'known'): Omit<FilePlacement, 'mediaInfo'> {
  const [first, ...rest] = Array.from(
    { length: episodes },
    (_, index): CatalogNode => ({
      key: episodeKey(tmdbId, 1, index + 1),
      indexNumber: index + 1,
      parentIndexNumber: 1,
      card: { title: `Episode ${index + 1}`, premiereDate: '2026-01-01' },
    }),
  )
  const seasonKey: CatalogKey = {
    type: 'Season',
    series: { provider: PROVIDERS.tmdbTv, externalId: String(tmdbId) },
    seasonNumber: 1,
  }
  return {
    collection: 'tvshows',
    items: [
      series === 'known'
        ? { key: seriesKey(tmdbId) }
        : { key: seriesKey(tmdbId), card: { title: `Series ${tmdbId}` }, fresh: false },
      { key: seasonKey, indexNumber: 1, card: { title: 'Season 1' } },
      first as CatalogNode,
    ],
    siblings: rest,
  }
}

async function catalogRows() {
  const items = await env.DB.prepare('SELECT COUNT(*) AS n FROM jf_media_items').first<{ n: number }>()
  const ids = await env.DB.prepare('SELECT COUNT(*) AS n FROM jf_media_item_external_ids').first<{ n: number }>()
  return { items: items?.n, externalIds: ids?.n }
}

describe('placing a long album or season in the catalog [spec: requests/reads-work-once]', () => {
  it('adds an album in the same number of round trips whatever its track count', async () => {
    const short = await countedCatalog().roundTripsOf((catalog) => catalog.describe(albumPlacement('short', 3)))
    const long = await countedCatalog().roundTripsOf((catalog) => catalog.describe(albumPlacement('long', 30)))

    expect(long.roundTrips).toBe(short.roundTrips)
    expect(long.roundTrips).toBe(2)
    expect(await catalogRows()).toEqual({ items: 2 + 3 + 2 + 30, externalIds: 3 + 2 * 3 + 3 + 2 * 30 })
  })

  it('adds a season in the same number of round trips whatever its episode count', async () => {
    const short = await countedCatalog().roundTripsOf((catalog) => catalog.describe(seasonPlacement(1, 3)))
    const long = await countedCatalog().roundTripsOf((catalog) => catalog.describe(seasonPlacement(2, 24)))

    expect(long.roundTrips).toBe(short.roundTrips)
    expect(long.roundTrips).toBe(2)
  })

  it('adds a season of a known series in the same number of round trips whatever its episode count', async () => {
    for (const tmdbId of [3, 4])
      await countedCatalog().catalog.describe({
        collection: 'tvshows',
        items: [{ key: seriesKey(tmdbId), card: { title: `Series ${tmdbId}` } }],
      })

    const short = await countedCatalog().roundTripsOf((catalog) => catalog.describe(seasonPlacement(3, 3, 'known')))
    const long = await countedCatalog().roundTripsOf((catalog) => catalog.describe(seasonPlacement(4, 24, 'known')))

    expect(long.roundTrips).toBe(short.roundTrips)
    expect(long.roundTrips).toBe(3)
  })

  it('reuses every entry when an album or season is requested again', async () => {
    const { catalog } = countedCatalog()
    const album = await catalog.describe(albumPlacement('again', 12))
    const season = await catalog.describe(seasonPlacement(5, 10))
    const rows = await catalogRows()

    expect(await countedCatalog().catalog.describe(albumPlacement('again', 12))).toEqual(album)
    expect(await countedCatalog().catalog.describe(seasonPlacement(5, 10, 'known'))).toEqual(season)
    expect(await catalogRows()).toEqual(rows)
    expect(rows.items).toBe(2 + 12 + 1 + 1 + 10)
  })

  it('reuses a matching legacy track and keeps an occupied slot with its original recording', async () => {
    const { catalog } = countedCatalog()
    const placement = albumPlacement('legacy', 3)
    const [artist, album] = placement.items
    const legacy = { ...track('legacy', 1), externalIds: [] }
    const otherRecording = {
      ...track('legacy', 2),
      externalIds: [{ provider: PROVIDERS.musicbrainzRecording, externalId: 'other-recording' }],
    }
    const [, albumId, legacyId] = await catalog.describe({
      collection: 'music',
      items: [artist!, album!, legacy],
      siblings: [otherRecording],
    })

    expect(await catalog.describe(placement)).toEqual([expect.any(String), albumId, legacyId])
    const replacement = await catalog.find({
      type: 'Audio',
      provider: PROVIDERS.musicbrainzRecording,
      externalId: 'legacy-recording-2',
    })
    expect(
      await env.DB.prepare('SELECT index_number, parent_id FROM jf_media_items WHERE id = ?').bind(replacement).first(),
    ).toEqual({ index_number: null, parent_id: albumId })
    expect(await catalogRows()).toEqual({ items: 6, externalIds: 10 })
  })

  it('reuses the winning item IDs when two placements file the same album', async () => {
    const placement = albumPlacement('concurrent', 15)
    const [first, second] = await Promise.all([
      countedCatalog().catalog.describe(placement),
      countedCatalog().catalog.describe(placement),
    ])

    expect(second).toEqual(first)
    expect(await catalogRows()).toEqual({ items: 17, externalIds: 33 })
  })

  it('files every track and episode under its album or season, numbered in order', async () => {
    const { catalog } = countedCatalog()
    const [artistId, albumId] = await catalog.describe(albumPlacement('ordered', 15))
    const [seriesId, seasonId] = await catalog.describe(seasonPlacement(6, 24))

    const children = async (parentId: string | undefined) =>
      (
        await env.DB.prepare(
          'SELECT index_number AS n, parent_index_number AS disc, title, root_id AS root FROM jf_media_items WHERE parent_id = ? ORDER BY index_number',
        )
          .bind(parentId)
          .all<{ n: number; disc: number; title: string; root: string }>()
      ).results
    expect(await children(albumId)).toEqual(
      Array.from({ length: 15 }, (_, index) => ({
        n: index + 1,
        disc: 1,
        title: `Track ${index + 1}`,
        root: artistId,
      })),
    )
    expect(await children(seasonId)).toEqual(
      Array.from({ length: 24 }, (_, index) => ({
        n: index + 1,
        disc: 1,
        title: `Episode ${index + 1}`,
        root: seriesId,
      })),
    )
  })
})
