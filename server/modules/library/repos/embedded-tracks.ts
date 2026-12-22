import { jfMediaFiles } from '@server/db/schema'
import { EMBEDDED_TRACK_KINDS, type EmbeddedTrack } from '@shared/types/library'
import { and, eq, isNull, sql } from 'drizzle-orm'
import type { EmbeddedTracksRepo, FileMediaInfo } from '../ports'
import type { Db } from './jf'

function isEmbeddedTrack(value: unknown): value is EmbeddedTrack {
  if (!value || typeof value !== 'object') return false
  const track = value as Record<string, unknown>
  return (
    typeof track.kind === 'string' &&
    (EMBEDDED_TRACK_KINDS as readonly string[]).includes(track.kind) &&
    typeof track.index === 'number' &&
    Number.isInteger(track.index) &&
    track.index >= 1 &&
    typeof track.language === 'string' &&
    (track.title === null || typeof track.title === 'string') &&
    typeof track.isDefault === 'boolean' &&
    typeof track.isForced === 'boolean'
  )
}

export function createEmbeddedTracksRepo(db: Db): EmbeddedTracksRepo {
  return {
    async get(fileId) {
      const [row] = await db
        .select({ mediaInfo: jfMediaFiles.mediaInfo })
        .from(jfMediaFiles)
        .where(and(eq(jfMediaFiles.id, fileId), isNull(jfMediaFiles.deletedAt)))
        .limit(1)
      if (!row) return null
      const tracks = (row.mediaInfo as FileMediaInfo | null)?.embeddedTracks
      return Array.isArray(tracks) && tracks.every(isEmbeddedTrack) ? tracks : null
    },

    async keep(file, tracks) {
      await db
        .update(jfMediaFiles)
        .set({
          mediaInfo: sql`json_set(coalesce(${jfMediaFiles.mediaInfo}, '{}'), '$.embeddedTracks', json(${JSON.stringify(tracks)}))`,
        })
        .where(
          and(eq(jfMediaFiles.id, file.id), eq(jfMediaFiles.updatedAt, file.updatedAt), isNull(jfMediaFiles.deletedAt)),
        )
    },
  }
}
