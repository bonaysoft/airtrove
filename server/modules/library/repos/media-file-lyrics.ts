import { jfMediaFiles, mediaFileLyrics } from '@server/db/schema'
import { and, eq, inArray, isNull, ne, or, sql } from 'drizzle-orm'
import type { KeptLyrics, TrackLyricsRepo } from '../ports'
import { chunks, type Db } from './jf'

type Row = typeof mediaFileLyrics.$inferSelect

function toKept(row: Row): KeptLyrics | null {
  if (row.state === 'found') {
    if (!row.source || !row.text) return null
    const lyrics = { source: row.source, synced: row.synced, text: row.text }
    return {
      state: 'found',
      lyrics: row.translation ? { ...lyrics, translation: row.translation } : lyrics,
      checkedAt: row.checkedAt,
    }
  }
  return { state: row.state, checkedAt: row.checkedAt, retryAt: row.retryAt ?? row.checkedAt }
}

export function createTrackLyricsRepo(db: Db): TrackLyricsRepo {
  return {
    async get(fileId) {
      const [row] = await db
        .select()
        .from(mediaFileLyrics)
        .where(and(eq(mediaFileLyrics.fileId, fileId), isNull(mediaFileLyrics.deletedAt)))
        .limit(1)
      return row ? toKept(row) : null
    },
    async keep(fileId, stem, kept) {
      const found = kept.state === 'found' ? kept.lyrics : null
      const values = {
        stem,
        state: kept.state,
        source: found?.source ?? null,
        synced: found?.synced ?? false,
        text: found?.text ?? null,
        translation: found?.translation ?? null,
        checkedAt: kept.checkedAt,
        retryAt: kept.state === 'found' ? null : kept.retryAt,
        updatedAt: kept.checkedAt,
        deletedAt: null,
      }
      await db
        .insert(mediaFileLyrics)
        .values({ fileId, ...values, createdAt: kept.checkedAt })
        .onConflictDoUpdate({ target: mediaFileLyrics.fileId, set: values })
    },
    async itemsWithout(itemIds) {
      const without = new Set<string>()
      for (const chunk of chunks([...new Set(itemIds)])) {
        const rows = await db
          .select({ itemId: jfMediaFiles.itemId })
          .from(mediaFileLyrics)
          .innerJoin(jfMediaFiles, eq(jfMediaFiles.id, mediaFileLyrics.fileId))
          .where(
            and(inArray(jfMediaFiles.itemId, chunk), isNull(mediaFileLyrics.deletedAt), isNull(jfMediaFiles.deletedAt)),
          )
          .groupBy(jfMediaFiles.itemId)
          .having(sql`sum(${mediaFileLyrics.state} <> 'missing') = 0`)
        for (const row of rows) without.add(row.itemId)
      }
      return without
    },
    async forgetBeside(storageId, stems, now) {
      const onStorage = db
        .select({ id: jfMediaFiles.id })
        .from(jfMediaFiles)
        .where(eq(jfMediaFiles.storageId, storageId))
      for (const chunk of chunks([...new Set(stems)])) {
        await db
          .update(mediaFileLyrics)
          .set({ deletedAt: now, updatedAt: now })
          .where(
            and(
              isNull(mediaFileLyrics.deletedAt),
              inArray(mediaFileLyrics.stem, chunk),
              inArray(mediaFileLyrics.fileId, onStorage),
              or(isNull(mediaFileLyrics.source), ne(mediaFileLyrics.source, 'sidecar')),
            ),
          )
      }
    },
  }
}
