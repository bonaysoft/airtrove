import { jfMediaFiles, jfMediaItemExternalIds, jfMediaItems, storages } from '@server/db/schema'
import { airMetaIdOf, airMetaKey, isCanonicalAirMetaId } from '@shared/media-key'
import { generateId, makeSortTitle } from '@tftt/airfin-core'
import { and, asc, countDistinct, desc, eq, inArray, isNotNull, isNull, or, type SQL, sql } from 'drizzle-orm'
import type { BatchItem } from 'drizzle-orm/batch'
import { alias } from 'drizzle-orm/sqlite-core'
import type { AlignedTrackItem } from '../domain/album-edition'
import { PROVIDERS } from '../domain/item-keys'
import type { AlbumTrack } from '../domain/music-file'
import type { FileMediaInfo, MusicLibraryAlbumRecord, MusicLibraryRepo, MusicLibraryTrackRow } from '../ports'
import { chunks, type Db, externalIdOf, itemsByExternalIds, liveItem, lookupProviders } from './jf'
import { artworkWrites } from './music-artwork'

const albumItem = alias(jfMediaItems, 'album_item')
const artistItem = alias(jfMediaItems, 'artist_item')

const TICKS_PER_MS = 10_000
const TRACK_POSITION = /^\d+\/\d+$/

async function albumItemOf(db: Db, albumKey: string): Promise<string | null> {
  const id = airMetaIdOf(albumKey, 'album')
  return id ? ((await itemsByExternalIds(db, PROVIDERS.airmetaAlbum, [id])).get(id) ?? null) : null
}

async function albums(db: Db, ids: readonly string[]): Promise<Map<string, MusicLibraryAlbumRecord>> {
  const out = new Map<string, MusicLibraryAlbumRecord>()
  for (const chunk of chunks([...new Set(ids)])) {
    const rows = await db
      .select({
        album: jfMediaItems,
        albumId: externalIdOf(jfMediaItems.id, PROVIDERS.airmetaAlbum),
        artist: artistItem.title,
        artistDetails: artistItem.details,
        artistId: externalIdOf(artistItem.id, PROVIDERS.airmetaArtist),
      })
      .from(jfMediaItems)
      .leftJoin(artistItem, eq(artistItem.id, jfMediaItems.parentId))
      .where(inArray(jfMediaItems.id, chunk))
    const tracks = await db
      .select({
        parentId: jfMediaItems.parentId,
        discNumber: jfMediaItems.parentIndexNumber,
        trackNumber: jfMediaItems.indexNumber,
        title: jfMediaItems.title,
        runtimeTicks: jfMediaItems.runtimeTicks,
        song: externalIdOf(jfMediaItems.id, PROVIDERS.airmetaSong),
      })
      .from(jfMediaItems)
      .where(and(inArray(jfMediaItems.parentId, chunk), eq(jfMediaItems.type, 'Audio'), liveItem))
      .orderBy(asc(jfMediaItems.parentIndexNumber), asc(jfMediaItems.indexNumber))
    for (const { album, albumId, artist, artistDetails, artistId } of rows) {
      if (!albumId) continue
      const details = album.details ?? {}
      out.set(album.id, {
        itemId: album.id,
        albumKey: airMetaKey('album', albumId),
        title: album.title,
        artist: artist ?? details.creators?.[0] ?? null,
        artistKey: artistId ? airMetaKey('artist', artistId) : null,
        artistImageUrl: artistDetails?.posterPath ?? null,
        releaseYear: album.year === null ? null : String(album.year),
        coverUrl: details.posterPath ?? null,
        genres: details.genres ?? [],
        tracks: tracks
          .filter((track) => track.parentId === album.id && track.trackNumber !== null)
          .map(
            (track): AlbumTrack => ({
              discNumber: track.discNumber ?? 1,
              trackNumber: track.trackNumber ?? 0,
              title: track.title,
              songKey: track.song ? airMetaKey('song', track.song) : null,
              durationMs: track.runtimeTicks === null ? null : Math.round(track.runtimeTicks / TICKS_PER_MS),
            }),
          ),
      })
    }
  }
  return out
}

const enabledStorage = and(
  eq(storages.id, jfMediaFiles.storageId),
  eq(storages.isEnabled, true),
  isNull(storages.deletedAt),
)

const standaloneSong = externalIdOf(jfMediaItems.id, PROVIDERS.airmetaStandaloneSong)
const albumSong = externalIdOf(jfMediaItems.id, PROVIDERS.airmetaSong)
const songId = sql<
  string | null
>`case when ${jfMediaItems.parentId} is null then ${standaloneSong} else ${albumSong} end`

function heldTrack(filter: SQL | undefined) {
  return and(
    isNull(jfMediaFiles.deletedAt),
    liveItem,
    eq(jfMediaItems.type, 'Audio'),
    isNull(albumItem.deletedAt),
    or(
      isNotNull(externalIdOf(albumItem.id, PROVIDERS.airmetaAlbum)),
      and(isNull(jfMediaItems.parentId), isNotNull(standaloneSong)),
    ),
    filter,
  )
}

function albumGenreIs(tags: readonly string[] | undefined) {
  return tags
    ? sql`exists (select 1 from json_each(${albumItem.details}, '$.genres') where json_each.value in ${idList(tags)})`
    : undefined
}

function idList(ids: readonly string[]) {
  return sql`(select value from json_each(${JSON.stringify(ids)}))`
}

function songsIn(songKeys: readonly string[] | undefined) {
  if (!songKeys) return undefined
  const ids = songKeys.flatMap((key) => airMetaIdOf(key, 'song') ?? [])
  const direct = inArray(songId, idList(ids))
  if (ids.every(isCanonicalAirMetaId)) return direct
  return or(
    direct,
    sql`${jfMediaItems.id} in (
    select item_id from ${jfMediaItemExternalIds}
    where provider in ('legacy-airmeta-song', 'legacy-airmeta-standalone-song')
      and deleted_at is null and external_id in ${idList(ids)}
  )`,
  )
}

function heldFrom(db: Db) {
  return db
    .select({ total: countDistinct(jfMediaFiles.id) })
    .from(jfMediaFiles)
    .innerJoin(jfMediaItems, eq(jfMediaItems.id, jfMediaFiles.itemId))
    .leftJoin(albumItem, eq(albumItem.id, jfMediaItems.parentId))
    .innerJoin(storages, enabledStorage)
}

const ALBUM_ORDER = {
  added: () => [desc(albumItem.addedAt), asc(albumItem.id)],
  title: () => [sql`${albumItem.title} collate nocase`, asc(albumItem.id)],
  artist: () => [
    sql`coalesce(${artistItem.title}, json_extract(${albumItem.details}, '$.creators[0]'), '') collate nocase`,
    sql`coalesce(${albumItem.year}, 0)`,
    asc(albumItem.id),
  ],
} as const

async function trackFiles(
  db: Db,
  filter: SQL | undefined,
  window?: { limit: number; offset: number },
): Promise<MusicLibraryTrackRow[]> {
  const query = db
    .select({
      file: jfMediaFiles,
      albumId: jfMediaItems.parentId,
      details: jfMediaItems.details,
      discNumber: jfMediaItems.parentIndexNumber,
      trackNumber: jfMediaItems.indexNumber,
      title: jfMediaItems.title,
      runtimeTicks: jfMediaItems.runtimeTicks,
      song: songId,
    })
    .from(jfMediaFiles)
    .innerJoin(jfMediaItems, eq(jfMediaItems.id, jfMediaFiles.itemId))
    .leftJoin(albumItem, eq(albumItem.id, jfMediaItems.parentId))
    .innerJoin(storages, enabledStorage)
    .where(heldTrack(filter))
    .orderBy(
      desc(sql`coalesce(${albumItem.addedAt}, ${jfMediaItems.addedAt})`),
      asc(sql`coalesce(${albumItem.id}, ${jfMediaItems.id})`),
      asc(jfMediaItems.parentIndexNumber),
      asc(jfMediaItems.indexNumber),
      asc(jfMediaFiles.fileName),
      asc(jfMediaFiles.id),
    )
  const rows = window ? await query.limit(window.limit).offset(window.offset) : await query
  const byId = await albums(
    db,
    rows.flatMap((row) => row.albumId ?? []),
  )
  return rows.flatMap((row): MusicLibraryTrackRow[] => {
    const songKey = row.song ? airMetaKey('song', row.song) : null
    const info = (row.file.mediaInfo as FileMediaInfo | null) ?? {}
    const file = {
      id: row.file.id,
      discNumber: row.discNumber ?? 1,
      trackNumber: row.trackNumber,
      title: row.title,
      durationMs: row.runtimeTicks === null ? null : Math.round(row.runtimeTicks / TICKS_PER_MS),
      format: row.file.container,
      bitDepth: info.bitDepth ?? null,
      sampleRateHz: info.sampleRate ?? null,
      storageId: row.file.storageId,
      key: row.file.remoteId,
      objectKey: row.file.remotePath,
      fileName: row.file.fileName,
      sizeBytes: row.file.size,
      createdAt: row.file.createdAt,
    }
    if (row.albumId === null) {
      return songKey
        ? [
            {
              ...file,
              durationMs: info.durationMs ?? file.durationMs,
              album: null,
              details: { ...row.details, originalAlbum: info.originalAlbum },
              songKey,
            },
          ]
        : []
    }
    const album = byId.get(row.albumId)
    return album ? [{ ...file, album, songKey }] : []
  })
}

export function createMusicLibraryRepo(db: Db): MusicLibraryRepo {
  return {
    async findAlbum(albumKey) {
      const id = await albumItemOf(db, albumKey)
      return id ? ((await albums(db, [id])).get(id) ?? null) : null
    },

    async getFile(id) {
      const [row] = await trackFiles(db, eq(jfMediaFiles.id, id))
      return row ?? null
    },

    async listTracks(albumKey, songKey) {
      let filter: SQL | undefined
      if (albumKey) {
        const id = await albumItemOf(db, albumKey)
        if (!id) return []
        filter = eq(albumItem.id, id)
      }
      if (songKey) filter = and(filter, songsIn([songKey]))
      return trackFiles(db, filter)
    },

    async pageTracks(input) {
      const filter = and(albumGenreIs(input.genreTags), songsIn(input.songKeys))
      const [rows, [{ total } = { total: 0 }]] = await Promise.all([
        trackFiles(db, filter, input),
        heldFrom(db).where(heldTrack(filter)),
      ])
      return { rows, total }
    },

    async pageAlbums(input) {
      const where = heldTrack(albumGenreIs(input.genreTags))
      const [page, [{ total } = { total: 0 }]] = await Promise.all([
        db
          .select({ id: albumItem.id })
          .from(jfMediaFiles)
          .innerJoin(jfMediaItems, eq(jfMediaItems.id, jfMediaFiles.itemId))
          .innerJoin(albumItem, eq(albumItem.id, jfMediaItems.parentId))
          .leftJoin(artistItem, eq(artistItem.id, albumItem.parentId))
          .innerJoin(storages, enabledStorage)
          .where(where)
          .groupBy(albumItem.id)
          .orderBy(...ALBUM_ORDER[input.sort]())
          .limit(input.limit)
          .offset(input.offset),
        db
          .select({ total: countDistinct(albumItem.id) })
          .from(jfMediaFiles)
          .innerJoin(jfMediaItems, eq(jfMediaItems.id, jfMediaFiles.itemId))
          .innerJoin(albumItem, eq(albumItem.id, jfMediaItems.parentId))
          .innerJoin(storages, enabledStorage)
          .where(where),
      ])
      const ids = page.map((row) => row.id)
      const rows = ids.length
        ? (await trackFiles(db, inArray(albumItem.id, idList(ids)))).filter((row) => row.album !== null)
        : []
      const position = new Map(ids.map((id, index) => [id, index]))
      rows.sort((a, b) => (position.get(a.album.itemId) ?? 0) - (position.get(b.album.itemId) ?? 0))
      return { rows, total }
    },

    async heldAlbumKeys(albumKeys) {
      const album = externalIdOf(albumItem.id, PROVIDERS.airmetaAlbum)
      const ids = albumKeys.flatMap((key) => airMetaIdOf(key, 'album') ?? [])
      const held = new Set<string>()
      for (const chunk of chunks([...new Set(ids)])) {
        const rows = await db
          .selectDistinct({ id: album })
          .from(jfMediaFiles)
          .innerJoin(jfMediaItems, eq(jfMediaItems.id, jfMediaFiles.itemId))
          .innerJoin(albumItem, eq(albumItem.id, jfMediaItems.parentId))
          .innerJoin(storages, enabledStorage)
          .where(heldTrack(inArray(album, chunk)))
        for (const row of rows) if (row.id) held.add(airMetaKey('album', row.id))
      }
      return [...held]
    },

    async heldSongKeys(albumKey, songKeys) {
      const id = await albumItemOf(db, albumKey)
      if (!id) return []
      const songs = songKeys.flatMap((key) => airMetaIdOf(key, 'song') ?? [])
      const rows = await db
        .selectDistinct({ id: jfMediaItemExternalIds.externalId })
        .from(jfMediaFiles)
        .innerJoin(jfMediaItems, eq(jfMediaItems.id, jfMediaFiles.itemId))
        .innerJoin(albumItem, eq(albumItem.id, jfMediaItems.parentId))
        .innerJoin(storages, enabledStorage)
        .innerJoin(jfMediaItemExternalIds, eq(jfMediaItemExternalIds.itemId, jfMediaItems.id))
        .where(
          heldTrack(
            and(
              eq(albumItem.id, id),
              inArray(jfMediaItemExternalIds.provider, lookupProviders(PROVIDERS.airmetaSong, songs)),
              inArray(jfMediaItemExternalIds.externalId, idList(songs)),
              isNull(jfMediaItemExternalIds.deletedAt),
            ),
          ),
        )
      return rows.map((row) => airMetaKey('song', row.id))
    },

    async albumGenres() {
      const held = db
        .selectDistinct({ id: albumItem.id })
        .from(jfMediaFiles)
        .innerJoin(jfMediaItems, eq(jfMediaItems.id, jfMediaFiles.itemId))
        .innerJoin(albumItem, eq(albumItem.id, jfMediaItems.parentId))
        .innerJoin(storages, enabledStorage)
        .where(heldTrack(undefined))
      const rows = await db.all<{ genre: unknown }>(
        sql`select distinct "genre"."value" as "genre" from ${jfMediaItems}, json_each(${jfMediaItems.details}, '$.genres') as "genre" where ${jfMediaItems.id} in (${held})`,
      )
      return rows.map((row) => row.genre).filter((genre): genre is string => typeof genre === 'string')
    },

    async recordArtwork(item, result, now, nextCheckAt) {
      const { state, poster } = artworkWrites(db, item, result, now, nextCheckAt)
      if (poster) await db.batch([state, poster])
      else await state
    },

    async albumTrackItems(albumKey) {
      const albumItemId = await albumItemOf(db, albumKey)
      if (!albumItemId) return null
      const rows = await db
        .select({
          id: jfMediaItems.id,
          discNumber: jfMediaItems.parentIndexNumber,
          trackNumber: jfMediaItems.indexNumber,
          title: jfMediaItems.title,
          song: albumSong,
        })
        .from(jfMediaItems)
        .where(and(eq(jfMediaItems.parentId, albumItemId), eq(jfMediaItems.type, 'Audio'), liveItem))
        .orderBy(asc(jfMediaItems.parentIndexNumber), asc(jfMediaItems.indexNumber), asc(jfMediaItems.id))
      const held = new Set<string>()
      for (const chunk of chunks(rows.map((row) => row.id))) {
        const files = await db
          .selectDistinct({ itemId: jfMediaFiles.itemId })
          .from(jfMediaFiles)
          .where(and(inArray(jfMediaFiles.itemId, chunk), isNull(jfMediaFiles.deletedAt)))
        for (const file of files) held.add(file.itemId)
      }
      return {
        albumItemId,
        items: rows.map((row) => ({
          id: row.id,
          discNumber: row.discNumber ?? 1,
          trackNumber: row.trackNumber,
          title: row.title,
          songKey: row.song ? airMetaKey('song', row.song) : null,
          held: held.has(row.id),
        })),
      }
    },

    async alignAlbumTracks(albumItemId, albumId, items) {
      const now = Date.now()
      const prefix = `${albumId}/`
      const positionKey = (item: AlignedTrackItem) =>
        item.trackNumber === null ? null : `${prefix}${item.discNumber}/${item.trackNumber}`
      const byItem = new Map(items.map((item) => [item.id, item]))
      const keys = []
      for (const chunk of chunks([...byItem.keys()])) {
        keys.push(
          ...(await db
            .select({
              id: jfMediaItemExternalIds.id,
              itemId: jfMediaItemExternalIds.itemId,
              externalId: jfMediaItemExternalIds.externalId,
            })
            .from(jfMediaItemExternalIds)
            .where(
              and(
                inArray(jfMediaItemExternalIds.itemId, chunk),
                eq(jfMediaItemExternalIds.provider, PROVIDERS.airmetaAlbumTrack),
                isNull(jfMediaItemExternalIds.deletedAt),
              ),
            )),
        )
      }
      const stale = keys.filter(
        (key) =>
          key.externalId.startsWith(prefix) &&
          TRACK_POSITION.test(key.externalId.slice(prefix.length)) &&
          key.externalId !== positionKey(byItem.get(key.itemId) as AlignedTrackItem),
      )
      const staleIds = new Set(stale.map((key) => key.id))
      const wanted = items.flatMap((item) => {
        const externalId = positionKey(item)
        return externalId && item.songKey === null ? [{ itemId: item.id, externalId }] : []
      })
      const claimed = new Set<string>()
      for (const chunk of chunks(wanted.map((key) => key.externalId))) {
        const rows = await db
          .select({ id: jfMediaItemExternalIds.id, externalId: jfMediaItemExternalIds.externalId })
          .from(jfMediaItemExternalIds)
          .where(
            and(
              eq(jfMediaItemExternalIds.provider, PROVIDERS.airmetaAlbumTrack),
              inArray(jfMediaItemExternalIds.externalId, chunk),
              isNull(jfMediaItemExternalIds.deletedAt),
            ),
          )
        for (const row of rows) if (!staleIds.has(row.id)) claimed.add(row.externalId)
      }
      const changed = items.filter((item) => item.changed)
      const statements: BatchItem<'sqlite'>[] = [
        ...chunks(changed.map((item) => item.id)).map((ids) =>
          db
            .update(jfMediaItems)
            .set({ indexNumber: null })
            .where(and(inArray(jfMediaItems.id, ids), eq(jfMediaItems.parentId, albumItemId))),
        ),
        ...changed.map((item) =>
          db
            .update(jfMediaItems)
            .set({
              parentIndexNumber: item.discNumber,
              indexNumber: item.trackNumber,
              title: item.title,
              sortTitle: makeSortTitle(item.title),
              ...(item.durationMs != null ? { runtimeTicks: item.durationMs * TICKS_PER_MS } : {}),
              updatedAt: now,
            })
            .where(and(eq(jfMediaItems.id, item.id), eq(jfMediaItems.parentId, albumItemId))),
        ),
        ...chunks([...staleIds]).map((ids) =>
          db
            .update(jfMediaItemExternalIds)
            .set({ deletedAt: now, updatedAt: now })
            .where(inArray(jfMediaItemExternalIds.id, ids)),
        ),
        ...wanted
          .filter((key) => !claimed.has(key.externalId))
          .map((key) =>
            db.insert(jfMediaItemExternalIds).values({
              id: generateId(),
              itemId: key.itemId,
              provider: PROVIDERS.airmetaAlbumTrack,
              externalId: key.externalId,
              createdAt: now,
              updatedAt: now,
            }),
          ),
      ]
      const [first, ...rest] = statements
      if (first) await db.batch([first, ...rest])
    },
  }
}
