import { pageRepresentation, setPageLinks } from '@server/kernel/http'
import { type AirMetaKind, buildTmdbMediaKey, parseAirMetaKey, parseEditionKey, parseMediaKey } from '@shared/media-key'
import type { BookSearchItem, MediaSearchItem, MusicChartItem, ResourcePage } from '@shared/types/metadata'
import type { MusicSearchItem } from '@shared/types/views'
import type { Context } from 'hono'
import type { ViewsEnv } from './env'

const AIRMETA_COLLECTIONS: Record<AirMetaKind, string> = {
  artist: 'artists',
  album: 'albums',
  song: 'recordings',
  book: 'books',
  author: 'book-authors',
}

type CatalogSummary = MediaSearchItem | BookSearchItem | MusicSearchItem | MusicChartItem

export function catalogItem<T extends CatalogSummary>(c: Context<ViewsEnv>, item: T) {
  const mediaKey = 'mediaKey' in item ? item.mediaKey : buildTmdbMediaKey(item.kind, item.id)
  const parts = parseMediaKey(mediaKey)
  const airmeta = parseAirMetaKey(mediaKey)
  const collection =
    parts?.provider === 'tmdb'
      ? parts.resourceType === 'movie'
        ? 'movies'
        : 'series'
      : airmeta
        ? AIRMETA_COLLECTIONS[airmeta.kind]
        : parts?.provider === 'openlibrary' || parts?.provider === 'doubanbook' || parts?.provider === 'isbn'
          ? parts.resourceType === 'edition'
            ? 'book-editions'
            : 'books'
          : parseEditionKey(mediaKey)
            ? 'album-editions'
            : null
  const id = parts?.provider === 'tmdb' ? parts.id : airmeta?.kind === 'author' ? airmeta.id : mediaKey
  const links: Record<string, string> = {}
  if (collection) {
    links.self = catalogHref(c, `/${collection}/${encodeURIComponent(id)}`)
    if ((collection === 'books' && airmeta) || collection === 'albums') links.editions = `${links.self}/editions`
    if (collection === 'series') links.seasons = `${links.self}/seasons`
    if (collection === 'movies' || collection === 'series') {
      links.extras = `${links.self}/extras`
      links.watchLinks = `${links.self}/watch-links`
    }
  }
  if ('releaseMediaKey' in item)
    links.albumEdition = catalogHref(c, `/album-editions/${encodeURIComponent(item.releaseMediaKey)}`)
  return { ...item, mediaKey, links }
}

export function catalogHref(c: Context<ViewsEnv>, path: string) {
  return new URL(`/api/catalog${path}`, c.req.url).toString()
}

export function catalogPage<T extends CatalogSummary>(
  c: Context<ViewsEnv>,
  result: ResourcePage<T>,
  pageSize: number,
  exactTotals = true,
) {
  const items = result.results.map((item) => catalogItem(c, item))
  if (!exactTotals) return { items, pagination: { page: result.page, pageSize } }
  setPageLinks(c, { page: result.page, pageSize }, result.totalResults)
  return pageRepresentation(items, result.page, pageSize, result.totalResults, result.totalPages)
}
