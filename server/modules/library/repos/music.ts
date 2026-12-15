import { jfMediaFiles, jfMediaItemExternalIds, jfMediaItems, storages } from '@server/db/schema'
import { buildMusicBrainzArtistKey, buildMusicBrainzMediaKey, parseMusicBrainzMediaKey } from '@shared/media-key'
import { generateId, MediaCatalog, makeSortTitle } from '@tftt/airfin-core'
import { and, asc, countDistinct, desc, eq, inArray, isNotNull, isNull, or, type SQL, sql } from 'drizzle-orm'
import type { BatchItem } from 'drizzle-orm/batch'
import { alias } from 'drizzle-orm/sqlite-core'
import type { AlignedTrackItem } from '../domain/album-edition'
import { PROVIDERS } from '../domain/item-keys'
import type { AlbumTrack } from '../domain/music-file'
import type { FileMediaInfo, MusicLibraryAlbumRecord, MusicLibraryRepo, MusicLibraryTrackRow } from '../ports'
import { chunks, type Db, externalIdOf, itemsByExternalIds, liveItem } from './jf'

const albumItem = alias(jfMediaItems, 'album_item')
const artistItem = alias(jfMediaItems, 'artist_item')

const TICKS_PER_MS = 10_000
const TRACK_POSITION = /^\d+\/\d+$/

async function albumItemOf(db: Db, albumKey: string): Promise<string | null> {
  const key = parseMusicBrainzMediaKey(albumKey)
  if (!key || key.resourceType === 'recording') return null
  const provider =
    key.resourceType === 'release-group' ? PROVIDERS.musicbrainzReleaseGroup : PROVIDERS.musicbrainzRelease
  return (await itemsByExternalIds(db, provider, [key.mbid])).get(key.mbid) ?? null
}

async function albums(db: Db, ids: readonly string[]): Promise<Map<string, MusicLibraryAlbumRecord>> {
  const out = new Map<string, MusicLibraryAlbumRecord>()
  for (const chunk of chunks([...new Set(ids)])) {
    const rows = await db
      .select({
        album: jfMediaItems,
        releaseGroup: externalIdOf(jfMediaItems.id, PROVIDERS.musicbrainzReleaseGroup),
        artist: artistItem.title,
        artistMbid: externalIdOf(artistItem.id, PROVIDERS.musicbrainzArtist),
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
        recording: externalIdOf(jfMediaItems.id, PROVIDERS.musicbrainzRecording),
      })
      .from(jfMediaItems)
      .where(and(inArray(jfMediaItems.parentId, chunk), eq(jfMediaItems.type, 'Audio'), liveItem))
      .orderBy(asc(jfMediaItems.parentIndexNumber), asc(jfMediaItems.indexNumber))
    for (const { album, releaseGroup, artist, artistMbid } of rows) {
      if (!releaseGroup) continue
      const details = album.details ?? {}
      out.set(album.id, {
        itemId: album.id,
        albumKey: buildMusicBrainzMediaKey('release-group', releaseGroup),
        title: album.title,
        artist: artist ?? details.creators?.[0] ?? null,
        artistKey: artistMbid ? buildMusicBrainzArtistKey(artistMbid) : null,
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
              recordingKey: track.recording ? buildMusicBrainzMediaKey('recording', track.recording) : null,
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

const standaloneRecording = externalIdOf(jfMediaItems.id, PROVIDERS.standaloneRecording)
const albumRecording = externalIdOf(jfMediaItems.id, PROVIDERS.musicbrainzRecording)
const recordingId = sql<
  string | null
>`case when ${jfMediaItems.parentId} is null then ${standaloneRecording} else ${albumRecording} end`

function heldTrack(filter: SQL | undefined) {
  return and(
    isNull(jfMediaFiles.deletedAt),
    liveItem,
    eq(jfMediaItems.type, 'Audio'),
    isNull(albumItem.deletedAt),
    or(
      isNotNull(externalIdOf(albumItem.id, PROVIDERS.musicbrainzReleaseGroup)),
      and(isNull(jfMediaItems.parentId), isNotNull(standaloneRecording)),
    ),
    filter,
  )
}

function albumGenreIs(genre: string | undefined) {
  return genre
    ? sql`exists (select 1 from json_each(${albumItem.details}, '$.genres') where json_each.value = ${genre})`
    : undefined
}

function idList(ids: readonly string[]) {
  return sql`(select value from json_each(${JSON.stringify(ids)}))`
}

function recordingsIn(recordingKeys: readonly string[] | undefined) {
  if (!recordingKeys) return undefined
  const mbids = recordingKeys.flatMap((key) => {
    const parsed = parseMusicBrainzMediaKey(key)
    return parsed?.resourceType === 'recording' ? [parsed.mbid] : []
  })
  return inArray(recordingId, idList(mbids))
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
      recording: recordingId,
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
    const recordingKey = row.recording ? buildMusicBrainzMediaKey('recording', row.recording) : null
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
      return recordingKey
        ? [
            {
              ...file,
              durationMs: info.durationMs ?? file.durationMs,
              album: null,
              details: { ...row.details, originalAlbum: info.originalAlbum },
              recordingKey,
            },
          ]
        : []
    }
    const album = byId.get(row.albumId)
    return album ? [{ ...file, album, recordingKey }] : []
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

    async listTracks(albumKey, recordingKey) {
      let filter: SQL | undefined
      if (albumKey) {
        const id = await albumItemOf(db, albumKey)
        if (!id) return []
        filter = eq(albumItem.id, id)
      }
      if (recordingKey) filter = and(filter, recordingsIn([recordingKey]))
      return trackFiles(db, filter)
    },

    async pageTracks(input) {
      const filter = and(albumGenreIs(input.genre), recordingsIn(input.recordingKeys))
      const [rows, [{ total } = { total: 0 }]] = await Promise.all([
        trackFiles(db, filter, input),
        heldFrom(db).where(heldTrack(filter)),
      ])
      return { rows, total }
    },

    async pageAlbums(input) {
      const where = heldTrack(albumGenreIs(input.genre))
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
      const releaseGroup = externalIdOf(albumItem.id, PROVIDERS.musicbrainzReleaseGroup)
      const mbids = albumKeys.flatMap((key) => {
        const parsed = parseMusicBrainzMediaKey(key)
        return parsed?.resourceType === 'release-group' ? [parsed.mbid] : []
      })
      const held = new Set<string>()
      for (const chunk of chunks([...new Set(mbids)])) {
        const rows = await db
          .selectDistinct({ mbid: releaseGroup })
          .from(jfMediaFiles)
          .innerJoin(jfMediaItems, eq(jfMediaItems.id, jfMediaFiles.itemId))
          .innerJoin(albumItem, eq(albumItem.id, jfMediaItems.parentId))
          .innerJoin(storages, enabledStorage)
          .where(heldTrack(inArray(releaseGroup, chunk)))
        for (const row of rows) if (row.mbid) held.add(buildMusicBrainzMediaKey('release-group', row.mbid))
      }
      return [...held]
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
      return rows
        .map((row) => row.genre)
        .filter((genre): genre is string => typeof genre === 'string')
        .sort((a, b) => a.localeCompare(b))
    },

    async updateAlbumCover(itemId, coverUrl) {
      await new MediaCatalog(db).refreshItem(itemId, coverUrl ? { details: { posterPath: coverUrl } } : {})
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
          recording: albumRecording,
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
          recordingKey: row.recording ? buildMusicBrainzMediaKey('recording', row.recording) : null,
          held: held.has(row.id),
        })),
      }
    },

    async alignAlbumTracks(albumItemId, releaseGroupMbid, items) {
      const now = Date.now()
      const prefix = `${releaseGroupMbid}/`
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
                eq(jfMediaItemExternalIds.provider, PROVIDERS.musicbrainzAlbumTrack),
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
        return externalId && item.recordingKey === null ? [{ itemId: item.id, externalId }] : []
      })
      const claimed = new Set<string>()
      for (const chunk of chunks(wanted.map((key) => key.externalId))) {
        const rows = await db
          .select({ id: jfMediaItemExternalIds.id, externalId: jfMediaItemExternalIds.externalId })
          .from(jfMediaItemExternalIds)
          .where(
            and(
              eq(jfMediaItemExternalIds.provider, PROVIDERS.musicbrainzAlbumTrack),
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
              provider: PROVIDERS.musicbrainzAlbumTrack,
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
