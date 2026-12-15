import {
  jfCustomListItems,
  jfCustomLists,
  jfMediaItemExternalIds,
  jfMediaItems,
  jfUserPlayback,
  songMatches,
} from '@server/db/schema'
import { PROVIDERS, type SongsRepo } from '@server/modules/library'
import { and, asc, eq, gt, isNull, lte, or, sql } from 'drizzle-orm'
import type { ListedSongsRepo } from '../ports'
import { type Db, liveItem } from './jf'

const liveMatch = isNull(songMatches.deletedAt)

const kept = sql`(exists (select 1 from ${jfCustomListItems}
  join ${jfCustomLists} on ${jfCustomLists.id} = ${jfCustomListItems.listId}
  where ${jfCustomListItems.itemId} = ${jfMediaItems.id}
    and ${jfCustomListItems.deletedAt} is null and ${jfCustomLists.deletedAt} is null)
  or exists (select 1 from ${jfUserPlayback} where ${jfUserPlayback.itemId} = ${jfMediaItems.id}
    and ${jfUserPlayback.favoritedAt} is not null and ${jfUserPlayback.deletedAt} is null))`

const serviceSong = sql`exists (select 1 from ${jfMediaItemExternalIds} where ${jfMediaItemExternalIds.itemId} = ${jfMediaItems.id}
  and ${jfMediaItemExternalIds.provider} like '%-track' and ${jfMediaItemExternalIds.provider} <> ${PROVIDERS.musicbrainzAlbumTrack}
  and ${jfMediaItemExternalIds.deletedAt} is null)`

export function createListedSongsRepo(db: Db, songs: SongsRepo): ListedSongsRepo {
  return {
    async listToMatch(staleBefore, limit) {
      const rows = await db
        .select({ id: jfMediaItems.id })
        .from(jfMediaItems)
        .leftJoin(songMatches, and(eq(songMatches.itemId, jfMediaItems.id), liveMatch))
        .where(
          and(
            eq(jfMediaItems.type, 'Audio'),
            liveItem,
            serviceSong,
            kept,
            or(isNull(songMatches.id), and(isNull(songMatches.recordingKey), lte(songMatches.checkedAt, staleBefore))),
          ),
        )
        .orderBy(sql`${songMatches.checkedAt} is not null`, asc(songMatches.checkedAt), asc(jfMediaItems.id))
        .limit(limit)
      return songs.list(rows.map((row) => row.id))
    },

    async listListed(provider, after, limit) {
      const rows = await db
        .select({ id: jfMediaItems.id })
        .from(jfMediaItems)
        .where(
          and(
            eq(jfMediaItems.type, 'Audio'),
            liveItem,
            kept,
            after === null ? undefined : gt(jfMediaItems.id, after),
            sql`exists (select 1 from ${jfMediaItemExternalIds} where ${jfMediaItemExternalIds.itemId} = ${jfMediaItems.id}
              and ${jfMediaItemExternalIds.provider} = ${`${provider}-track`} and ${jfMediaItemExternalIds.deletedAt} is null)`,
          ),
        )
        .orderBy(asc(jfMediaItems.id))
        .limit(limit)
      return songs.list(rows.map((row) => row.id))
    },
  }
}
