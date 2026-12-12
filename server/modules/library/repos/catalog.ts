import { jfLibraries, jfMediaFiles, jfMediaItemExternalIds, jfMediaItems } from '@server/db/schema'
import { type ItemKey, MediaCatalog, normalizeMatchName } from '@tftt/airfin-core'
import type { MediaInfo, MediaItemRow } from '@tftt/airfin-core/schema'
import { and, eq, inArray, isNull } from 'drizzle-orm'
import {
  bookKey,
  type CatalogItemType,
  type CatalogKey,
  catalogKeyOf,
  type ExternalId,
  mediaKeyOfIds,
  PROVIDERS,
} from '../domain/item-keys'
import type {
  CatalogItemView,
  CatalogNode,
  FileMediaInfo,
  FilePlacement,
  LibraryCatalog,
  LibraryCollection,
  LibraryFileRecord,
} from '../ports'
import { chunks, type Db, externalIdOf, itemsByExternalIds, liveItem } from './jf'
import { createMediaFileRevisions } from './media-file-revisions'
import { createScanIndex } from './scan-index'

export const LIBRARIES: Record<LibraryCollection, { id: string; name: string }> = {
  movies: { id: '6a1f0c2e9b7d4e3a8c5f1b0d2e4a6c81', name: '电影' },
  tvshows: { id: '3d8b5e1a7c9f4b2d6e0a8c1f5b3d7e92', name: '剧集' },
  music: { id: '8c2e4f6a1b3d4c5e9f7a0b2c4d6e8f13', name: '音乐' },
  books: { id: '5b7d9f1a3c5e4d6f8a0b2c4e6f8a1b24', name: '图书' },
}
const LIBRARY_STORAGE_ID = 'library'

export function createLibraryCatalog(db: Db): LibraryCatalog & { catalog: MediaCatalog } {
  const catalog = new MediaCatalog(db)
  let librariesReady: Promise<void> | null = null

  const ensureLibraries = () => {
    librariesReady ??= (async () => {
      const now = Date.now()
      await db
        .insert(jfLibraries)
        .values(
          (Object.keys(LIBRARIES) as LibraryCollection[]).map((collectionType) => ({
            ...LIBRARIES[collectionType],
            collectionType,
            storageId: LIBRARY_STORAGE_ID,
            createdAt: now,
            updatedAt: now,
          })),
        )
        .onConflictDoNothing()
    })().catch((error: unknown) => {
      librariesReady = null
      throw error
    })
    return librariesReady
  }

  const ensure = async (node: CatalogNode, libraryId: string, parent: MediaItemRow | null) => {
    const numbered = node.key.type === 'Season' || node.key.type === 'Episode'
    let indexNumber = node.indexNumber
    let key = node.key as ItemKey
    if (key.type === 'Audio' && key.provider === PROVIDERS.musicbrainzAlbumTrack && parent) {
      const recording = node.externalIds?.find((id) => id.provider === PROVIDERS.musicbrainzRecording)
      if (recording) {
        const existing = await catalog.findItem({ type: 'Audio', ...recording })
        if (existing?.parentId === parent.id) return existing
        if (indexNumber != null && node.parentIndexNumber != null) {
          const [slot] = await db
            .select({ item: jfMediaItems, recording: externalIdOf(jfMediaItems.id, PROVIDERS.musicbrainzRecording) })
            .from(jfMediaItems)
            .where(
              and(
                liveItem,
                eq(jfMediaItems.type, 'Audio'),
                eq(jfMediaItems.parentId, parent.id),
                eq(jfMediaItems.parentIndexNumber, node.parentIndexNumber),
                eq(jfMediaItems.indexNumber, indexNumber),
              ),
            )
            .limit(1)
          if (slot) {
            if (
              !slot.recording &&
              node.card &&
              normalizeMatchName(slot.item.title) === normalizeMatchName(node.card.title)
            )
              return slot.item
            indexNumber = undefined
          }
        }
        key = { ...key, externalId: `${parent.id}/recording/${recording.externalId}` }
      }
    }
    const item = await catalog.findOrCreateItem(key, {
      card: node.card,
      libraryId,
      parentId: numbered ? undefined : parent?.id,
      indexNumber,
      parentIndexNumber: node.parentIndexNumber,
      externalIds: node.externalIds,
    })
    if (node.card && node.fresh && item.refreshedAt === null) {
      await db.update(jfMediaItems).set({ refreshedAt: item.createdAt }).where(eq(jfMediaItems.id, item.id))
      return { ...item, refreshedAt: item.createdAt }
    }
    return item
  }

  const place = async (placement: Omit<FilePlacement, 'mediaInfo'>): Promise<MediaItemRow[]> => {
    await ensureLibraries()
    const libraryId = LIBRARIES[placement.collection].id
    const placed: MediaItemRow[] = []
    for (const node of placement.items) placed.push(await ensure(node, libraryId, placed.at(-1) ?? null))
    if (placed.length === 0) throw new Error('A placement needs an item.')
    for (const sibling of placement.siblings ?? []) await ensure(sibling, libraryId, placed.at(-2) ?? null)
    return placed
  }

  const getFile = async (fileId: string): Promise<LibraryFileRecord | null> => {
    const [row] = await db
      .select({ file: jfMediaFiles, itemType: jfMediaItems.type })
      .from(jfMediaFiles)
      .innerJoin(jfMediaItems, eq(jfMediaItems.id, jfMediaFiles.itemId))
      .where(and(eq(jfMediaFiles.id, fileId), isNull(jfMediaFiles.deletedAt), liveItem))
      .limit(1)
    return row ? toFileRecord(row.file, row.itemType) : null
  }

  const isHeld = async (item: Pick<MediaItemRow, 'id'>): Promise<boolean> => {
    const [file] = await db
      .select({ id: jfMediaFiles.id })
      .from(jfMediaFiles)
      .where(and(eq(jfMediaFiles.itemId, item.id), isNull(jfMediaFiles.deletedAt)))
      .limit(1)
    if (file) return true
    const children = await db
      .select({ id: jfMediaItems.id })
      .from(jfMediaItems)
      .where(and(eq(jfMediaItems.parentId, item.id), liveItem))
    if (children.length === 0) return false
    for (const child of children) if (!(await isHeld(child))) return false
    return true
  }

  return {
    catalog,
    scanIndex: createScanIndex(db),
    ...createMediaFileRevisions(db),

    describe: async (placement) => (await place(placement)).map((item) => item.id),

    async file(placement, object) {
      const target = placement.items.at(-1)?.key
      if (target?.type === 'Audio' && target.provider === PROVIDERS.standaloneRecording) {
        const [bound] = await db
          .select({ file: jfMediaFiles, parent: jfMediaItems.parentId })
          .from(jfMediaFiles)
          .innerJoin(jfMediaItems, eq(jfMediaItems.id, jfMediaFiles.itemId))
          .where(
            and(
              eq(jfMediaFiles.storageId, object.storageId),
              eq(jfMediaFiles.remoteId, object.key),
              isNull(jfMediaFiles.deletedAt),
              liveItem,
            ),
          )
          .limit(1)
        if (bound?.parent) throw new Error('A standalone recording cannot replace an album track.')
      }
      const holder = (await place(placement)).at(-1) as MediaItemRow
      const row = await catalog.addFile(holder.id, {
        storageId: object.storageId,
        remoteId: object.key,
        path: object.path,
        name: object.name,
        size: object.sizeBytes,
        mediaInfo: placement.mediaInfo as MediaInfo | undefined,
      })
      return toFileRecord(row, holder.type)
    },

    async fileSubtitle(object) {
      await ensureLibraries()
      const [library] = await db.select().from(jfLibraries).where(eq(jfLibraries.id, LIBRARIES.movies.id))
      await catalog.upsertFile(library, {
        storageId: object.storageId,
        remoteId: object.key,
        path: object.path,
        name: object.name,
        size: object.sizeBytes,
      })
    },

    async removeFile(fileId) {
      const file = await getFile(fileId)
      if (!file) return null
      await catalog.removeFile(file.storageId, { remoteId: file.key })
      return file
    },

    getFile,

    async filedPaths(storageId, paths) {
      const filed = new Set<string>()
      for (const chunk of chunks([...new Set(paths)])) {
        const rows = await db
          .select({ path: jfMediaFiles.remotePath })
          .from(jfMediaFiles)
          .where(
            and(
              eq(jfMediaFiles.storageId, storageId),
              inArray(jfMediaFiles.remotePath, chunk),
              isNull(jfMediaFiles.deletedAt),
            ),
          )
        for (const row of rows) filed.add(row.path)
      }
      return filed
    },

    async filesOf(storageId) {
      const rows = await db
        .select({ file: jfMediaFiles, itemType: jfMediaItems.type })
        .from(jfMediaFiles)
        .innerJoin(jfMediaItems, eq(jfMediaItems.id, jfMediaFiles.itemId))
        .where(and(eq(jfMediaFiles.storageId, storageId), isNull(jfMediaFiles.deletedAt), liveItem))
      return rows.map((row) => toFileRecord(row.file, row.itemType))
    },

    async markFileSeen(storageId, key, seenAt) {
      await db
        .update(jfMediaFiles)
        .set({ updatedAt: seenAt })
        .where(
          and(eq(jfMediaFiles.storageId, storageId), eq(jfMediaFiles.remoteId, key), isNull(jfMediaFiles.deletedAt)),
        )
    },

    async holds(keys) {
      const held: boolean[] = []
      for (const key of keys) {
        const item = await catalog.findItem(key as ItemKey)
        held.push(item ? await isHeld(item) : false)
      }
      return held
    },

    async knows(key) {
      return (await catalog.findItem(key as ItemKey)) !== null
    },

    async find(key) {
      return (await catalog.findItem(key as ItemKey))?.id ?? null
    },

    async refreshCard(key: CatalogKey, card) {
      const item = await catalog.findItem(key as ItemKey)
      if (!item) return false
      await catalog.refreshItem(item.id, card)
      return true
    },

    views: (ids) => itemViews(db, ids),

    itemsByExternalIds: (provider, externalIds) => itemsByExternalIds(db, provider, externalIds),

    async addExternalIds(itemId, ids) {
      const now = Date.now()
      for (const id of ids) {
        await db
          .insert(jfMediaItemExternalIds)
          .values({ id: crypto.randomUUID(), itemId, ...id, createdAt: now, updatedAt: now })
          .onConflictDoNothing()
      }
    },

    async itemIdsOf(mediaKeys) {
      const keys = mediaKeys.flatMap((mediaKey) => {
        const key = catalogKeyOf(mediaKey)
        if (!key || key.type === 'Season' || key.type === 'Episode') return []
        const named = key
        const audiobook = key.type === 'Book' ? bookKey(mediaKey, 'audiobook') : null
        return [{ mediaKey, key: named }, ...(audiobook?.type === 'AudioBook' ? [{ mediaKey, key: audiobook }] : [])]
      })
      const byProvider = new Map<string, string[]>()
      for (const { key } of keys) {
        byProvider.set(key.provider, [...(byProvider.get(key.provider) ?? []), key.externalId])
      }
      const found = new Map<string, Map<string, string>>()
      for (const [provider, externalIds] of byProvider)
        found.set(provider, await itemsByExternalIds(db, provider, externalIds))
      const series = new Map<string, string>()
      const ids = new Map<string, string[]>()
      for (const { mediaKey, key } of keys) {
        const itemId = found.get(key.provider)?.get(key.externalId)
        if (!itemId) continue
        if (key.type === 'Series') series.set(itemId, mediaKey)
        else ids.set(mediaKey, [...(ids.get(mediaKey) ?? []), itemId])
      }
      for (const chunk of chunks([...series.keys()])) {
        const seasons = await db
          .select({ id: jfMediaItems.id, parentId: jfMediaItems.parentId })
          .from(jfMediaItems)
          .where(and(inArray(jfMediaItems.parentId, chunk), eq(jfMediaItems.type, 'Season'), liveItem))
        for (const season of seasons) {
          const mediaKey = season.parentId ? series.get(season.parentId) : undefined
          if (mediaKey) ids.set(mediaKey, [...(ids.get(mediaKey) ?? []), season.id])
        }
      }
      return ids
    },

    async holdsItems(ids) {
      const held: boolean[] = []
      for (const id of ids) held.push(await isHeld({ id }))
      return held
    },
  }
}

async function itemViews(db: Db, ids: readonly string[]): Promise<Map<string, CatalogItemView>> {
  const items = await itemsById(db, ids)
  const seriesIds = [...items.values()].flatMap((item) =>
    item.type === 'Season' && item.parentId ? [item.parentId] : [],
  )
  const series = await itemsById(db, seriesIds)
  const externalIds = await externalIdsOf(db, [...items.keys(), ...series.keys()])
  const views = new Map<string, CatalogItemView>()
  for (const item of items.values()) {
    const show = item.type === 'Season' && item.parentId ? series.get(item.parentId) : undefined
    const top = show ?? item
    const details = item.details ?? {}
    const poster = details.posterPath ?? show?.details?.posterPath ?? null
    views.set(item.id, {
      id: item.id,
      type: item.type as CatalogItemType,
      mediaKey: mediaKeyOfIds(top.type as CatalogItemType, externalIds.get(top.id) ?? []),
      seasonNumber: item.type === 'Season' ? item.indexNumber : null,
      title: top.title,
      year: item.year !== null ? String(item.year) : top.year !== null ? String(top.year) : null,
      imageUrl: poster ? imageUrl(poster) : null,
      creators: details.creators ?? [],
    })
  }
  return views
}

async function itemsById(db: Db, ids: readonly string[]): Promise<Map<string, MediaItemRow>> {
  const found = new Map<string, MediaItemRow>()
  for (const chunk of chunks([...new Set(ids)])) {
    const rows = await db.select().from(jfMediaItems).where(inArray(jfMediaItems.id, chunk))
    for (const row of rows) found.set(row.id, row)
  }
  return found
}

async function externalIdsOf(db: Db, itemIds: readonly string[]): Promise<Map<string, ExternalId[]>> {
  const found = new Map<string, ExternalId[]>()
  for (const chunk of chunks([...new Set(itemIds)])) {
    const rows = await db
      .select({
        itemId: jfMediaItemExternalIds.itemId,
        provider: jfMediaItemExternalIds.provider,
        externalId: jfMediaItemExternalIds.externalId,
      })
      .from(jfMediaItemExternalIds)
      .where(and(inArray(jfMediaItemExternalIds.itemId, chunk), isNull(jfMediaItemExternalIds.deletedAt)))
    for (const row of rows)
      found.set(row.itemId, [...(found.get(row.itemId) ?? []), { provider: row.provider, externalId: row.externalId }])
  }
  return found
}

function imageUrl(path: string): string {
  return /^https?:\/\//.test(path) ? path : `https://image.tmdb.org/t/p/w342${path.startsWith('/') ? path : `/${path}`}`
}

export function toFileRecord(row: typeof jfMediaFiles.$inferSelect, itemType: MediaItemRow['type']): LibraryFileRecord {
  return {
    id: row.id,
    itemId: row.itemId,
    itemType,
    storageId: row.storageId,
    key: row.remoteId,
    path: row.remotePath,
    name: row.fileName,
    sizeBytes: row.size,
    container: row.container,
    mediaInfo: (row.mediaInfo as FileMediaInfo | null) ?? null,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  }
}

export function cardOf(item: Pick<MediaItemRow, 'details'>) {
  const details = item.details ?? {}
  return {
    originalTitle: details.originalTitle ?? null,
    overview: details.overview ?? null,
    genres: details.genres ?? [],
    creators: details.creators ?? [],
    posterPath: details.posterPath ?? null,
    backdropPath: details.backdropPath ?? null,
    stillPath: details.stillPath ?? null,
  }
}
