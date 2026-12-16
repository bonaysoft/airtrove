import { MetadataBusyError, UpstreamNotFoundError } from '@server/kernel/errors'
import { metadataCooldownUntil, noteMetadataBusy } from '@server/modules/metadata'
import { parseTmdbMediaKey } from '@shared/media-key'
import { seriesKey } from '../domain/item-keys'
import type { DueItem, UnreferencedItem } from '../ports'
import type { LibraryDeps } from './deps'
import { describeNewSeries, kindOfItem } from './kinds'
import { claimMetadataRead } from './metadata-read-lease'

const HOUR_MS = 3_600_000
const DAY_MS = 24 * HOUR_MS
const REFRESH_LANE = 'item-cards:refresh'
const ORPHAN_GRACE_MS = DAY_MS

export function followedSeriesItem(deps: LibraryDeps, subjectKey: string): Promise<string> {
  return deps.mediaKinds.video.library.itemOf(deps, subjectKey)
}

export async function followSeries(deps: LibraryDeps, subjectKey: string): Promise<string> {
  const title = parseTmdbMediaKey(subjectKey)
  if (title?.kind !== 'tv') throw new Error(`Not a series key: ${subjectKey}`)
  const known = await deps.libraryCatalog.find(seriesKey(title.tmdbId))
  if (known) {
    refreshTitleSoon(deps, subjectKey)
    return known
  }
  const series = await describeNewSeries(deps, title.tmdbId)
  deps.defer?.(async () => {
    try {
      await series.recordEpisodes()
    } catch (error) {
      await deps.itemCards.deferRefresh(series.itemId, 0)
      console.warn(
        JSON.stringify({
          event: 'item-cards.follow-episodes.failed',
          errorClass: error instanceof Error ? error.name : 'UnknownError',
        }),
      )
    }
  })
  return series.itemId
}

export interface RefreshWindow {
  before: number
  dailyBefore: number
}

export async function refreshItemCards(
  deps: LibraryDeps,
  window: RefreshWindow,
  limit: number,
  itemIds?: readonly string[],
): Promise<{ refreshed: number; failed: number; due: number }> {
  const none = { refreshed: 0, failed: 0, due: 0 }
  if ((await metadataCooldownUntil(deps, Date.now())) !== null) return none
  const release = await claimMetadataRead(deps.leases, REFRESH_LANE)
  if (!release) return none
  try {
    const items = await deps.itemCards.listDue({ ...window, itemIds }, limit)
    let refreshed = 0
    let failed = 0
    for (const item of items) {
      if ((await metadataCooldownUntil(deps, Date.now())) !== null) break
      try {
        await kindOf(deps, item).refresh(deps, item)
        refreshed += 1
      } catch (error) {
        if (await noteMetadataBusy(deps, error, Date.now())) break
        if (error instanceof MetadataBusyError) break
        failed += 1
        await deps.itemCards.deferRefresh(item.itemId, retryAt(item, window, error))
        console.warn(
          JSON.stringify({
            event: 'item-cards.refresh.failed',
            mediaKey: item.mediaKey,
            errorClass: error instanceof Error ? error.name : 'UnknownError',
          }),
        )
      }
    }
    return { refreshed, failed, due: items.length }
  } finally {
    await release()
  }
}

export function refreshTitleSoon(deps: LibraryDeps, mediaKey: string): void {
  const title = parseTmdbMediaKey(mediaKey)
  if (title?.kind !== 'tv' || !deps.defer) return
  deps.defer(async () => {
    try {
      const card = (await deps.itemCards.titleCards([title])).get(mediaKey)
      if (!card) return
      const now = Date.now()
      await refreshItemCards(deps, { before: now, dailyBefore: now }, 1, [card.itemId])
    } catch (error) {
      console.warn(
        JSON.stringify({
          event: 'item-cards.refresh-soon.failed',
          errorClass: error instanceof Error ? error.name : 'UnknownError',
        }),
      )
    }
  })
}

export function describeTitleSoon(deps: LibraryDeps, mediaKey: string): void {
  if (!parseTmdbMediaKey(mediaKey) || !deps.defer) return
  deps.defer(async () => {
    try {
      await deps.mediaKinds.video.library.itemOf(deps, mediaKey)
    } catch (error) {
      if (await noteMetadataBusy(deps, error, Date.now())) return
      console.warn(
        JSON.stringify({
          event: 'item-cards.describe.failed',
          errorClass: error instanceof Error ? error.name : 'UnknownError',
        }),
      )
    }
  })
}

export function listUnneededWorks(
  deps: Pick<LibraryDeps, 'itemCards'>,
  now: number,
  limit: number,
  after: Pick<UnreferencedItem, 'itemId' | 'createdAt'> | null,
): Promise<UnreferencedItem[]> {
  return deps.itemCards.listUnreferenced(now - ORPHAN_GRACE_MS, limit, after)
}

export async function removeWorks(deps: Pick<LibraryDeps, 'itemCards'>, itemIds: readonly string[]): Promise<void> {
  if (itemIds.length > 0) await deps.itemCards.remove(itemIds)
}

function kindOf(deps: LibraryDeps, item: DueItem) {
  const legacyBook = item.key.type === 'Book' || item.key.type === 'AudioBook'
  const kind =
    kindOfItem(deps.mediaKinds.library, item.mediaKey) ??
    (legacyBook ? deps.mediaKinds.library.find((candidate) => candidate.id === 'book') : null)
  if (!kind) throw new Error(`No media kind reads ${item.mediaKey}`)
  return kind
}

function retryAt(item: DueItem, window: RefreshWindow, error: unknown): number {
  const delay = error instanceof UpstreamNotFoundError ? DAY_MS : HOUR_MS
  const airing = item.key.type === 'Series' || item.key.type === 'Episode'
  return (airing || item.retryArtwork ? window.dailyBefore : window.before) + delay
}
