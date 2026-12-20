import { jfMediaFiles, jfMediaItemExternalIds, jfMediaItems } from '@server/db/schema'
import { airMetaIdOf, airMetaKey, buildMediaKey, parseAirMetaKey, parseMediaKey } from '@shared/media-key'
import { type ItemKey, MediaCatalog } from '@tftt/airfin-core'
import type { MediaItemRow } from '@tftt/airfin-core/schema'
import { and, asc, eq, exists, gt, inArray, isNotNull, isNull, lt, ne, or, sql } from 'drizzle-orm'
import { alias } from 'drizzle-orm/sqlite-core'
import { albumKey, PROVIDERS, platformAlbumKey, platformOfProvider, platformSongKey } from '../domain/item-keys'
import type {
  CardDetails,
  SongAlbum,
  SongIdentified,
  SongIdentity,
  SongInput,
  SongRecord,
  SongSource,
  SongsRepo,
} from '../ports'
import { chunks, type Db, IDS_PER_STATEMENT, itemsByExternalIds, liveItem } from './jf'

const TICKS_PER_MS = 10_000
const songProviders: string[] = [PROVIDERS.airmetaSong, PROVIDERS.airmetaStandaloneSong]
const survivingFile = alias(jfMediaFiles, 'surviving_file')
type ExternalIdRow = { provider: string; externalId: string }

const isPlatformTrack = (id: ExternalIdRow) =>
  id.provider.endsWith('-track') && platformOfProvider(id.provider) !== null
const sourceOf = (id: ExternalIdRow): SongSource => {
  const platform = platformOfProvider(id.provider) as string
  return {
    provider: platform,
    externalId: id.externalId,
    mediaKey: buildMediaKey({ provider: platform, resourceType: 'track', id: id.externalId }),
  }
}

export function createSongsRepo(db: Db): SongsRepo {
  const catalog = new MediaCatalog(db)

  const load = async (
    itemIds: readonly string[],
    via?: string | ReadonlyMap<string, ExternalIdRow>,
  ): Promise<SongRecord[]> => {
    const items = new Map<string, MediaItemRow>()
    for (const chunk of chunks([...new Set(itemIds)])) {
      const rows = await db
        .select()
        .from(jfMediaItems)
        .where(and(inArray(jfMediaItems.id, chunk), eq(jfMediaItems.type, 'Audio'), liveItem))
      for (const row of rows) items.set(row.id, row)
    }
    const parentIds = [...new Set([...items.values()].flatMap((item) => (item.parentId ? [item.parentId] : [])))]
    const parents = new Map<string, MediaItemRow>()
    for (const chunk of chunks(parentIds)) {
      for (const row of await db.select().from(jfMediaItems).where(inArray(jfMediaItems.id, chunk))) {
        parents.set(row.id, row)
      }
    }
    const ids = await externalIds(db, [...items.keys(), ...parentIds])
    const heldSongs = await heldSongsOf(
      db,
      [...ids.values()].flatMap((row) =>
        row.filter((id) => songProviders.includes(id.provider)).map((id) => id.externalId),
      ),
    )

    return itemIds.flatMap((itemId): SongRecord[] => {
      const item = items.get(itemId)
      if (!item) return []
      const own = ids.get(item.id) ?? []
      const song = own.find((id) => songProviders.includes(id.provider))
      const platformTrack =
        (typeof via === 'string' ? own.find((id) => id.provider === `${via}-track`) : via?.get(item.id)) ??
        own.find(isPlatformTrack)
      if (!song && !platformTrack) return []
      const source = platformTrack && isPlatformTrack(platformTrack) ? sourceOf(platformTrack) : null
      const parent = item.parentId ? (parents.get(item.parentId) ?? null) : null
      const parentIds = parent ? (ids.get(parent.id) ?? []) : []
      const airmetaAlbum = parentIds.find((id) => id.provider === PROVIDERS.airmetaAlbum)
      const platformAlbum = source && parentIds.find((id) => id.provider === `${source.provider}-album`)
      const originalAlbum = (item.details as CardDetails).originalAlbum
      const card = {
        ...(originalAlbum ? { originalAlbum } : {}),
        title: item.title,
        artists: item.details.creators ?? [],
        coverUrl: item.details.posterPath ?? parent?.details.posterPath ?? null,
        durationMs: item.runtimeTicks === null ? null : Math.round(item.runtimeTicks / TICKS_PER_MS),
      }
      return [
        {
          id: item.id,
          mediaKey: song ? airMetaKey('song', song.externalId) : (source as SongSource).mediaKey,
          source,
          ...card,
          album:
            parent && airmetaAlbum
              ? toAlbum(parent, 'airmeta', airmetaAlbum.externalId, item)
              : parent && source && platformAlbum
                ? toAlbum(parent, source.provider, platformAlbum.externalId, item)
                : null,
          held: song ? heldSongs.has(song.externalId) : false,
          identity: song
            ? {
                status: 'matched',
                songKey: airMetaKey('song', song.externalId),
                albumKey: airmetaAlbum ? airMetaKey('album', airmetaAlbum.externalId) : null,
              }
            : { status: 'pending', songKey: null, albumKey: null },
        },
      ]
    })
  }

  const holderOf = async (songId: string): Promise<string | null> => {
    for (const provider of songProviders) {
      const itemId = (await itemsByExternalIds(db, provider, [songId])).get(songId)
      if (itemId) return itemId
    }
    return null
  }

  const otherHolderOf = async (songIds: readonly string[], itemId: string): Promise<string | null> => {
    if (songIds.length === 0) return null
    const [row] = await db
      .select({ itemId: jfMediaItems.id })
      .from(jfMediaItemExternalIds)
      .innerJoin(jfMediaItems, eq(jfMediaItems.id, jfMediaItemExternalIds.itemId))
      .where(
        and(
          inArray(jfMediaItemExternalIds.provider, songProviders),
          inArray(jfMediaItemExternalIds.externalId, [...songIds]),
          isNull(jfMediaItemExternalIds.deletedAt),
          ne(jfMediaItems.id, itemId),
          eq(jfMediaItems.type, 'Audio'),
          liveItem,
        ),
      )
      .orderBy(sql`${jfMediaItems.addedAt} is null`, asc(jfMediaItems.id))
      .limit(1)
    return row?.itemId ?? null
  }

  const claimsAirMeta = async (itemId: string): Promise<boolean> => {
    const [row] = await db
      .select({ id: jfMediaItemExternalIds.id })
      .from(jfMediaItemExternalIds)
      .where(
        and(
          eq(jfMediaItemExternalIds.itemId, itemId),
          inArray(jfMediaItemExternalIds.provider, [...songProviders, PROVIDERS.airmetaAlbum]),
          isNull(jfMediaItemExternalIds.deletedAt),
        ),
      )
      .limit(1)
    return Boolean(row)
  }

  const slotTaken = async (parentId: string, itemId: string, disc: number, track: number): Promise<boolean> => {
    const [row] = await db
      .select({ id: jfMediaItems.id })
      .from(jfMediaItems)
      .where(
        and(
          eq(jfMediaItems.parentId, parentId),
          eq(jfMediaItems.type, 'Audio'),
          eq(jfMediaItems.parentIndexNumber, disc),
          eq(jfMediaItems.indexNumber, track),
          ne(jfMediaItems.id, itemId),
          liveItem,
        ),
      )
      .limit(1)
    return Boolean(row)
  }

  const placeUnderAlbum = async (item: MediaItemRow, identity: SongIdentity, now: number): Promise<void> => {
    const albumId = airMetaIdOf(identity.albumKey, 'album')
    if (!albumId) return
    let album = (await itemsByExternalIds(db, PROVIDERS.airmetaAlbum, [albumId])).get(albumId) ?? null
    if (!album) {
      const parent = item.parentId
        ? ((await db.select().from(jfMediaItems).where(eq(jfMediaItems.id, item.parentId)))[0] ?? null)
        : null
      const named =
        parent?.type === 'MusicAlbum'
          ? {
              title: parent.title,
              ...(parent.premiereDate ? { premiereDate: parent.premiereDate } : {}),
              ...(parent.year !== null ? { year: parent.year } : {}),
              details: parent.details,
            }
          : identity.album
            ? { title: identity.album.title, details: { creators: identity.album.artists } }
            : null
      if (!named) return
      album = (await catalog.findOrCreateItem(albumKey(albumId) as ItemKey, { card: named })).id
    }
    if (item.parentId === album) return
    const [target] = await db.select().from(jfMediaItems).where(eq(jfMediaItems.id, album))
    if (!target) return
    const numbered = target.libraryId !== null && item.parentIndexNumber !== null && item.indexNumber !== null
    const keep =
      numbered && !(await slotTaken(target.id, item.id, item.parentIndexNumber as number, item.indexNumber as number))
    await db
      .update(jfMediaItems)
      .set({
        parentId: target.id,
        rootId: target.rootId ?? target.id,
        ...(target.libraryId ? { libraryId: target.libraryId } : {}),
        ...(keep ? {} : { indexNumber: null, parentIndexNumber: null }),
        updatedAt: now,
      })
      .where(eq(jfMediaItems.id, item.id))
  }

  return {
    async record(songs) {
      const itemIds: string[] = []
      for (const song of songs) {
        const songKey = platformSongKey(song.provider, song.externalId) as ItemKey
        const known = await catalog.findItem(songKey)
        if (known && (await claimsAirMeta(known.id))) {
          itemIds.push(known.id)
          continue
        }
        let parentId: string | undefined
        if (song.album) {
          const album = await catalog.findOrCreateItem(
            platformAlbumKey(song.provider, song.album.externalId) as ItemKey,
            {
              card: albumCard(song.album),
            },
          )
          if (song.album.refreshed && !(await claimsAirMeta(album.id)))
            await catalog.refreshItem(album.id, albumCard(song.album))
          parentId = album.id
        }
        const card = {
          title: song.title,
          ...(song.durationMs !== null ? { runtimeTicks: song.durationMs * TICKS_PER_MS } : {}),
          details: {
            creators: song.artists,
            ...(song.originalAlbum ? { originalAlbum: song.originalAlbum } : {}),
            ...(song.coverUrl ? { posterPath: song.coverUrl } : {}),
          },
        }
        const item =
          known ??
          (await catalog.findOrCreateItem(songKey, {
            card,
            parentId,
            ...(song.album?.trackNumber ? { indexNumber: song.album.trackNumber } : {}),
            ...(song.album?.discNumber ? { parentIndexNumber: song.album.discNumber } : {}),
          }))
        if (item.title !== card.title || item.runtimeTicks !== (card.runtimeTicks ?? null)) {
          await catalog.refreshItem(item.id, card)
        }
        itemIds.push(item.id)
      }
      return itemIds
    },

    list: (itemIds, via) => load(itemIds, via),

    async get(itemId) {
      return (await load([itemId]))[0] ?? null
    },

    async findByMediaKey(mediaKey) {
      const song = parseAirMetaKey(mediaKey)
      const parts = parseMediaKey(mediaKey)
      if (song?.kind === 'song') {
        const itemId = await holderOf(song.id)
        return itemId ? ((await load([itemId]))[0] ?? null) : null
      }
      if (song || parts?.resourceType !== 'track') return null
      const alias = { provider: `${parts.provider}-track`, externalId: parts.id }
      const itemId = (await itemsByExternalIds(db, alias.provider, [alias.externalId])).get(alias.externalId)
      return itemId ? ((await load([itemId], new Map([[itemId, alias]])))[0] ?? null) : null
    },

    async listFreshAlbums(provider, externalIds, since) {
      const albums = await itemsByExternalIds(db, `${provider}-album`, externalIds)
      const fresh: SongAlbum[] = []
      for (const chunk of chunks([...albums.entries()])) {
        const rows = await db
          .select()
          .from(jfMediaItems)
          .where(
            and(
              inArray(
                jfMediaItems.id,
                chunk.map(([, itemId]) => itemId),
              ),
              gt(jfMediaItems.refreshedAt, since),
            ),
          )
        for (const row of rows) {
          const externalId = chunk.find(([, itemId]) => itemId === row.id)?.[0]
          if (externalId) fresh.push(toAlbum(row, provider, externalId, null))
        }
      }
      return fresh
    },

    identify,

    async listHeldOnMovedFiles() {
      const rows = await db
        .selectDistinct({ itemId: jfMediaItems.id, songId: jfMediaItemExternalIds.externalId })
        .from(jfMediaItems)
        .innerJoin(jfMediaFiles, and(eq(jfMediaFiles.itemId, jfMediaItems.id), isNull(jfMediaFiles.deletedAt)))
        .innerJoin(
          jfMediaItemExternalIds,
          and(
            eq(jfMediaItemExternalIds.itemId, jfMediaItems.id),
            inArray(jfMediaItemExternalIds.provider, songProviders),
            isNull(jfMediaItemExternalIds.deletedAt),
          ),
        )
        .where(
          and(
            eq(jfMediaItems.type, 'Audio'),
            liveItem,
            isNotNull(jfMediaItems.addedAt),
            lt(jfMediaFiles.createdAt, jfMediaItems.createdAt),
          ),
        )
        .orderBy(asc(jfMediaItems.id), asc(jfMediaItemExternalIds.createdAt))
      const seen = new Set<string>()
      return rows.filter((row) => !seen.has(row.itemId) && seen.add(row.itemId))
    },

    async listUnheldOf(songIds) {
      const unheld = new Set<string>()
      for (const chunk of chunks([...new Set(songIds)])) {
        const rows = await db
          .select({ itemId: jfMediaItems.id })
          .from(jfMediaItemExternalIds)
          .innerJoin(jfMediaItems, eq(jfMediaItems.id, jfMediaItemExternalIds.itemId))
          .where(
            and(
              inArray(jfMediaItemExternalIds.provider, songProviders),
              inArray(jfMediaItemExternalIds.externalId, chunk),
              isNull(jfMediaItemExternalIds.deletedAt),
              eq(jfMediaItems.type, 'Audio'),
              liveItem,
              isNull(jfMediaItems.addedAt),
            ),
          )
          .orderBy(asc(jfMediaItems.id))
        for (const row of rows) unheld.add(row.itemId)
      }
      return [...unheld]
    },
  }

  async function identify(itemId: string, identity: SongIdentity, now: number): Promise<SongIdentified> {
    const songId = airMetaIdOf(identity.songKey, 'song')
    if (!songId) throw new Error(`${identity.songKey} is not an AirMeta song.`)
    const [item] = await db
      .select()
      .from(jfMediaItems)
      .where(and(eq(jfMediaItems.id, itemId), eq(jfMediaItems.type, 'Audio'), liveItem))
    if (!item) return { itemId: (await holderOf(songId)) ?? itemId, mergedFrom: null }
    const own = (await externalIds(db, [item.id])).get(item.id) ?? []
    const claimed = own.find((id) => songProviders.includes(id.provider))
    const aliases = identity.songAliases ?? []
    if (claimed && claimed.externalId !== songId && !aliases.includes(claimed.externalId))
      return { itemId, mergedFrom: null }

    // [spec: library/join-moved-songs]
    const holder = await otherHolderOf(
      item.addedAt !== null && claimed?.externalId === songId ? aliases : [songId, ...aliases],
      itemId,
    )
    if (holder) {
      const filesAtSamePath = db
        .select({ id: survivingFile.id })
        .from(survivingFile)
        .where(
          and(
            eq(survivingFile.itemId, holder),
            eq(survivingFile.storageId, jfMediaFiles.storageId),
            eq(survivingFile.remotePath, jfMediaFiles.remotePath),
            isNull(survivingFile.deletedAt),
          ),
        )
      const heldFiles = db
        .select({ id: jfMediaFiles.id })
        .from(jfMediaFiles)
        .where(and(eq(jfMediaFiles.itemId, holder), isNull(jfMediaFiles.deletedAt)))
      await db.batch([
        db
          .update(jfMediaItemExternalIds)
          .set({ itemId: holder, updatedAt: now })
          .where(and(eq(jfMediaItemExternalIds.itemId, itemId), isNull(jfMediaItemExternalIds.deletedAt))),
        db
          .update(jfMediaFiles)
          .set({ itemId: holder, deletedAt: now, updatedAt: now })
          .where(and(eq(jfMediaFiles.itemId, itemId), isNull(jfMediaFiles.deletedAt), exists(filesAtSamePath))),
        db.update(jfMediaFiles).set({ itemId: holder, updatedAt: now }).where(eq(jfMediaFiles.itemId, itemId)),
        db
          .update(jfMediaItems)
          .set({
            addedAt: sql`coalesce(${jfMediaItems.addedAt}, ${item.addedAt ?? now})`,
            libraryId: sql`coalesce(${jfMediaItems.libraryId}, ${item.libraryId})`,
            updatedAt: now,
          })
          .where(
            and(
              eq(jfMediaItems.id, holder),
              liveItem,
              or(isNull(jfMediaItems.addedAt), isNull(jfMediaItems.libraryId)),
              exists(heldFiles),
            ),
          ),
        db.update(jfMediaItems).set({ deletedAt: now, updatedAt: now }).where(eq(jfMediaItems.id, itemId)),
      ])
      return { itemId: holder, mergedFrom: itemId }
    }
    if (!own.some((id) => songProviders.includes(id.provider) && id.externalId === songId)) {
      await db
        .insert(jfMediaItemExternalIds)
        .values({
          id: crypto.randomUUID(),
          itemId,
          provider: PROVIDERS.airmetaSong,
          externalId: songId,
          createdAt: now,
          updatedAt: now,
        })
        .onConflictDoNothing()
      const raced = await holderOf(songId)
      if (raced && raced !== itemId) return identify(itemId, identity, now)
    }
    if (!own.some((id) => id.provider === PROVIDERS.airmetaStandaloneSong)) await placeUnderAlbum(item, identity, now)
    return { itemId, mergedFrom: null }
  }
}

function albumCard(album: NonNullable<SongInput['album']>) {
  return {
    title: album.title,
    ...(album.releaseDate && /^\d{4}-\d{2}-\d{2}$/.test(album.releaseDate) ? { premiereDate: album.releaseDate } : {}),
    details: {
      creators: album.artists,
      ...(album.coverUrl ? { posterPath: album.coverUrl } : {}),
    },
  }
}

function toAlbum(album: MediaItemRow, provider: string, externalId: string, track: MediaItemRow | null): SongAlbum {
  return {
    id: album.id,
    provider,
    externalId,
    title: album.title,
    artists: album.details.creators ?? [],
    releaseDate: album.premiereDate ?? (album.year ? String(album.year) : null),
    coverUrl: album.details.posterPath ?? null,
    discNumber: track?.parentIndexNumber ?? null,
    trackNumber: track?.indexNumber ?? null,
    refreshedAt: album.refreshedAt,
  }
}

async function externalIds(
  db: Db,
  itemIds: readonly string[],
): Promise<Map<string, Array<{ provider: string; externalId: string }>>> {
  const out = new Map<string, Array<{ provider: string; externalId: string }>>()
  for (const chunk of chunks([...new Set(itemIds)], IDS_PER_STATEMENT)) {
    const rows = await db
      .select({
        itemId: jfMediaItemExternalIds.itemId,
        provider: jfMediaItemExternalIds.provider,
        externalId: jfMediaItemExternalIds.externalId,
      })
      .from(jfMediaItemExternalIds)
      .where(and(inArray(jfMediaItemExternalIds.itemId, chunk), isNull(jfMediaItemExternalIds.deletedAt)))
      .orderBy(asc(jfMediaItemExternalIds.createdAt))
    for (const row of rows) out.set(row.itemId, [...(out.get(row.itemId) ?? []), row])
  }
  return out
}

async function heldSongsOf(db: Db, songIds: readonly string[]): Promise<Map<string, string>> {
  const held = new Map<string, string>()
  for (const chunk of chunks([...new Set(songIds)])) {
    const rows = await db
      .select({ externalId: jfMediaItemExternalIds.externalId, itemId: jfMediaItems.id })
      .from(jfMediaItemExternalIds)
      .innerJoin(jfMediaItems, eq(jfMediaItems.id, jfMediaItemExternalIds.itemId))
      .where(
        and(
          inArray(jfMediaItemExternalIds.provider, songProviders),
          inArray(jfMediaItemExternalIds.externalId, chunk),
          isNull(jfMediaItemExternalIds.deletedAt),
          liveItem,
          isNotNull(jfMediaItems.addedAt),
        ),
      )
      .orderBy(sql`${jfMediaItemExternalIds.provider} = ${PROVIDERS.airmetaSong} DESC`, asc(jfMediaItems.id))
    for (const row of rows) {
      if (!held.has(row.externalId)) held.set(row.externalId, row.itemId)
    }
  }
  return held
}
