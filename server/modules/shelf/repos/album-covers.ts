import { jfMediaItemExternalIds, jfMediaItems, jfUserPlayback } from '@server/db/schema'
import { PROVIDERS } from '@server/modules/library'
import { airMetaKey } from '@shared/media-key'
import { and, asc, eq, isNotNull, isNull, lt, or, sql } from 'drizzle-orm'
import type { AlbumCoversRepo } from '../ports'
import { type Db, liveItem } from './jf'

const albumIdOf = sql<string | null>`(select "xid"."external_id" from ${jfMediaItemExternalIds} as "xid"
  where "xid"."item_id" = "jf_media_items"."id" and "xid"."provider" = ${PROVIDERS.airmetaAlbum}
    and "xid"."deleted_at" is null limit 1)`

export function createAlbumCoversRepo(db: Db): AlbumCoversRepo {
  return {
    async listDue({ retryBefore, refreshBefore }, limit) {
      const rows = await db
        .select({ itemId: jfMediaItems.id, albumId: albumIdOf })
        .from(jfMediaItems)
        .where(
          and(
            eq(jfMediaItems.type, 'MusicAlbum'),
            liveItem,
            or(
              isNotNull(jfMediaItems.addedAt),
              sql`exists (select 1 from ${jfUserPlayback} where ${jfUserPlayback.itemId} = ${jfMediaItems.id}
                and ${jfUserPlayback.favoritedAt} is not null and ${jfUserPlayback.deletedAt} is null)`,
            ),
            or(
              isNull(jfMediaItems.refreshedAt),
              lt(jfMediaItems.refreshedAt, refreshBefore),
              and(
                lt(jfMediaItems.refreshedAt, retryBefore),
                sql`json_extract(${jfMediaItems.details}, '$.posterPath') is null`,
              ),
            ),
          ),
        )
        .orderBy(asc(jfMediaItems.refreshedAt), asc(jfMediaItems.id))
        .limit(limit)
      return rows.flatMap((row) =>
        row.albumId ? [{ itemId: row.itemId, albumKey: airMetaKey('album', row.albumId) }] : [],
      )
    },
  }
}
