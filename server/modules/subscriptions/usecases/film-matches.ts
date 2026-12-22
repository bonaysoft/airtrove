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
  if (changed && oldTitle && currentItemId !== null) {
    const oldResource = { mediaKey: currentMediaKey as string, kind: oldTitle.kind }
    if (!(await anotherSourceIdStands(deps, currentItemId, ref, currentMediaKey as string))) {
      const allHandled = await deps.subscriptionsRepo.handledItems([currentItemId])
      const handled = allHandled.filter((row) => subscriptionOfSource(row, source))
      if (mediaKey === null) {
        for (const row of handled) {
          const memberRows = allHandled.filter((other) => other.userId === row.userId)
          if (memberRows.length === 1) {
            await takeBackImportedMark(deps, row.userId, oldResource, row.firstSeenAt)
          }
          await deps.subscriptionsRepo.forgetItem(row.subscriptionId, currentItemId, now)
        }
      } else if (newItemId && parseTmdbMediaKey(mediaKey)) {
        const newResource = { mediaKey, kind: parseTmdbMediaKey(mediaKey)!.kind }
        const byMember = new Map<string, HandledSubscriptionItem[]>()
        for (const row of handled) byMember.set(row.userId, [...(byMember.get(row.userId) ?? []), row])
        const nowIso = new Date(now).toISOString()
        for (const [userId, rows] of byMember) {
          const memberRows = allHandled.filter((row) => row.userId === userId)
          const firstSeenAt = Math.min(...memberRows.map((row) => row.firstSeenAt))
          const times = await takeBackImportedMark(deps, userId, oldResource, firstSeenAt, { takeBack: false })
          const watched = rows.some((row) => row.state === 'watched')
          const mark = (await deps.memberStateRepo.marksOf(userId, [newItemId])).get(newItemId)
          if (watched) {
            if (mark?.playedAt == null) {
              await setWatchedState(deps, userId, newResource, true, times.watchedAt ?? nowIso, { prefetch: false })
            }
          } else if (mark?.favoritedAt == null) {
            await saveLibraryState(deps, userId, newResource, times.savedAt ?? nowIso, { prefetch: false })
          }
          if (memberRows.length === 1) {
            await takeBackImportedMark(deps, userId, oldResource, memberRows[0].firstSeenAt)
          }
          for (const row of rows) {
            await deps.subscriptionsRepo.moveHandledItem(
              row.subscriptionId,
              currentItemId,
              newItemId,
              movedState(row.state),
              now,
            )
          }
        }
      }
    }
  }
  const saved = await deps.subscriptionsRepo.saveFilmMatchCorrection(
    { source, sourceId, mediaKey, correctedBy: actor.userId },
    now,
  )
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

async function anotherSourceIdStands(
  deps: Deps,
  itemId: string,
  ref: FilmMatchRef,
  mediaKey: string,
): Promise<boolean> {
  const ids = (await deps.libraryCatalog.externalIdsOf([itemId], [PROVIDERS.doubanFilm, PROVIDERS.letterboxdFilm])).get(
    itemId,
  )
  const others = (ids ?? []).filter(
    (id) => !(SOURCE_OF_PROVIDER[id.provider] === ref.source && id.externalId === ref.sourceId),
  )
  if (others.length === 0) return false
  const [douban, letterboxd] = await Promise.all([
    deps.subscriptionsRepo.filmMatchCorrections('douban'),
    deps.subscriptionsRepo.filmMatchCorrections('letterboxd'),
  ])
  const byRef = new Map([...douban, ...letterboxd].map((row) => [`${row.source}:${row.sourceId}`, row]))
  return others.some((id) => {
    const source = SOURCE_OF_PROVIDER[id.provider]
    if (!source) return false
    const correction = byRef.get(`${source}:${id.externalId}`)
    return !correction || correction.mediaKey === mediaKey
  })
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
