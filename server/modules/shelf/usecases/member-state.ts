import { type PageQuery, pageWindow } from '@server/kernel/http'
import {
  imageUrl,
  kindOfItem,
  type LibraryResourceIdentity,
  type MarkedWorkType,
  mediaCard,
  refreshTitleSoon,
  toLibraryResource,
} from '@server/modules/library'
import type { TmdbTitleRef } from '@server/modules/metadata'
import { parseMusicBrainzMediaKey } from '@shared/media-key'
import type { LibraryKind } from '@shared/types/common'
import type { LibraryMediaInput, LibraryResourceInput, ReadingPreview } from '@shared/types/library'
import type { BookAuthorRef } from '@shared/types/metadata'
import type {
  LibraryFilterKind,
  LibraryMediaItem,
  LibraryMediaPage,
  LibraryPageInput,
  LibraryStateItem,
  ReadingCard,
} from '@shared/types/shelf'
import { planMarkPlayed } from '../domain/play-state'
import type { MarkedWork } from '../ports'
import { listLibraryBooks } from './book-places'
import type { ShelfDeps } from './deps'

export interface LibraryState {
  mediaKey: string
  kind: LibraryKind
  tmdbId: number | null
  savedAt: string | null
  watchedAt: string | null
  updatedAt: string
}

const TYPES_OF_KIND: Record<LibraryFilterKind, MarkedWorkType[]> = {
  all: ['Movie', 'Series'],
  movie: ['Movie'],
  tv: ['Series'],
  music: ['MusicAlbum'],
  book: ['Book'],
}

const KIND_OF_TYPE: Record<MarkedWorkType, LibraryKind> = {
  Movie: 'movie',
  Series: 'tv',
  MusicAlbum: 'music',
  Book: 'book',
}

export async function listLibrary(
  deps: ShelfDeps,
  userId: string,
  input: LibraryPageInput & { language?: string },
): Promise<LibraryMediaPage> {
  const page = Math.max(1, input.page)
  const pageSize = Math.min(100, Math.max(1, input.pageSize))
  const { rows, total } = await deps.memberStateRepo.listMarked(
    userId,
    {
      types: TYPES_OF_KIND[input.kind ?? 'all'],
      status: input.status ?? 'all',
      onlyHeld: input.onlyInLibrary,
      orderBy: input.orderBy,
    },
    { offset: (page - 1) * pageSize, limit: pageSize },
  )
  const items = rows.map((row): LibraryMediaItem => {
    const marks = toMarks(row)
    const [title] = titleRef(row)
    if (title) return { ...titleCard(row, title), ...marks }
    return {
      kind: KIND_OF_TYPE[row.type] as 'music' | 'book',
      title: row.title,
      creators: row.creators,
      coverUrl: imageUrl(row.posterPath, 'w342'),
      releaseYear: row.year === null ? null : String(row.year),
      ...marks,
    }
  })
  return {
    items,
    page,
    pageSize,
    totalResults: total,
    totalPages: Math.max(1, Math.ceil(total / pageSize)),
  }
}

export async function listLibraryStates(
  deps: ShelfDeps,
  userId: string,
  page: PageQuery,
): Promise<{ items: LibraryStateItem[]; total: number }> {
  const { rows, total } = await deps.memberStateRepo.listMarked(
    userId,
    { types: ['Movie', 'Series', 'MusicAlbum', 'Book'], status: 'all' },
    pageWindow(page),
  )
  const hasBooks = rows.some((row) => row.type === 'Book' && row.favoritedAt !== null)
  const heldBooks = hasBooks ? await listLibraryBooks(deps, userId) : []
  const heldByKey = new Map(heldBooks.map((book) => [book.mediaKey, book]))
  const items = rows.map((row) => {
    const { tmdbId, ...state } = toState(row)
    const saved = row.type === 'Book' && row.favoritedAt !== null
    return {
      ...state,
      id: tmdbId,
      readingCard: saved ? readingCard(row) : undefined,
      heldBook: state.kind === 'book' ? heldByKey.get(state.mediaKey) : undefined,
    }
  })
  return { items, total }
}

export function readingCard(book: {
  title: string
  year: number | null
  details: { creators?: string[]; authorRefs?: BookAuthorRef[]; posterPath?: string }
}): ReadingCard {
  const authorRefs = book.details.authorRefs
  return {
    kind: 'book',
    title: book.title,
    coverUrl: imageUrl(book.details.posterPath ?? null, 'w342'),
    authors: book.details.creators ?? [],
    ...(authorRefs ? { authorRefs, authorIds: authorRefs.flatMap(({ id }) => (id ? [id] : [])) } : {}),
    firstPublishYear: book.year,
  }
}

export async function savedReadingCard(deps: ShelfDeps, state: LibraryState): Promise<ReadingCard | undefined> {
  if (state.kind !== 'book' || !state.savedAt) return undefined
  const card = (await deps.itemCards.bookCards([state.mediaKey])).get(state.mediaKey)
  return card ? readingCard(card) : undefined
}

type MarkOptions = {
  language?: string
  prefetch?: false
  readingPreview?: ReadingPreview
}

export async function saveLibraryState(
  deps: ShelfDeps,
  userId: string,
  input: LibraryMediaInput | LibraryResourceInput,
  savedAt?: string,
  options: MarkOptions = {},
): Promise<LibraryState> {
  const resource = toLibraryResource(input)
  const itemId = await workItem(deps, resource, options)
  const now = Date.now()
  if (isSongKey(resource.mediaKey)) return likeSong(deps, userId, resource, itemId, now)
  const mark = (await deps.memberStateRepo.marksOf(userId, [itemId])).get(itemId)
  if (!mark?.favoritedAt) {
    await deps.memberStateRepo.setFavorite(userId, itemId, savedAt ? Date.parse(savedAt) : now, now)
  }
  const state = (await stateOf(deps, userId, resource, itemId)) as LibraryState
  warmLibraryTitle(deps, state, options)
  return state
}

export async function deleteLibraryState(
  deps: ShelfDeps,
  userId: string,
  input: LibraryResourceInput,
): Promise<boolean> {
  const resource = toLibraryResource(input)
  const itemId = await findWorkItem(deps, resource)
  if (!itemId) return false
  const mark = (await deps.memberStateRepo.marksOf(userId, [itemId])).get(itemId)
  if (isSongKey(resource.mediaKey)) {
    if (!mark?.favoritedAt) return false
    await deps.memberStateRepo.setFavorite(userId, itemId, null, Date.now())
    return true
  }
  if (!mark) return false
  const now = Date.now()
  if (mark.favoritedAt) await deps.memberStateRepo.setFavorite(userId, itemId, null, now)
  if (mark.playedAt) await markPlayed(deps, userId, resource, itemId, false, now)
  return true
}

export async function setWatchedState(
  deps: ShelfDeps,
  userId: string,
  input: LibraryMediaInput | LibraryResourceInput,
  watched: boolean,
  watchedAt?: string,
  options: MarkOptions = {},
): Promise<LibraryState | null> {
  const resource = toLibraryResource(input)
  const itemId = watched ? await workItem(deps, resource, options) : await findWorkItem(deps, resource)
  if (!itemId) return null
  await markPlayed(deps, userId, resource, itemId, watched, watchedAt ? Date.parse(watchedAt) : Date.now())
  const state = await stateOf(deps, userId, resource, itemId)
  if (state) warmLibraryTitle(deps, state, options)
  return state
}

async function markPlayed(
  deps: ShelfDeps,
  userId: string,
  resource: LibraryResourceIdentity,
  itemId: string,
  played: boolean,
  at: number,
): Promise<void> {
  const itemIds =
    resource.kind === 'tv' && resource.tmdbId
      ? [itemId, ...(await deps.playStateRepo.listTitleItemIds('tv', resource.tmdbId)).filter((id) => id !== itemId)]
      : [itemId]
  const existing = new Map((await deps.playStateRepo.listStates(userId, itemIds)).map((state) => [state.itemId, state]))
  const time = new Date(at).toISOString()
  const states = itemIds
    .filter((id) => played || existing.get(id)?.isPlayed)
    .map((id) => {
      const before = existing.get(id) ?? null
      return {
        itemId: id,
        ...planMarkPlayed(before, played),
        lastPlayedAt: played ? time : (before?.lastPlayedAt ?? null),
        updatedAt: time,
      }
    })
  await deps.playStateRepo.saveStates(userId, states)
}

function kindOf(deps: ShelfDeps, mediaKey: string) {
  const kind = kindOfItem(deps.mediaKinds.library, mediaKey)
  if (!kind) throw new Error(`No media kind marks ${mediaKey}`)
  return kind
}

function workItem(deps: ShelfDeps, resource: LibraryResourceIdentity, options: MarkOptions): Promise<string> {
  const preview = options.readingPreview
  const card = preview
    ? { title: preview.title, details: preview.coverUrl ? { posterPath: preview.coverUrl } : {} }
    : undefined
  return kindOf(deps, resource.mediaKey).itemOf(deps, resource.mediaKey, { card })
}

function isSongKey(mediaKey: string): boolean {
  return parseMusicBrainzMediaKey(mediaKey)?.resourceType === 'recording'
}

async function likeSong(
  deps: ShelfDeps,
  userId: string,
  resource: LibraryResourceIdentity,
  itemId: string,
  now: number,
): Promise<LibraryState> {
  const favoritedAt = (await deps.memberStateRepo.marksOf(userId, [itemId])).get(itemId)?.favoritedAt
  if (!favoritedAt) await deps.memberStateRepo.setFavorite(userId, itemId, now, now)
  const at = new Date(favoritedAt ?? now).toISOString()
  return { mediaKey: resource.mediaKey, kind: resource.kind, tmdbId: null, savedAt: at, watchedAt: null, updatedAt: at }
}

function findWorkItem(deps: ShelfDeps, resource: LibraryResourceIdentity): Promise<string | null> {
  const key = kindOf(deps, resource.mediaKey).itemKey(resource.mediaKey)
  return key ? deps.libraryCatalog.find(key) : Promise.resolve(null)
}

async function stateOf(
  deps: ShelfDeps,
  userId: string,
  resource: LibraryResourceIdentity,
  itemId: string,
): Promise<LibraryState | null> {
  const mark = (await deps.memberStateRepo.marksOf(userId, [itemId])).get(itemId)
  if (!mark) return null
  return {
    mediaKey: resource.mediaKey,
    kind: resource.kind,
    tmdbId: resource.tmdbId,
    savedAt: iso(mark.favoritedAt),
    watchedAt: iso(mark.playedAt),
    updatedAt: new Date(mark.updatedAt).toISOString(),
  }
}

function toState(row: MarkedWork): LibraryState {
  return {
    mediaKey: row.mediaKey,
    kind: KIND_OF_TYPE[row.type],
    tmdbId: row.tmdbId,
    savedAt: iso(row.favoritedAt),
    watchedAt: iso(row.playedAt),
    updatedAt: new Date(row.updatedAt).toISOString(),
  }
}

function toMarks(row: MarkedWork) {
  return {
    mediaKey: row.mediaKey,
    libraryItemId: row.itemId,
    savedAt: iso(row.favoritedAt),
    watchedAt: iso(row.playedAt),
    updatedAt: new Date(row.updatedAt).toISOString(),
    held: row.held,
  }
}

function iso(ms: number | null): string | null {
  return ms === null ? null : new Date(ms).toISOString()
}

function titleRef(row: MarkedWork): TmdbTitleRef[] {
  if (row.tmdbId === null) return []
  if (row.type === 'Movie') return [{ kind: 'movie', tmdbId: row.tmdbId }]
  if (row.type === 'Series') return [{ kind: 'tv', tmdbId: row.tmdbId }]
  return []
}

function titleCard(row: MarkedWork, title: TmdbTitleRef) {
  return mediaCard({
    itemId: row.itemId,
    kind: title.kind,
    tmdbId: title.tmdbId,
    title: row.title,
    year: row.year,
    premiereDate: null,
    communityRating: row.communityRating,
    details: row.details,
    held: row.held,
  })
}

function warmLibraryTitle(deps: ShelfDeps, state: LibraryState, options: MarkOptions) {
  if (options.prefetch !== false && state.kind === 'tv') refreshTitleSoon(deps, state.mediaKey)
}
