import { readEpisode } from '@server/kernel/domain/media-file'
import type { DownloadRecord, DownloadWorkSource } from '@server/modules/acquisition'
import { type CatalogItemView, titleCards } from '@server/modules/library'
import { parseAirMetaKey, parseTmdbMediaKey } from '@shared/media-key'
import { releaseSeasons } from '@shared/release-season'
import type { DownloadWork, DownloadWorkKind } from '@shared/types/acquisition'
import type { MediaSearchItem } from '@shared/types/metadata'
import type { Deps } from './deps'

type CatalogKind = Extract<DownloadWorkKind, 'book' | 'album' | 'song'>

const CATALOG_KINDS: Partial<Record<CatalogItemView['type'], CatalogKind>> = {
  MusicAlbum: 'album',
  Audio: 'song',
  Book: 'book',
  AudioBook: 'book',
}

export async function downloadWorks(
  deps: Deps,
  downloads: readonly DownloadWorkSource[],
): Promise<Map<string, DownloadWork>> {
  const titles = downloads.flatMap((download) => {
    const title = parseTmdbMediaKey(workKeyOf(download))
    return title ? [title] : []
  })
  const catalogKeys = [...new Set(downloads.map(workKeyOf).filter((key) => catalogKindOfKey(key) !== null))]
  const [cards, itemIds] = await Promise.all([
    titleCards(deps, titles),
    catalogKeys.length > 0 ? deps.libraryCatalog.itemIdsOf(catalogKeys) : new Map<string, string[]>(),
  ])
  const views = await deps.libraryCatalog.views([...itemIds.values()].flat())
  const works = new Map<string, DownloadWork>()
  for (const download of downloads) {
    const mediaKey = workKeyOf(download)
    const card = cards.get(mediaKey)
    const held = (itemIds.get(mediaKey) ?? []).flatMap((id) => {
      const view = views.get(id)
      const kind = view ? CATALOG_KINDS[view.type] : undefined
      return view && kind ? [catalogWork(mediaKey, view, kind)] : []
    })
    const work = card
      ? videoWork(download, mediaKey, card)
      : (held[0] ?? requestedWork(download, mediaKey) ?? labelledWork(download, mediaKey))
    if (work) works.set(download.id, work)
  }
  return works
}

export async function worksOfDownloads(
  deps: Deps,
  records: ReadonlyArray<Pick<DownloadRecord, 'id' | 'resourceKey' | 'requestId' | 'spec' | 'resultName'>>,
): Promise<Map<string, DownloadWork>> {
  if (records.length === 0) return new Map()
  const requests = new Map(
    (await deps.requestsRepo.listByDownloads(records.map((record) => record.id))).map((request) => [
      request.id,
      request,
    ]),
  )
  return downloadWorks(
    deps,
    records.map((record) => ({
      id: record.id,
      resourceKey: record.resourceKey,
      name: record.spec.title ?? record.resultName ?? '',
      label: record.spec.work ?? null,
      request: record.requestId ? (requests.get(record.requestId) ?? null) : null,
    })),
  )
}

function workKeyOf(download: DownloadWorkSource): string {
  return download.request?.mediaKey ?? download.resourceKey
}

function catalogKindOfKey(mediaKey: string): CatalogKind | null {
  const kind = parseAirMetaKey(mediaKey)?.kind
  return kind === 'album' || kind === 'song' || kind === 'book' ? kind : null
}

function videoWork(download: DownloadWorkSource, mediaKey: string, card: MediaSearchItem): DownloadWork {
  const episode = card.kind === 'tv' ? readEpisode(download.name) : null
  const seasons = releaseSeasons(download.name)
  const seasonNumber =
    card.kind === 'tv'
      ? (download.request?.seasonNumber ??
        episode?.seasonNumber ??
        (seasons.length === 1 ? (seasons[0] ?? null) : null))
      : null
  return {
    kind: card.kind === 'movie' ? 'film' : episode ? 'episode' : 'series',
    mediaKey,
    title: card.title,
    creators: [],
    year: card.releaseYear,
    imageUrl: card.posterUrl,
    backdropUrl: card.backdropUrl,
    overview: card.overview || null,
    seasonNumber,
    episodeNumber: episode?.episodeNumber ?? null,
  }
}

function catalogWork(mediaKey: string, view: CatalogItemView, kind: CatalogKind): DownloadWork {
  return { ...emptyWork(kind, mediaKey, view.title), creators: view.creators, year: view.year, imageUrl: view.imageUrl }
}

function requestedWork(download: DownloadWorkSource, mediaKey: string): DownloadWork | null {
  const { request } = download
  if (!request?.display.title) return null
  const kind = keyKindOf(mediaKey)
  if (!kind) return null
  return {
    ...emptyWork(kind, mediaKey, request.display.title),
    year: request.display.year,
    imageUrl: request.display.imageUrl,
    seasonNumber: request.seasonNumber,
  }
}

function labelledWork(download: DownloadWorkSource, mediaKey: string): DownloadWork | null {
  const { label } = download
  const kind = label ? keyKindOf(mediaKey) : null
  if (!label || !kind) return null
  return { ...emptyWork(kind, mediaKey, label.title), creators: label.creators, imageUrl: label.imageUrl }
}

function keyKindOf(mediaKey: string): DownloadWorkKind | null {
  const title = parseTmdbMediaKey(mediaKey)
  if (title) return title.kind === 'movie' ? 'film' : 'series'
  return catalogKindOfKey(mediaKey)
}

function emptyWork(kind: DownloadWorkKind, mediaKey: string, title: string): DownloadWork {
  return {
    kind,
    mediaKey,
    title,
    creators: [],
    year: null,
    imageUrl: null,
    backdropUrl: null,
    overview: null,
    seasonNumber: null,
    episodeNumber: null,
  }
}
