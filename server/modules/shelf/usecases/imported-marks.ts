import { kindOfItem, toLibraryResource } from '@server/modules/library'
import type { LibraryMediaInput, LibraryResourceInput } from '@shared/types/library'
import { planMarkPlayed } from '../domain/play-state'
import type { ShelfDeps } from './deps'

const DAY_MS = 24 * 60 * 60 * 1000
const IMPORT_WINDOW_MS = 15 * 60 * 1000

export interface ImportedMarkTimes {
  savedAt: string | null
  watchedAt: string | null
}

export async function takeBackImportedMark(
  deps: ShelfDeps,
  userId: string,
  input: LibraryMediaInput | LibraryResourceInput,
  firstSeenAt: number,
  options: { takeBack?: boolean } = {},
): Promise<ImportedMarkTimes> {
  const takeBack = options.takeBack !== false
  const resource = toLibraryResource(input)
  const kind = kindOfItem(deps.mediaKinds.library, resource.mediaKey)
  const key = kind?.itemKey(resource.mediaKey) ?? null
  const itemId = key ? await deps.libraryCatalog.find(key) : null
  if (!itemId) return { savedAt: null, watchedAt: null }
  const now = Date.now()
  const mark = (await deps.memberStateRepo.marksOf(userId, [itemId])).get(itemId)
  let savedAt: string | null = null
  if (mark?.favoritedAt != null && isImportedMarkTime(mark.favoritedAt, firstSeenAt)) {
    savedAt = new Date(mark.favoritedAt).toISOString()
    if (takeBack) await deps.memberStateRepo.setFavorite(userId, itemId, null, now)
  }
  const itemIds =
    resource.kind === 'tv' && resource.tmdbId
      ? [itemId, ...(await deps.playStateRepo.listTitleItemIds('tv', resource.tmdbId)).filter((id) => id !== itemId)]
      : [itemId]
  const states = new Map((await deps.playStateRepo.listStates(userId, itemIds)).map((state) => [state.itemId, state]))
  let watchedAt: string | null = null
  const updatedAt = new Date(now).toISOString()
  for (const id of itemIds) {
    const state = states.get(id)
    if (!state?.isPlayed) continue
    const at = Date.parse(state.lastPlayedAt ?? state.updatedAt)
    if (!isImportedMarkTime(at, firstSeenAt)) continue
    watchedAt ??= new Date(at).toISOString()
    if (takeBack) {
      await deps.playStateRepo.saveStates(userId, [
        {
          itemId: id,
          ...planMarkPlayed(state, false),
          lastPlayedAt: state.lastPlayedAt,
          updatedAt,
        },
      ])
    }
  }
  return { savedAt, watchedAt }
}

function isImportedMarkTime(at: number, firstSeenAt: number): boolean {
  if (at % DAY_MS === 0) return true
  return at >= firstSeenAt && at <= firstSeenAt + IMPORT_WINDOW_MS
}
