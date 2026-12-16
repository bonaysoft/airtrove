import { jfMediaItemExternalIds, jfMediaItems, songIdentities } from '@server/db/schema'
import { generateUuidV7 } from '@server/kernel/domain/uuidv7'
import { airMetaIdOf, airMetaKey, buildMediaKey, parseAirMetaKey, parseMediaKey } from '@shared/media-key'
import { type ItemKey, type JellyfinDatabase, MediaCatalog } from '@tftt/airfin-core'
import type { MediaItemRow } from '@tftt/airfin-core/schema'
import { and, asc, eq, gt, inArray, isNotNull, isNull, sql } from 'drizzle-orm'
import { PROVIDERS, platformAlbumKey, platformOfProvider, platformSongKey } from '../domain/item-keys'
import type { SongAlbum, SongInput, SongRecord, SongsRepo } from '../ports'
import { chunks, type Db, IDS_PER_STATEMENT, itemsByExternalIds, liveItem } from './jf'

const TICKS_PER_MS = 10_000
const songProviders: string[] = [PROVIDERS.airmetaSong, PROVIDERS.airmetaStandaloneSong]
const liveMatch = isNull(songIdentities.deletedAt)

export function createSongsRepo(db: Db): SongsRepo {
  const catalog = new MediaCatalog(db)

  const load = async (itemIds: readonly string[]): Promise<SongRecord[]> => {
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
    const matches = await identitiesOf(db, [...items.keys()])
    const matchedSongs = [...matches.values()].flatMap((match) => {
      const id = match.songKey ? airMetaIdOf(match.songKey, 'song') : null
      return id ? [id] : []
    })
    const heldSongs = await heldSongsOf(db, [
      ...matchedSongs,
      ...[...ids.values()].flatMap((row) =>
        row.filter((id) => songProviders.includes(id.provider)).map((id) => id.externalId),
      ),
    ])

    return itemIds.flatMap((itemId): SongRecord[] => {
      const item = items.get(itemId)
      if (!item) return []
      const own = ids.get(item.id) ?? []
      const parent = item.parentId ? (parents.get(item.parentId) ?? null) : null
      const parentIds = parent ? (ids.get(parent.id) ?? []) : []
      const service = own.find((id) => platformOfProvider(id.provider))
      const song = own.find((id) => songProviders.includes(id.provider))
      const card = {
        title: item.title,
        artists: item.details.creators ?? [],
        coverUrl: item.details.posterPath ?? parent?.details.posterPath ?? null,
        durationMs: item.runtimeTicks === null ? null : Math.round(item.runtimeTicks / TICKS_PER_MS),
      }
      if (service) {
        const platform = platformOfProvider(service.provider) as string
        const albumId = parentIds.find((id) => id.provider === `${platform}-album`)
        const match = matches.get(item.id)
        const songId = match?.songKey ? airMetaIdOf(match.songKey, 'song') : null
        return [
          {
            id: item.id,
            provider: platform,
            externalId: service.externalId,
            mediaKey: buildMediaKey({ provider: platform, resourceType: 'track', id: service.externalId }),
            ...card,
            album: parent && albumId ? toAlbum(parent, platform, albumId.externalId, item) : null,
            held: songId ? heldSongs.has(songId) : false,
            identity: match
              ? { status: 'matched', songKey: match.songKey, albumKey: match.albumKey }
              : { status: 'pending', songKey: null, albumKey: null },
          },
        ]
      }
      if (!song) return []
      const album = parentIds.find((id) => id.provider === PROVIDERS.airmetaAlbum)
      const songKey = airMetaKey('song', song.externalId)
      const albumKey = album ? airMetaKey('album', album.externalId) : null
      return [
        {
          id: item.id,
          provider: 'airmeta',
          externalId: song.externalId,
          mediaKey: songKey,
          ...card,
          album: parent && album ? toAlbum(parent, 'airmeta', album.externalId, item) : null,
          held: heldSongs.has(song.externalId),
          identity: { status: 'matched', songKey, albumKey },
        },
      ]
    })
  }

  return {
    async record(songs) {
      const itemIds: string[] = []
      for (const song of songs) {
        let parentId: string | undefined
        if (song.album) {
          const album = await catalog.findOrCreateItem(
            platformAlbumKey(song.provider, song.album.externalId) as ItemKey,
            {
              card: albumCard(song.album),
            },
          )
          if (song.album.refreshed) await catalog.refreshItem(album.id, albumCard(song.album))
          parentId = album.id
        }
        const card = {
          title: song.title,
          ...(song.durationMs !== null ? { runtimeTicks: song.durationMs * TICKS_PER_MS } : {}),
          details: {
            creators: song.artists,
            ...(song.coverUrl ? { posterPath: song.coverUrl } : {}),
          },
        }
        const item = await catalog.findOrCreateItem(platformSongKey(song.provider, song.externalId) as ItemKey, {
          card,
          parentId,
          ...(song.album?.trackNumber ? { indexNumber: song.album.trackNumber } : {}),
          ...(song.album?.discNumber ? { parentIndexNumber: song.album.discNumber } : {}),
        })
        if (item.title !== card.title || item.runtimeTicks !== (card.runtimeTicks ?? null)) {
          await catalog.refreshItem(item.id, card)
        }
        itemIds.push(item.id)
      }
      return itemIds
    },

    list: load,

    async get(itemId) {
      return (await load([itemId]))[0] ?? null
    },

    async findByMediaKey(mediaKey) {
      const song = parseAirMetaKey(mediaKey)
      const parts = parseMediaKey(mediaKey)
      const key =
        song?.kind === 'song'
          ? { provider: PROVIDERS.airmetaSong, id: song.id }
          : !song && parts?.resourceType === 'track'
            ? { provider: `${parts.provider}-track`, id: parts.id }
            : null
      if (!key) return null
      let itemId = (await itemsByExternalIds(db, key.provider, [key.id])).get(key.id)
      if (!itemId && key.provider === PROVIDERS.airmetaSong)
        itemId = (await itemsByExternalIds(db, PROVIDERS.airmetaStandaloneSong, [key.id])).get(key.id)
      return itemId ? ((await load([itemId]))[0] ?? null) : null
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

    async identify(itemId, identity, now) {
      const values = {
        ...identity,
        updatedAt: now,
      }
      await db
        .insert(songIdentities)
        .values({ id: generateUuidV7(now), itemId, ...values, createdAt: now })
        .onConflictDoUpdate({
          target: songIdentities.itemId,
          targetWhere: sql`${songIdentities.deletedAt} IS NULL`,
          set: values,
        })
    },
  }
}

export function createPlaylistItemResolver(db: JellyfinDatabase) {
  return async (itemIds: readonly string[]): Promise<ReadonlyMap<string, string>> => {
    const identities = await identitiesOf(db, [...new Set(itemIds)])
    const songs = [...identities.values()].flatMap(({ itemId, songKey }) => {
      const songId = airMetaIdOf(songKey, 'song')
      return songId ? [{ itemId, songId }] : []
    })
    const held = await heldSongsOf(
      db,
      songs.map(({ songId }) => songId),
    )
    const resolved = new Map<string, string>()
    for (const { itemId, songId } of songs) {
      const libraryItemId = held.get(songId)
      if (libraryItemId !== undefined) resolved.set(itemId, libraryItemId)
    }
    return resolved
  }
}

async function identitiesOf(db: JellyfinDatabase, itemIds: readonly string[]) {
  const identities = new Map<string, typeof songIdentities.$inferSelect>()
  for (const chunk of chunks(itemIds)) {
    const rows = await db
      .select()
      .from(songIdentities)
      .where(and(inArray(songIdentities.itemId, chunk), liveMatch))
    for (const row of rows) identities.set(row.itemId, row)
  }
  return identities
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

async function heldSongsOf(db: JellyfinDatabase, songIds: readonly string[]): Promise<Map<string, string>> {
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
