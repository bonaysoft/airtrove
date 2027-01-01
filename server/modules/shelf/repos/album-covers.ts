import {
  mediaItemArtworkChecks as checks,
  jfMediaItemExternalIds as ids,
  jfMediaItems as items,
  jfUserPlayback as playback,
} from '@server/db/schema'
import { PROVIDERS } from '@server/modules/library'
import { and, asc, eq, exists, inArray, isNotNull, isNull, lte, or, sql } from 'drizzle-orm'
import type { MusicArtworkRepo } from '../ports'
import { type Db, liveItem } from './jf'

const airmetaId = sql<string>`(select ${ids.externalId} from ${ids}
  where ${ids.itemId} = ${items}.id and ${ids.deletedAt} is null
  and ${ids.provider} = case ${items}.type when 'MusicArtist' then ${PROVIDERS.airmetaArtist} else ${PROVIDERS.airmetaAlbum} end
  and ${ids.externalId} glob '????????-????-7???-[89ab]???-????????????'
  order by ${ids.createdAt}, ${ids.id} limit 1)`

function artworkCandidates(db: Db, now: number, heldOnly: boolean) {
  const held = isNotNull(items.addedAt)
  const saved = exists(
    db
      .select({ id: playback.itemId })
      .from(playback)
      .where(and(eq(playback.itemId, items.id), isNotNull(playback.favoritedAt), isNull(playback.deletedAt))),
  )
  return db
    .select({
      itemId: sql<string>`${items.id}`.as('itemId'),
      kind: sql<'artist' | 'album'>`case ${items.type} when 'MusicArtist' then 'artist' else 'album' end`.as('kind'),
      airmetaId: airmetaId.as('airmetaId'),
      current: sql<string | null>`json_extract(${items.details}, '$.posterPath')`.as('current'),
      updatedAt: sql<number>`${items.updatedAt}`.as('updatedAt'),
    })
    .from(items)
    .leftJoin(checks, and(eq(checks.itemId, items.id), isNull(checks.deletedAt), eq(checks.airmetaId, airmetaId)))
    .where(
      and(
        liveItem,
        inArray(items.type, ['MusicAlbum', 'MusicArtist']),
        heldOnly ? held : or(held, and(eq(items.type, 'MusicAlbum'), saved)),
        isNotNull(airmetaId),
        or(isNull(checks.nextCheckAt), lte(checks.nextCheckAt, now)),
      ),
    )
}

export function pendingArtwork(db: Db, now: number) {
  return db
    .select({ id: sql<number>`1` })
    .from(artworkCandidates(db, now, false).as('artwork'))
    .limit(1)
}

export function dueMusicArtwork(db: Db, now: number, limit: number, heldOnly = false) {
  return artworkCandidates(db, now, heldOnly).orderBy(asc(checks.nextCheckAt), asc(items.id)).limit(limit)
}

export function createMusicArtworkRepo(db: Db): MusicArtworkRepo {
  return {
    async listDue(now, limit) {
      return dueMusicArtwork(db, now, limit)
    },
  }
}
