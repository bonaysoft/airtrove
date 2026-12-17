import {
  mediaItemArtworkChecks as checks,
  jfMediaItemExternalIds as ids,
  jfMediaItems as items,
} from '@server/db/schema'
import type { ArtworkCheck } from '@server/modules/metadata'
import { and, eq, exists, isNotNull, isNull, sql } from 'drizzle-orm'
import { PROVIDERS } from '../domain/item-keys'
import type { DueMusicArtwork } from '../ports'
import { type Db, liveItem } from './jf'

export function artworkWrites(
  db: Db,
  item: DueMusicArtwork,
  result: ArtworkCheck,
  now: number,
  nextCheckAt: number,
  heldOnly = false,
) {
  const sameItem = and(
    eq(items.id, item.itemId),
    liveItem,
    eq(items.updatedAt, item.updatedAt),
    exists(
      db
        .select({ id: ids.id })
        .from(ids)
        .where(
          and(
            eq(ids.itemId, item.itemId),
            isNull(ids.deletedAt),
            eq(ids.externalId, item.airmetaId),
            eq(ids.provider, item.kind === 'album' ? PROVIDERS.airmetaAlbum : PROVIDERS.airmetaArtist),
          ),
        ),
    ),
    heldOnly ? isNotNull(items.addedAt) : undefined,
  )
  const state = db
    .insert(checks)
    .select(
      db
        .select({
          itemId: items.id,
          airmetaId: sql<string>`${item.airmetaId}`.as('airmetaId'),
          status: sql<typeof result.status>`${result.status}`.as('status'),
          nextCheckAt: sql<number>`${nextCheckAt}`.as('nextCheckAt'),
          createdAt: sql<number>`${now}`.as('createdAt'),
          updatedAt: sql<number>`${now}`.as('updatedAt'),
          deletedAt: sql<null>`null`.as('deletedAt'),
        })
        .from(items)
        .where(sameItem),
    )
    .onConflictDoUpdate({
      target: checks.itemId,
      set: { airmetaId: item.airmetaId, status: result.status, nextCheckAt, updatedAt: now, deletedAt: null },
    })
  const poster =
    result.status === 'verified' && result.url !== item.current
      ? db
          .update(items)
          .set({
            details: sql`json_set(${items.details}, '$.posterPath', ${result.url})`,
            updatedAt: now,
          })
          .where(sameItem)
      : null
  return { state, poster }
}
