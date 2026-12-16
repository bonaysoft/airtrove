import { jfMediaFiles, jfMediaItemExternalIds, jfMediaItems, storages } from '@server/db/schema'
import { and, asc, desc, eq, inArray, isNull, type SQL } from 'drizzle-orm'
import { placeBookFile } from '../domain/book-file'
import { BOOK_ITEM_PROVIDERS, bookKey, bookOfExternalId } from '../domain/item-keys'
import type { BookLibraryFileRow, BookLibraryRepo, CardDetails } from '../ports'
import type { Db } from './jf'
import { liveItem, lookupProviders } from './jf'

async function bookFiles(db: Db, filter: SQL | undefined): Promise<BookLibraryFileRow[]> {
  const rows = await db
    .select({
      file: jfMediaFiles,
      item: jfMediaItems,
      provider: jfMediaItemExternalIds.provider,
      externalId: jfMediaItemExternalIds.externalId,
    })
    .from(jfMediaFiles)
    .innerJoin(jfMediaItems, eq(jfMediaItems.id, jfMediaFiles.itemId))
    .innerJoin(
      jfMediaItemExternalIds,
      and(
        eq(jfMediaItemExternalIds.itemId, jfMediaItems.id),
        inArray(jfMediaItemExternalIds.provider, [...BOOK_ITEM_PROVIDERS]),
        isNull(jfMediaItemExternalIds.deletedAt),
      ),
    )
    .innerJoin(
      storages,
      and(eq(storages.id, jfMediaFiles.storageId), eq(storages.isEnabled, true), isNull(storages.deletedAt)),
    )
    .where(and(isNull(jfMediaFiles.deletedAt), liveItem, inArray(jfMediaItems.type, ['Book', 'AudioBook']), filter))
    .orderBy(desc(jfMediaItems.addedAt), asc(jfMediaItems.id), asc(jfMediaFiles.remotePath))
  const seen = new Set<string>()
  return rows.flatMap(({ file, item, provider, externalId }) => {
    const book = bookOfExternalId({ provider, externalId })
    if (!book || seen.has(file.id)) return []
    const placed = placeBookFile(file.remotePath, book.format)
    if (!placed) return []
    seen.add(file.id)
    const details = item.details ?? {}
    return [
      {
        id: file.id,
        itemId: item.id,
        ...placed,
        storageId: file.storageId,
        key: file.remoteId,
        objectKey: file.remotePath,
        fileName: file.fileName,
        sizeBytes: file.size,
        createdAt: file.createdAt,
        book: {
          bookKey: book.mediaKey,
          title: item.title,
          authors: details.creators ?? [],
          ...((details as CardDetails).authorRefs ? { authorRefs: (details as CardDetails).authorRefs } : {}),
          firstPublishYear: item.year,
          coverUrl: details.posterPath ?? null,
          subjects: details.genres ?? [],
        },
      },
    ]
  })
}

export function createBookLibraryRepo(db: Db): BookLibraryRepo {
  return {
    async listFiles(mediaKey) {
      if (!mediaKey) return bookFiles(db, undefined)
      const keys = [bookKey(mediaKey, 'ebook'), bookKey(mediaKey, 'audiobook')].flatMap((key) =>
        key && key.type !== 'Season' && key.type !== 'Episode' ? [key] : [],
      )
      if (keys.length === 0) return []
      const rows = await db
        .select({ itemId: jfMediaItemExternalIds.itemId })
        .from(jfMediaItemExternalIds)
        .where(
          and(
            isNull(jfMediaItemExternalIds.deletedAt),
            inArray(
              jfMediaItemExternalIds.provider,
              keys.flatMap((key) => lookupProviders(key.provider, [key.externalId])),
            ),
            eq(jfMediaItemExternalIds.externalId, keys[0].externalId),
          ),
        )
      if (rows.length === 0) return []
      return bookFiles(
        db,
        inArray(
          jfMediaItems.id,
          rows.map((row) => row.itemId),
        ),
      )
    },

    async getFile(id) {
      const [row] = await bookFiles(db, eq(jfMediaFiles.id, id))
      return row ?? null
    },
  }
}
