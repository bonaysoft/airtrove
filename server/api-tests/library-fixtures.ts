import { env } from 'cloudflare:test'
import { createDb } from '@server/db/client'
import {
  type CatalogCard,
  type CatalogKey,
  type CatalogNode,
  episodeKey,
  type FilePlacement,
  type LibraryFileRecord,
  movieKey,
  PROVIDERS,
  seriesKey,
} from '@server/modules/library'
import { createLibrary, LIBRARIES } from '@server/modules/library/wiring'
import { createShelf } from '@server/modules/shelf/wiring'
import { createPlugins } from '@server/plugins'
import { generateId, makeSortTitle } from '@tftt/airfin-core'

export function testLibrary() {
  return createLibrary(createDb(env), createPlugins())
}

export function testShelf() {
  return createShelf(createDb(env), testLibrary(), undefined, createPlugins(), { images: undefined, origin: undefined })
}

export async function fileObject(
  placement: FilePlacement,
  object: { storageId: string; objectKey: string; fileName?: string; sizeBytes?: number },
): Promise<LibraryFileRecord> {
  return testLibrary().libraryCatalog.file(placement, {
    storageId: object.storageId,
    key: object.objectKey,
    path: object.objectKey,
    name: object.fileName ?? object.objectKey.split('/').pop() ?? object.objectKey,
    sizeBytes: object.sizeBytes ?? 100,
  })
}

export async function fileVideo(input: {
  storageId: string
  tmdbId: number
  mediaType: 'movie' | 'series'
  season?: number
  episode?: number
  fileName: string
  objectKey?: string
  sizeBytes?: number
  imdbId?: string
  card?: Partial<CatalogCard>
  createdAt?: number
}): Promise<LibraryFileRecord & { objectKey: string }> {
  const objectKey = input.objectKey ?? `library/${crypto.randomUUID()}/${input.fileName}`
  const externalIds = input.imdbId ? [{ provider: PROVIDERS.imdb, externalId: input.imdbId }] : []
  const title: CatalogNode = {
    key: input.mediaType === 'movie' ? movieKey(input.tmdbId) : seriesKey(input.tmdbId),
    card: { title: `Title ${input.tmdbId}`, ...input.card },
    externalIds,
  }
  const items: CatalogNode[] = [title]
  if (input.mediaType === 'series' && input.season !== undefined) {
    const season: CatalogKey = {
      type: 'Season',
      series: { provider: PROVIDERS.tmdbTv, externalId: String(input.tmdbId) },
      seasonNumber: input.season,
    }
    items.push({ key: season, indexNumber: input.season, card: { title: `Season ${input.season}` } })
    if (input.episode !== undefined) {
      items.push({
        key: episodeKey(input.tmdbId, input.season, input.episode),
        indexNumber: input.episode,
        parentIndexNumber: input.season,
        card: { title: `Episode ${input.episode}` },
      })
    }
  }
  const file = await fileObject(
    { collection: input.mediaType === 'movie' ? 'movies' : 'tvshows', items },
    { storageId: input.storageId, objectKey, fileName: input.fileName, sizeBytes: input.sizeBytes },
  )
  if (input.createdAt !== undefined) {
    await env.DB.prepare('UPDATE jf_media_files SET created_at = ? WHERE id = ?').bind(input.createdAt, file.id).run()
  }
  return { ...file, objectKey }
}

export async function describeTitle(
  mediaType: 'movie' | 'series',
  tmdbId: number,
  card: Partial<CatalogCard>,
): Promise<boolean> {
  return testLibrary().libraryCatalog.refreshCard(mediaType === 'movie' ? movieKey(tmdbId) : seriesKey(tmdbId), card)
}

export async function saveFilms(userId: string, films: Array<{ tmdbId: number; premiereDate: string }>): Promise<void> {
  const now = Date.now()
  const rows = films.map(({ tmdbId, premiereDate }) => ({
    itemId: generateId(),
    externalIdId: generateId(),
    tmdbId,
    premiereDate,
  }))
  const items = rows.map(({ itemId, tmdbId, premiereDate }) => ({
    id: itemId,
    libraryId: LIBRARIES.movies.id,
    type: 'Movie',
    title: `Film ${tmdbId}`,
    sortTitle: makeSortTitle(`Film ${tmdbId}`),
    year: Number(premiereDate.slice(0, 4)),
    premiereDate,
    details: { posterPath: `/film-${tmdbId}.jpg` },
  }))
  const externalIds = rows.map(({ externalIdId, itemId, tmdbId }) => ({
    id: externalIdId,
    itemId,
    provider: PROVIDERS.tmdbMovie,
    externalId: String(tmdbId),
  }))
  const favorites = rows.map(({ itemId }) => ({ userId, itemId }))
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO jf_libraries (id, name, collection_type, storage_id, created_at, updated_at)
       VALUES (?, ?, 'movies', 'library', ?, ?)`,
    ).bind(LIBRARIES.movies.id, LIBRARIES.movies.name, now, now),
    env.DB.prepare(
      `INSERT INTO jf_media_items
         (id, library_id, type, title, sort_title, year, premiere_date, details, created_at, updated_at)
       SELECT json_extract(value, '$.id'), json_extract(value, '$.libraryId'), json_extract(value, '$.type'),
              json_extract(value, '$.title'), json_extract(value, '$.sortTitle'), json_extract(value, '$.year'),
              json_extract(value, '$.premiereDate'), json_extract(value, '$.details'), ?, ?
       FROM json_each(?)`,
    ).bind(now, now, JSON.stringify(items)),
    env.DB.prepare(
      `INSERT INTO jf_media_item_external_ids (id, item_id, provider, external_id, created_at, updated_at)
       SELECT json_extract(value, '$.id'), json_extract(value, '$.itemId'),
              json_extract(value, '$.provider'), json_extract(value, '$.externalId'), ?, ?
       FROM json_each(?)`,
    ).bind(now, now, JSON.stringify(externalIds)),
    env.DB.prepare(
      `INSERT INTO jf_user_playback (user_id, item_id, favorited_at, created_at, updated_at)
       SELECT json_extract(value, '$.userId'), json_extract(value, '$.itemId'), ?, ?, ?
       FROM json_each(?)`,
    ).bind(now, now, now, JSON.stringify(favorites)),
  ])
}

export async function markTitle(input: {
  userId: string
  mediaType: 'movie' | 'series'
  tmdbId: number
  title?: string
  savedAt?: number
  watched?: boolean
}): Promise<string> {
  const library = testLibrary()
  const key = input.mediaType === 'movie' ? movieKey(input.tmdbId) : seriesKey(input.tmdbId)
  const [itemId] = await library.libraryCatalog.describe({
    collection: input.mediaType === 'movie' ? 'movies' : 'tvshows',
    items: [{ key, card: { title: input.title ?? `Title ${input.tmdbId}` } }],
  })
  const shelf = testShelf()
  const at = input.savedAt ?? Date.now()
  await shelf.memberStateRepo.setFavorite(input.userId, itemId as string, at, at)
  if (input.watched) {
    const time = new Date(at).toISOString()
    await shelf.playStateRepo.saveStates(input.userId, [
      {
        itemId: itemId as string,
        positionTicks: 0,
        playCount: 1,
        isPlayed: true,
        lastPlayedAt: time,
        updatedAt: time,
      },
    ])
  }
  return itemId as string
}
