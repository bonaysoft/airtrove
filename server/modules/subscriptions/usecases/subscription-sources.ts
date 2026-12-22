import type { Env } from '@server/env'
import { UpstreamNotFoundError } from '@server/kernel/errors'
import {
  albumKey,
  artistKey,
  bookKey,
  type CatalogCard,
  type CatalogKey,
  movieKey,
  PROVIDERS,
  seriesKey,
} from '@server/modules/library'
import { resolveSourceTarget, type TmdbTitleRef } from '@server/modules/metadata'
import type { RequestTarget } from '@server/modules/requests'
import { bookAuthorIdFromKey } from '@shared/book-address'
import { airMetaIdOf, buildTmdbMediaKey, parseTmdbMediaKey } from '@shared/media-key'
import { isStudioAlbumOrEp } from '@shared/music-releases'
import type { ImportListFrequency, ImportListProvider, SubscriptionSource } from '@shared/types/subscriptions'
import { type ImportedStatus, LIST_SEASON_NUMBER } from '../domain/imports'
import type { ImportListEntry, SubscriptionRecord } from '../ports'
import { readAuthorWorks } from './author-follows'
import type { Deps } from './deps'
import { airedSeasons, readSeries } from './subscriptions'
import { readTraktTitles } from './trakt'

export const SUBSCRIPTION_CHECK_MS = 24 * 60 * 60 * 1000
export const CONTINUE_MS = 30 * 60 * 1000
export const NEW_TITLES_PER_READ = 30

export interface SubscribedWork {
  itemId: string
  title: string
  seasonNumber: number | null
  request: RequestTarget | null
  heldKeys?: CatalogKey[]
  mark: { status: ImportedStatus; resource: { mediaKey: string; kind: 'movie' | 'tv' } } | null
  at: string | null
  isNew(subscription: SubscriptionRecord): boolean
}

export interface SourceRead {
  works: SubscribedWork[]
  complete: boolean
  unmatched: number
  pending?: number
  remaining?: number
  title?: string
}

export interface SubscriptionSourceReader {
  read(deps: Deps, env: Env | null, subscriptions: SubscriptionRecord[], now: number): Promise<SourceRead | null>
  requestsPerCheck: number
  requestsRecentBacklog: boolean
  forgetsDropped: boolean
  tellsOfRequests: boolean
  nextCheckAt(subscription: SubscriptionRecord, now: number, more: boolean): number | null
}

const REQUESTS_PER_FOLLOW_CHECK = 20

const FREQUENCY_MS: Record<ImportListFrequency, number> = {
  daily: 24 * 60 * 60 * 1000,
  weekly: 7 * 24 * 60 * 60 * 1000,
}

const followTiming = (_subscription: SubscriptionRecord, now: number, more: boolean) =>
  more ? now + CONTINUE_MS : now + SUBSCRIPTION_CHECK_MS

const follow = {
  requestsPerCheck: REQUESTS_PER_FOLLOW_CHECK,
  requestsRecentBacklog: false,
  forgetsDropped: false,
  nextCheckAt: followTiming,
} as const

const titles = {
  requestsPerCheck: Number.POSITIVE_INFINITY,
  requestsRecentBacklog: true,
  forgetsDropped: true,
  tellsOfRequests: false,
} as const

export const SUBSCRIPTION_SOURCE_READERS: Record<SubscriptionSource, SubscriptionSourceReader> = {
  artist: { ...follow, tellsOfRequests: false, read: readArtist },
  author: { ...follow, tellsOfRequests: true, read: readAuthor },
  series: { ...follow, tellsOfRequests: false, read: readSeriesSeasons },
  list: {
    ...titles,
    read: (deps, _env, [subscription]) => (subscription ? readList(deps, subscription) : Promise.resolve(null)),
    nextCheckAt: (subscription, now) => now + FREQUENCY_MS[subscription.frequency ?? 'daily'],
  },
  account: {
    ...titles,
    read: (deps, env, [subscription]) => (subscription ? readAccount(deps, env, subscription) : Promise.resolve(null)),
    nextCheckAt: () => null,
  },
  playlist: {
    requestsPerCheck: 0,
    requestsRecentBacklog: false,
    forgetsDropped: false,
    tellsOfRequests: false,
    read: (deps, _env, [subscription]) => (subscription ? readPlaylist(deps, subscription) : Promise.resolve(null)),
    nextCheckAt: () => null,
  },
}

async function readArtist(deps: Deps, _env: Env | null, subscriptions: SubscriptionRecord[]): Promise<SourceRead> {
  const [first] = subscriptions
  const artistId = first ? airMetaIdOf(first.sourceKey, 'artist') : null
  if (!first || !artistId) return { works: [], complete: true, unmatched: 0 }
  const artist = await deps.artistAlbums.read(artistId)
  const artistName = artist.name ?? artistId
  const works: SubscribedWork[] = []
  for (const album of artist.albums.filter(isStudioAlbumOrEp)) {
    const albumId = airMetaIdOf(album.mediaKey, 'album')
    if (!albumId) continue
    const imageUrl = album.coverArt.frontThumbnailUrl ?? album.coverArt.frontUrl ?? null
    const card: CatalogCard = {
      title: album.title,
      ...(Number(album.releaseYear) > 0 ? { year: Number(album.releaseYear) } : {}),
      ...(album.firstReleaseDate ? { premiereDate: album.firstReleaseDate } : {}),
      details: { creators: [artistName], ...(imageUrl ? { posterPath: imageUrl } : {}) },
    }
    const itemId = await itemFor(deps, albumKey(albumId), () =>
      deps.libraryCatalog.describe({
        collection: 'music',
        items: [
          { key: artistKey(artistId), card: { title: artistName } },
          { key: albumKey(albumId), card },
        ],
      }),
    )
    works.push({
      itemId,
      title: album.title,
      seasonNumber: null,
      request: { mediaKey: album.mediaKey },
      mark: null,
      at: album.firstReleaseDate ?? null,
      isNew: (subscription) =>
        Boolean(album.firstReleaseDate && album.firstReleaseDate >= isoDate(subscription.createdAt)),
    })
  }
  return { works, complete: true, unmatched: 0 }
}

async function readAuthor(
  deps: Deps,
  _env: Env | null,
  subscriptions: SubscriptionRecord[],
): Promise<SourceRead | null> {
  const [first] = subscriptions
  const authorId = first ? bookAuthorIdFromKey(first.sourceKey) : null
  if (!authorId) return { works: [], complete: true, unmatched: 0 }
  const every = subscriptions.some((subscription) => subscription.action === 'request' && subscription.scope === 'all')
  const books = await readAuthorWorks(deps, authorId, every ? 'all' : 'new')
  if (!books) return null
  const works: SubscribedWork[] = []
  for (const book of books) {
    const ebook = bookKey(book.mediaKey, 'ebook')
    const audiobook = bookKey(book.mediaKey, 'audiobook')
    if (!ebook || !audiobook) continue
    const card: CatalogCard = {
      title: book.title,
      ...(book.firstPublishYear ? { year: book.firstPublishYear } : {}),
      details: { creators: book.authors, ...(book.coverUrl ? { posterPath: book.coverUrl } : {}) },
    }
    works.push({
      itemId: await deps.mediaKinds.book.library.itemOf(deps, book.mediaKey, { card }),
      title: book.title,
      seasonNumber: null,
      request: { mediaKey: book.mediaKey },
      heldKeys: [ebook, audiobook],
      mark: null,
      at: null,
      isNew: (subscription) =>
        subscription.checkedAt !== null &&
        book.firstPublishYear !== null &&
        book.firstPublishYear >= new Date(subscription.createdAt).getUTCFullYear(),
    })
  }
  return { works, complete: true, unmatched: 0 }
}

async function readSeriesSeasons(
  deps: Deps,
  _env: Env | null,
  subscriptions: SubscriptionRecord[],
  now: number,
): Promise<SourceRead> {
  const [first] = subscriptions
  const tmdb = first ? parseTmdbMediaKey(first.sourceKey) : null
  if (!first || tmdb?.kind !== 'tv') return { works: [], complete: true, unmatched: 0 }
  const series = await readSeries(deps, first.sourceKey)
  const aired = new Set(airedSeasons(series.seasons, now))
  const works: SubscribedWork[] = []
  for (const season of series.seasons) {
    if (!aired.has(season.seasonNumber)) continue
    const key: CatalogKey = {
      type: 'Season',
      series: { provider: PROVIDERS.tmdbTv, externalId: String(tmdb.tmdbId) },
      seasonNumber: season.seasonNumber,
    }
    const card: CatalogCard = {
      title: season.title || `Season ${season.seasonNumber}`,
      ...(season.airDate ? { premiereDate: season.airDate, year: Number(season.airDate.slice(0, 4)) } : {}),
      ...(season.posterUrl ? { details: { posterPath: season.posterUrl } } : {}),
    }
    const itemId = await itemFor(deps, key, () =>
      deps.libraryCatalog.describe({
        collection: 'tvshows',
        items: [
          { key: seriesKey(tmdb.tmdbId), card: { title: series.display.title } },
          { key, indexNumber: season.seasonNumber, card },
        ],
      }),
    )
    const airDate = season.airDate
    works.push({
      itemId,
      title: series.display.title,
      seasonNumber: season.seasonNumber,
      request: { mediaKey: first.sourceKey, seasonNumber: season.seasonNumber },
      mark: null,
      at: airDate,
      isNew: (subscription) => airDate !== null && airDate > isoDate(subscription.createdAt),
    })
  }
  return { works, complete: true, unmatched: 0 }
}

export interface ListedTitle extends TmdbTitleRef {
  status: ImportedStatus
  at: string | null
}

async function readList(deps: Deps, subscription: SubscriptionRecord): Promise<SourceRead> {
  const ref = parseListKey(subscription.sourceKey)
  if (!ref) throw new Error('This list cannot be read.')
  const fetched = await fetchList(deps, ref.provider, ref.externalId)
  const slugs = fetched.entries.flatMap((entry) => (entry.type === 'letterboxd' ? [entry.slug] : []))
  const part = newPart()
  const matched = await matchFilms(
    deps,
    slugs.map((id) => ({ source: 'letterboxd', id })),
    part,
  )
  const listed: ListedTitle[] = []
  for (const entry of fetched.entries) {
    if (entry.type === 'tmdb') listed.push({ kind: entry.kind, tmdbId: entry.tmdbId, status: 'saved', at: null })
    else {
      const title = matched.get(`letterboxd:${entry.slug}`)
      if (title) listed.push({ ...title, status: 'saved', at: null })
    }
  }
  const { works, unmatched } = await titleWorks(deps, listed, part)
  return {
    works,
    complete: matched.pending === 0 && part.deferred.size === 0,
    unmatched: matched.unmatched + unmatched,
    pending: matched.pending,
    remaining: part.deferred.size,
    title: fetched.title || undefined,
  }
}

async function fetchList(
  deps: Deps,
  provider: ImportListProvider,
  externalId: string,
): Promise<{ title: string; entries: ImportListEntry[] }> {
  if (provider !== 'tmdb') return deps.importListFetcher.fetch(provider, externalId)
  const found = await deps.mediaProvider.list(await resolveSourceTarget(deps, 'tmdb'), externalId)
  if (!found) throw new Error('The list was not found. Is it public?')
  return { title: found.name, entries: found.items.map((item) => ({ type: 'tmdb', ...item })) }
}

export function listKey(provider: ImportListProvider, externalId: string): string {
  return `${provider}:${externalId}`
}

export function parseListKey(key: string): { provider: ImportListProvider; externalId: string } | null {
  const at = key.indexOf(':')
  const provider = key.slice(0, at)
  if (at < 0 || (provider !== 'letterboxd' && provider !== 'tmdb' && provider !== 'mdblist')) return null
  return { provider, externalId: key.slice(at + 1) }
}

async function readAccount(deps: Deps, env: Env | null, subscription: SubscriptionRecord): Promise<SourceRead> {
  const connector = subscription.connectorId
    ? await deps.connectorsRepo.get(subscription.userId, subscription.connectorId)
    : null
  if (!connector) throw new Error('Connector was not found.')
  if (connector.kind === 'trakt') {
    if (!env) throw new Error('Trakt is read with the instance secrets.')
    const listed = await readTraktTitles(deps, env, connector)
    const part = newPart()
    const { works, unmatched } = await titleWorks(deps, listed, part)
    return { works, complete: part.deferred.size === 0, unmatched, remaining: part.deferred.size }
  }
  if (connector.kind !== 'douban') throw new Error(`${connector.kind} lists no films.`)
  const entries = await deps.libraryImporters.douban.fetchEntries(connector.externalAccountId)
  const part = newPart()
  const matched = await matchFilms(
    deps,
    entries.map((entry) => ({ source: 'douban', id: entry.sourceId })),
    part,
  )
  const listed: ListedTitle[] = []
  for (const entry of entries) {
    const title = matched.get(`douban:${entry.sourceId}`)
    if (title) listed.push({ ...title, status: entry.status === 'collect' ? 'watched' : 'saved', at: entry.markedAt })
  }
  const { works, unmatched } = await titleWorks(deps, listed, part)
  return {
    works,
    complete: matched.pending === 0 && part.deferred.size === 0,
    unmatched: matched.unmatched + unmatched,
    pending: matched.pending,
    remaining: part.deferred.size,
  }
}

const FILM_ID_PROVIDERS = { douban: PROVIDERS.doubanFilm, letterboxd: PROVIDERS.letterboxdFilm } as const

async function matchFilms(
  deps: Deps,
  queries: Array<{ source: 'douban' | 'letterboxd'; id: string }>,
  part: Part,
): Promise<{ get(ref: string): TmdbTitleRef | undefined; unmatched: number; pending: number }> {
  const unique = [...new Map(queries.map((query) => [`${query.source}:${query.id}`, query])).values()]
  const found = new Map<string, TmdbTitleRef>()
  let unmatched = 0
  let pending = 0
  const corrections = new Map<string, string | null>()
  for (const source of ['douban', 'letterboxd'] as const) {
    if (!unique.some((query) => query.source === source)) continue
    for (const row of await deps.subscriptionsRepo.filmMatchCorrections(source)) {
      corrections.set(`${source}:${row.sourceId}`, row.mediaKey)
    }
  }
  const uncorrected: typeof unique = []
  for (const query of unique) {
    const ref = `${query.source}:${query.id}`
    if (!corrections.has(ref)) {
      uncorrected.push(query)
      continue
    }
    const title = parseTmdbMediaKey(corrections.get(ref) ?? '')
    if (title) found.set(ref, { kind: title.kind, tmdbId: title.tmdbId })
    else unmatched += 1
  }
  const known = new Map<string, string>()
  for (const source of ['douban', 'letterboxd'] as const) {
    const ids = uncorrected.filter((query) => query.source === source).map((query) => query.id)
    if (ids.length === 0) continue
    const items = await deps.libraryCatalog.itemsByExternalIds(FILM_ID_PROVIDERS[source], ids)
    for (const [id, itemId] of items) known.set(`${source}:${id}`, itemId)
  }
  const views = await deps.libraryCatalog.views([...new Set(known.values())])
  for (const [ref, itemId] of known) {
    const title = parseTmdbMediaKey(views.get(itemId)?.mediaKey ?? '')
    if (title) found.set(ref, { kind: title.kind, tmdbId: title.tmdbId })
  }
  const asked = uncorrected.filter((query) => !found.has(`${query.source}:${query.id}`))
  if (asked.length > 0) {
    if (!deps.filmIds) throw new Error('AirMeta, which matches these films to TMDB, is not available.')
    const answers = await deps.filmIds.match(asked)
    for (const [index, query] of asked.entries()) {
      const answer = answers[index]
      if (answer) {
        const placed = await titleItem(deps, answer, part)
        if (placed === 'deferred') continue
        if (placed === 'gone') {
          unmatched += 1
          continue
        }
        found.set(`${query.source}:${query.id}`, answer)
        await deps.libraryCatalog.addExternalIds(placed.itemId, [
          { provider: FILM_ID_PROVIDERS[query.source], externalId: query.id },
        ])
      } else if (answer === null) unmatched += 1
      else pending += 1
    }
  }
  return { get: (ref) => found.get(ref), unmatched, pending }
}

/** [spec: imports/long-list-in-parts] */
interface Part {
  left: number
  deferred: Set<string>
}

function newPart(): Part {
  return { left: NEW_TITLES_PER_READ, deferred: new Set() }
}

type TitleItemResult = { itemId: string } | 'deferred' | 'gone'

async function titleItem(deps: Deps, title: TmdbTitleRef, part: Part): Promise<TitleItemResult> {
  const mediaKey = buildTmdbMediaKey(title.kind, title.tmdbId)
  const key = title.kind === 'movie' ? movieKey(title.tmdbId) : seriesKey(title.tmdbId)
  const known = await deps.libraryCatalog.find(key)
  if (known) return { itemId: known }
  if (part.left === 0) {
    part.deferred.add(mediaKey)
    return 'deferred'
  }
  part.left -= 1
  try {
    return { itemId: await deps.mediaKinds.video.library.itemOf(deps, mediaKey) }
  } catch (error) {
    if (error instanceof UpstreamNotFoundError) {
      part.left += 1
      return 'gone'
    }
    throw error
  }
}

async function titleWorks(
  deps: Deps,
  listed: ListedTitle[],
  part: Part,
): Promise<{ works: SubscribedWork[]; unmatched: number }> {
  const works: SubscribedWork[] = []
  let unmatched = 0
  for (const title of listed) {
    const mediaKey = buildTmdbMediaKey(title.kind, title.tmdbId)
    const key = title.kind === 'movie' ? movieKey(title.tmdbId) : seriesKey(title.tmdbId)
    const placed = await titleItem(deps, title, part)
    if (placed === 'deferred') continue
    if (placed === 'gone') {
      unmatched += 1
      continue
    }
    works.push({
      itemId: placed.itemId,
      title: mediaKey,
      seasonNumber: null,
      request: { mediaKey, ...(title.kind === 'tv' ? { seasonNumber: LIST_SEASON_NUMBER } : {}) },
      heldKeys: [key],
      mark: { status: title.status, resource: { mediaKey, kind: title.kind } },
      at: title.at,
      isNew: () => true,
    })
  }
  return { works, unmatched }
}

async function readPlaylist(deps: Deps, subscription: SubscriptionRecord): Promise<SourceRead> {
  if (!subscription.listId) return { works: [], complete: true, unmatched: 0 }
  const entries = await deps.playlistsRepo.songs(subscription.listId)
  const works = entries.map(({ song }): SubscribedWork => {
    return {
      itemId: song.id,
      title: song.title,
      seasonNumber: null,
      request: null,
      mark: null,
      at: null,
      isNew: () => true,
    }
  })
  return { works, complete: true, unmatched: 0 }
}

async function itemFor(deps: Deps, key: CatalogKey, describe: () => Promise<string[]>): Promise<string> {
  const known = await deps.libraryCatalog.find(key)
  if (known) return known
  const ids = await describe()
  return ids.at(-1) as string
}

function isoDate(epochMs: number): string {
  return new Date(epochMs).toISOString().slice(0, 10)
}
