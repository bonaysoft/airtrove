import { MetadataBusyError } from '@server/kernel/errors'
import type { DueMusicArtwork } from '@server/modules/library'
import { claimMetadataRead } from '@server/modules/library'
import {
  type ArtworkCheck,
  type CheckMusicArtwork,
  metadataCooldownUntil,
  noteMetadataBusy,
} from '@server/modules/metadata'
import type { ShelfDeps } from './deps'

export const ARTWORK_BATCH_LIMIT = 12
const DAY = 24 * 60 * 60 * 1000

export async function checkArtwork(check: CheckMusicArtwork, item: DueMusicArtwork, now: number) {
  let result: ArtworkCheck
  try {
    result = await check(item.kind, item.airmetaId, item.current)
  } catch (error) {
    if (error instanceof MetadataBusyError) throw error
    result = { status: 'unavailable' }
  }
  return { result, nextCheckAt: now + (result.status === 'verified' ? 7 : 1) * DAY }
}

export async function backfillMusicArtwork(deps: ShelfDeps, now = Date.now()): Promise<void> {
  if (await metadataCooldownUntil(deps, now)) return
  const started = Date.now()
  const release = await claimMetadataRead(deps.leases, 'music-library-artwork-backfill')
  if (!release) return
  try {
    for (const item of await deps.musicArtworkRepo.listDue(now, ARTWORK_BATCH_LIMIT)) {
      if (Date.now() - started >= 90_000 || (await metadataCooldownUntil(deps, now))) break
      try {
        const { result, nextCheckAt } = await checkArtwork(deps.checkMusicArtwork, item, now)
        await deps.musicLibraryRepo.recordArtwork(item, result, now, nextCheckAt)
      } catch (error) {
        if (await noteMetadataBusy(deps, error, now + (Date.now() - started))) break
        throw error
      }
    }
  } finally {
    await release()
  }
}
