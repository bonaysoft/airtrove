import { ResourceNotFoundError } from '@server/kernel/errors'
import { PROVIDERS } from '@server/modules/library'
import { saveLibraryState, setWatchedState, takeBackImportedMark } from '@server/modules/shelf'
import { parseTmdbMediaKey } from '@shared/media-key'
import type { FilmMatchCorrection, FilmMatchRef, FilmMatchSource } from '@shared/types/subscriptions'
import type { FilmMatchCorrectionRecord, HandledSubscriptionItem } from '../ports'
import type { Deps } from './deps'

export interface FilmMatchActor {
  userId: string
  isAdmin: boolean
}

export class FilmMatchForbiddenError extends Error {}

const FILM_ID_PROVIDERS = { douban: PROVIDERS.doubanFilm, letterboxd: PROVIDERS.letterboxdFilm } as const
const SOURCE_OF_PROVIDER: Record<string, FilmMatchSource> = {
  [PROVIDERS.doubanFilm]: 'douban',
  [PROVIDERS.letterboxdFilm]: 'letterboxd',
}

export async function correctFilmMatch(
  deps: Deps,
  actor: FilmMatchActor,
  ref: FilmMatchRef,
  mediaKey: string | null,
  now = Date.now(),
): Promise<FilmMatchCorrection> {
  const { source, sourceId } = ref
  const correction =
    (await deps.subscriptionsRepo.filmMatchCorrections(source)).find((row) => row.sourceId === sourceId) ?? null
  let currentMediaKey: string | null
  let currentItemId: string | null
  if (correction) {
    currentMediaKey = correction.mediaKey
    currentItemId = currentMediaKey ? await titleItemOf(deps, currentMediaKey) : null
  } else {
    const itemId =
      (await deps.libraryCatalog.itemsByExternalIds(FILM_ID_PROVIDERS[source], [sourceId])).get(sourceId) ?? null
    if (!itemId) throw new ResourceNotFoundError('This entry is not in the library.')
    currentItemId = itemId
    currentMediaKey = (await deps.libraryCatalog.views([itemId])).get(itemId)?.mediaKey ?? null
  }
  if (!actor.isAdmin && correction?.correctedBy !== actor.userId) {
    const allowed =
      currentItemId !== null &&
      (await deps.subscriptionsRepo.handledItems([currentItemId])).some(
        (row) => row.userId === actor.userId && subscriptionOfSource(row, source),
      )
    if (!allowed) throw new FilmMatchForbiddenError('You cannot change this entry.')
  }
  const newItemId = mediaKey === null ? null : await deps.mediaKinds.video.library.itemOf(deps, mediaKey)
  const changed = currentMediaKey !== mediaKey
  const oldTitle = currentMediaKey === null ? null : parseTmdbMediaKey(currentMediaKey)
  const newTitle = mediaKey === null ? null : parseTmdbMediaKey(mediaKey)
  const nowIso = new Date(now).toISOString()
  let pending: Array<{ row: HandledSubscriptionItem; resetFirstSeen: boolean }> = []
  if (changed && oldTitle && currentItemId !== null) {
    const oldResource = { mediaKey: currentMediaKey as string, kind: oldTitle.kind }
    const allHandled = await deps.subscriptionsRepo.handledItems([currentItemId])
    const handled = allHandled.filter((row) => subscriptionOfSource(row, source))
    const byMember = new Map<string, HandledSubscriptionItem[]>()
    for (const row of handled) byMember.set(row.userId, [...(byMember.get(row.userId) ?? []), row])
    const resetByMember = new Map<string, boolean>()
    if (newTitle && newItemId) {
      const newResource = { mediaKey: mediaKey as string, kind: newTitle.kind }
      for (const [userId, rows] of byMember) {
        const memberRows = allHandled.filter((row) => row.userId === userId)
        const firstSeenAt = Math.min(...memberRows.map((row) => row.firstSeenAt))
        const times = await takeBackImportedMark(deps, userId, oldResource, firstSeenAt, { takeBack: false })
        const watched = rows.some((row) => row.state === 'watched')
        const mark = (await deps.memberStateRepo.marksOf(userId, [newItemId])).get(newItemId)
        const carried = watched ? times.watchedAt !== null : times.savedAt !== null
        let created = false
        if (watched) {
          if (mark?.playedAt == null) {
            await setWatchedState(deps, userId, newResource, true, times.watchedAt ?? nowIso, { prefetch: false })
            created = true
          }
        } else if (mark?.favoritedAt == null) {
          await saveLibraryState(deps, userId, newResource, times.savedAt ?? nowIso, { prefetch: false })
          created = true
        }
        resetByMember.set(userId, created && !carried)
      }
    }
    for (const [userId, rows] of byMember) {
      const anotherSource = allHandled.some((row) => row.userId === userId && !subscriptionOfSource(row, source))
      if (anotherSource) continue
      const firstSeenAt = Math.min(...rows.map((row) => row.firstSeenAt))
      await takeBackImportedMark(deps, userId, oldResource, firstSeenAt)
    }
    pending = handled.map((row) => ({ row, resetFirstSeen: resetByMember.get(row.userId) ?? false }))
  }
  const saved = await deps.subscriptionsRepo.saveFilmMatchCorrection(
    { source, sourceId, mediaKey, correctedBy: actor.userId },
    now,
  )
  if (pending.length > 0 && currentItemId !== null) {
    if (mediaKey === null) {
      for (const { row } of pending) {
        await deps.subscriptionsRepo.forgetItem(row.subscriptionId, currentItemId, now)
      }
    } else if (newItemId) {
      for (const { row, resetFirstSeen } of pending) {
        await deps.subscriptionsRepo.moveHandledItem(
          row.subscriptionId,
          currentItemId,
          newItemId,
          movedState(row.state),
          now,
          resetFirstSeen ? now : undefined,
        )
      }
    }
  }
  return { source: saved.source, sourceId: saved.sourceId, mediaKey: saved.mediaKey }
}

export async function correctableFilmMatches(
  deps: Deps,
  viewer: FilmMatchActor,
  mediaKeys: readonly string[],
): Promise<Map<string, FilmMatchRef[]>> {
  const result = new Map<string, FilmMatchRef[]>()
  const titles = [...new Set(mediaKeys)].flatMap((mediaKey) => {
    const parsed = parseTmdbMediaKey(mediaKey)
    return parsed ? [{ mediaKey, ...parsed }] : []
  })
  if (titles.length === 0) return result
  const movieIds = titles.filter((title) => title.kind === 'movie').map((title) => String(title.tmdbId))
  const tvIds = titles.filter((title) => title.kind === 'tv').map((title) => String(title.tmdbId))
  const [movieItems, tvItems, doubanCorrections, letterboxdCorrections] = await Promise.all([
    movieIds.length > 0
      ? deps.libraryCatalog.itemsByExternalIds(PROVIDERS.tmdbMovie, movieIds)
      : Promise.resolve(new Map<string, string>()),
    tvIds.length > 0
      ? deps.libraryCatalog.itemsByExternalIds(PROVIDERS.tmdbTv, tvIds)
      : Promise.resolve(new Map<string, string>()),
    deps.subscriptionsRepo.filmMatchCorrections('douban'),
    deps.subscriptionsRepo.filmMatchCorrections('letterboxd'),
  ])
  const itemOfKey = new Map<string, string>()
  for (const title of titles) {
    const itemId = (title.kind === 'movie' ? movieItems : tvItems).get(String(title.tmdbId))
    if (itemId) itemOfKey.set(title.mediaKey, itemId)
  }
  const itemIds = [...new Set(itemOfKey.values())]
  const [externalIds, handled] = await Promise.all([
    itemIds.length > 0
      ? deps.libraryCatalog.externalIdsOf(itemIds, [PROVIDERS.doubanFilm, PROVIDERS.letterboxdFilm])
      : Promise.resolve(new Map<string, never[]>()),
    itemIds.length > 0
      ? deps.subscriptionsRepo.handledItems(itemIds)
      : Promise.resolve([] as HandledSubscriptionItem[]),
  ])
  const corrections = [...doubanCorrections, ...letterboxdCorrections]
  const byRef = new Map(corrections.map((row) => [`${row.source}:${row.sourceId}`, row]))
  const byMediaKey = new Map<string, FilmMatchCorrectionRecord[]>()
  for (const row of corrections) {
    if (row.mediaKey === null) continue
    byMediaKey.set(row.mediaKey, [...(byMediaKey.get(row.mediaKey) ?? []), row])
  }
  for (const title of titles) {
    const itemId = itemOfKey.get(title.mediaKey)
    const refs = new Map<string, { ref: FilmMatchRef; correctedBy: string | null }>()
    for (const id of itemId ? (externalIds.get(itemId) ?? []) : []) {
      const source = SOURCE_OF_PROVIDER[id.provider]
      if (!source) continue
      const correction = byRef.get(`${source}:${id.externalId}`)
      if (correction && correction.mediaKey !== title.mediaKey) continue
      refs.set(`${source}:${id.externalId}`, {
        ref: { source, sourceId: id.externalId },
        correctedBy: correction?.correctedBy ?? null,
      })
    }
    for (const correction of byMediaKey.get(title.mediaKey) ?? []) {
      const key = `${correction.source}:${correction.sourceId}`
      if (!refs.has(key)) {
        refs.set(key, {
          ref: { source: correction.source, sourceId: correction.sourceId },
          correctedBy: correction.correctedBy,
        })
      }
    }
    const allowed = [...refs.values()].flatMap(({ ref, correctedBy }): FilmMatchRef[] => {
      if (viewer.isAdmin || correctedBy === viewer.userId) return [ref]
      if (!itemId) return []
      const can = handled.some(
        (row) => row.itemId === itemId && row.userId === viewer.userId && subscriptionOfSource(row, ref.source),
      )
      return can ? [ref] : []
    })
    if (allowed.length > 0) result.set(title.mediaKey, allowed)
  }
  return result
}

async function titleItemOf(deps: Deps, mediaKey: string): Promise<string | null> {
  const title = parseTmdbMediaKey(mediaKey)
  if (!title) return null
  const provider = title.kind === 'movie' ? PROVIDERS.tmdbMovie : PROVIDERS.tmdbTv
  return (
    (await deps.libraryCatalog.itemsByExternalIds(provider, [String(title.tmdbId)])).get(String(title.tmdbId)) ?? null
  )
}

function subscriptionOfSource(
  row: Pick<HandledSubscriptionItem, 'source' | 'sourceKey'>,
  source: FilmMatchSource,
): boolean {
  if (source === 'douban') return row.source === 'account' && row.sourceKey === 'douban'
  return row.source === 'list' && row.sourceKey.startsWith('letterboxd:')
}

function movedState(state: HandledSubscriptionItem['state']): HandledSubscriptionItem['state'] {
  if (state === 'watched' || state === 'seen') return state
  return 'waiting'
}
