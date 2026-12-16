import { jfMediaItems } from '@server/db/schema'
import { inArray } from 'drizzle-orm'
import type { CatalogEntries, CatalogEntry } from '../ports'
import { chunks, type Db, tmdbIdOf } from './jf'

type MediaItemRow = typeof jfMediaItems.$inferSelect

export function createCatalogEntries(db: Db): CatalogEntries {
  return {
    async of(itemIds) {
      const items: MediaItemRow[] = []
      for (const chunk of chunks([...new Set(itemIds)])) {
        items.push(...(await db.select().from(jfMediaItems).where(inArray(jfMediaItems.id, chunk))))
      }
      const entries = await toCatalogEntries(db, items)
      return new Map(entries.map((entry) => [entry.itemId, entry]))
    },
  }
}

async function toCatalogEntries(db: Db, items: MediaItemRow[]): Promise<CatalogEntry[]> {
  const ids = [...new Set(items.map((item) => (item.type === 'Episode' && item.rootId ? item.rootId : item.id)))]
  const albumIds = [
    ...new Set(items.flatMap((item) => (item.type === 'Audio' && item.parentId ? [item.parentId] : []))),
  ]
  const albums = new Map<string, MediaItemRow>()
  for (const chunk of chunks(albumIds)) {
    for (const row of await db.select().from(jfMediaItems).where(inArray(jfMediaItems.id, chunk)))
      albums.set(row.id, row)
  }
  const tops = new Map<string, { item: MediaItemRow; tmdbId: number | null }>()
  for (const chunk of chunks(ids)) {
    const rows = await db
      .select({ item: jfMediaItems, tmdbId: tmdbIdOf(jfMediaItems.id) })
      .from(jfMediaItems)
      .where(inArray(jfMediaItems.id, chunk))
    for (const row of rows) tops.set(row.item.id, row)
  }
  return items.map((item) => {
    const episode = item.type === 'Episode'
    const show = episode && item.rootId ? tops.get(item.rootId)?.item : undefined
    const details = item.details ?? {}
    const showDetails = show?.details ?? {}
    const album = item.type === 'Audio' && item.parentId ? albums.get(item.parentId) : undefined
    return {
      itemId: item.id,
      type: item.type,
      tmdbId: (episode ? (item.rootId ? tops.get(item.rootId)?.tmdbId : null) : tops.get(item.id)?.tmdbId) ?? null,
      title: show?.title ?? item.title,
      episodeTitle: show ? item.title : null,
      seasonNumber: episode ? item.parentIndexNumber : null,
      episodeNumber: episode ? item.indexNumber : null,
      year: item.year ?? show?.year ?? null,
      overview: details.overview ?? showDetails.overview ?? null,
      rating: item.communityRating ?? show?.communityRating ?? null,
      posterPath: showDetails.posterPath ?? details.posterPath ?? album?.details?.posterPath ?? null,
      backdropPath: details.stillPath ?? details.backdropPath ?? showDetails.backdropPath ?? null,
      runtimeTicks: item.runtimeTicks,
    }
  })
}
