import { jfMediaItemExternalIds, jfMediaItems, songMatches } from '@server/db/schema'
import { generateUuidV7 } from '@server/kernel/domain/uuidv7'
import { buildMediaKey, buildMusicBrainzMediaKey, parseMediaKey, parseMusicBrainzMediaKey } from '@shared/media-key'
import { type ItemKey, MediaCatalog } from '@tftt/airfin-core'
import type { MediaItemRow } from '@tftt/airfin-core/schema'
import { and, asc, eq, gt, inArray, isNotNull, isNull } from 'drizzle-orm'
import { PROVIDERS, platformOfProvider, songAlbumKey, songKey } from '../domain/item-keys'
import type { SongAlbum, SongInput, SongRecord, SongsRepo } from '../ports'
import { chunks, type Db, IDS_PER_STATEMENT, itemsByExternalIds, liveItem } from './jf'

const TICKS_PER_MS = 10_000
const recordingProviders: string[] = [PROVIDERS.musicbrainzRecording, PROVIDERS.standaloneRecording]
const liveMatch = isNull(songMatches.deletedAt)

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
    const matches = new Map<string, typeof songMatches.$inferSelect>()
    for (const chunk of chunks([...items.keys()])) {
      for (const row of await db
        .select()
        .from(songMatches)
        .where(and(inArray(songMatches.itemId, chunk), liveMatch))) {
        matches.set(row.itemId, row)
      }
    }
    const matchedRecordings = [...matches.values()].flatMap((match) => {
      const mbid = match.recordingKey ? parseMusicBrainzMediaKey(match.recordingKey)?.mbid : undefined
      return mbid ? [mbid] : []
    })
    const heldRecordings = await heldRecordingsOf(db, [
      ...matchedRecordings,
      ...[...ids.values()].flatMap((row) =>
        row.filter((id) => recordingProviders.includes(id.provider)).map((id) => id.externalId),
      ),
    ])

    return itemIds.flatMap((itemId): SongRecord[] => {
      const item = items.get(itemId)
      if (!item) return []
      const own = ids.get(item.id) ?? []
      const parent = item.parentId ? (parents.get(item.parentId) ?? null) : null
      const parentIds = parent ? (ids.get(parent.id) ?? []) : []
      const service = own.find((id) => platformOfProvider(id.provider))
      const recording = own.find((id) => recordingProviders.includes(id.provider))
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
        const recordingMbid = match?.recordingKey ? parseMusicBrainzMediaKey(match.recordingKey)?.mbid : undefined
        return [
          {
            id: item.id,
            provider: platform,
            externalId: service.externalId,
            mediaKey: buildMediaKey({ provider: platform, resourceType: 'track', id: service.externalId }),
            ...card,
            album: parent && albumId ? toAlbum(parent, platform, albumId.externalId, item) : null,
            held: recordingMbid ? heldRecordings.has(recordingMbid) : false,
            musicbrainz: match
              ? match.recordingKey && match.albumKey
                ? { status: 'matched', recordingKey: match.recordingKey, albumKey: match.albumKey }
                : { status: 'not_found', recordingKey: null, albumKey: null }
              : { status: 'pending', recordingKey: null, albumKey: null },
          },
        ]
      }
      if (!recording) return []
      const releaseGroup = parentIds.find((id) => id.provider === PROVIDERS.musicbrainzReleaseGroup)
      const recordingKey = buildMusicBrainzMediaKey('recording', recording.externalId)
      const albumKey = releaseGroup ? buildMusicBrainzMediaKey('release-group', releaseGroup.externalId) : null
      return [
        {
          id: item.id,
          provider: 'musicbrainz',
          externalId: recording.externalId,
          mediaKey: recordingKey,
          ...card,
          album: parent && releaseGroup ? toAlbum(parent, 'musicbrainz', releaseGroup.externalId, item) : null,
          held: heldRecordings.has(recording.externalId),
          musicbrainz: { status: 'matched', recordingKey, albumKey },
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
          const album = await catalog.findOrCreateItem(songAlbumKey(song.provider, song.album.externalId) as ItemKey, {
            card: albumCard(song.album),
          })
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
        const item = await catalog.findOrCreateItem(songKey(song.provider, song.externalId) as ItemKey, {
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
      const parts = parseMediaKey(mediaKey)
      if (!parts) return null
      const key =
        parts.provider === 'musicbrainz' && parts.resourceType === 'recording'
          ? { provider: PROVIDERS.musicbrainzRecording, id: parts.id }
          : parts.resourceType === 'track'
            ? { provider: `${parts.provider}-track`, id: parts.id }
            : null
      if (!key) return null
      let itemId = (await itemsByExternalIds(db, key.provider, [key.id])).get(key.id)
      if (!itemId && key.provider === PROVIDERS.musicbrainzRecording)
        itemId = (await itemsByExternalIds(db, PROVIDERS.standaloneRecording, [key.id])).get(key.id)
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

    async setMatch(itemId, match, now) {
      const values = {
        recordingKey: match.recordingKey,
        albumKey: match.albumKey,
        checkedAt: match.checkedAt,
        updatedAt: now,
      }
      const [existing] = await db
        .update(songMatches)
        .set(values)
        .where(and(eq(songMatches.itemId, itemId), liveMatch))
        .returning({ id: songMatches.id })
      if (!existing) {
        await db.insert(songMatches).values({ id: generateUuidV7(now), itemId, ...values, createdAt: now })
      }
    },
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

async function heldRecordingsOf(db: Db, mbids: readonly string[]): Promise<Set<string>> {
  const held = new Set<string>()
  for (const chunk of chunks([...new Set(mbids)])) {
    const rows = await db
      .select({ externalId: jfMediaItemExternalIds.externalId })
      .from(jfMediaItemExternalIds)
      .innerJoin(jfMediaItems, eq(jfMediaItems.id, jfMediaItemExternalIds.itemId))
      .where(
        and(
          inArray(jfMediaItemExternalIds.provider, recordingProviders),
          inArray(jfMediaItemExternalIds.externalId, chunk),
          isNull(jfMediaItemExternalIds.deletedAt),
          liveItem,
          isNotNull(jfMediaItems.addedAt),
        ),
      )
    for (const row of rows) held.add(row.externalId)
  }
  return held
}
