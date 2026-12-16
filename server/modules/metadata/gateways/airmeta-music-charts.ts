import { airMetaKey, editionKey } from '@shared/media-key'
import type { MusicChartItem, ResourcePage } from '@shared/types/metadata'
import {
  type ListenBrainzChartProvider,
  type MusicChartPaging,
  type MusicChartProvider,
  type MusicCountryChartProvider,
  MusicProviderError,
  type SpotifyChartProvider,
} from '../ports'
import { readAirMetaAnswer } from './airmeta-covers'
import { AIRMETA_ORIGIN, throwIfMetadataBusy } from './metadata-cloud'

type Source = 'deezer' | 'applemusic' | 'spotify' | 'listenbrainz'
type Chart = 'tracks' | 'albums' | 'artists' | 'new-releases' | 'songs'
type Paging = { page: number; pageSize: number }
interface ChartEntry {
  rank: number
  releaseDate?: string | null
  releaseType?: MusicChartItem['releaseType']
  standing?: MusicChartItem['standing']
  releaseMbid?: string | null
  listenCount?: number | null
  source: Source
  type: MusicChartItem['resourceType']
  id: string
  title: string | null
  artist: string | null
  imageUrl: string | null
  airmeta: { song: string | null; album: string | null; artist: string | null } | null
}

export function artworkAt(url: string | null | undefined, size: number): string | null {
  return url?.replace(/\/\d+x\d+bb\.(jpg|png|webp)$/, `/${size}x${size}bb.$1`) ?? null
}

const kindOf = { track: 'song', album: 'album', artist: 'artist' } as const

function toItem(entry: ChartEntry): MusicChartItem {
  const { source, type, id, artist } = entry
  const provider = source === 'spotify' ? 'kworb' : source
  const mediaKey = `${provider}:${type}:${id}`
  const fallbackKey =
    source === 'listenbrainz'
      ? type === 'album'
        ? editionKey(id)
        : airMetaKey(kindOf[type], `mb-${id.toLowerCase()}`)
      : `${source}:${type}:${id}`
  const airmetaId = entry.airmeta?.[kindOf[type]]
  const title = (type === 'artist' ? artist : entry.title) ?? id
  const apple = source === 'applemusic'
  const suffix = apple && type === 'album' ? /\s+-\s+(Single|EP)$/.exec(title) : null
  const imageUrl = /\/images\/(cover|artist)\/\//.test(entry.imageUrl ?? '') ? null : entry.imageUrl
  return {
    mediaKey,
    provider,
    rank: entry.rank,
    releaseMbid: entry.releaseMbid,
    listenCount: entry.listenCount,
    resourceType: type,
    pageKey: airmetaId ? airMetaKey(kindOf[type], airmetaId) : fallbackKey,
    title: suffix ? title.slice(0, suffix.index) : title,
    artist: type === 'artist' ? null : artist,
    albumTitle: null,
    releaseType:
      entry.releaseType === undefined
        ? type === 'album'
          ? suffix?.[1] === 'EP'
            ? 'ep'
            : suffix
              ? 'single'
              : 'album'
          : null
        : entry.releaseType,
    releaseDate: entry.releaseDate ?? null,
    explicit: false,
    imageUrl: apple ? artworkAt(imageUrl, 1000) : imageUrl,
    thumbnailUrl: apple ? artworkAt(imageUrl, 400) : imageUrl,
    standing: entry.standing ?? null,
  }
}

export function createAirMetaMusicCharts(
  origin: string = AIRMETA_ORIGIN,
  fetchImpl: typeof fetch = fetch,
): {
  deezer: MusicChartProvider
  appleMusic: MusicCountryChartProvider
  spotify: SpotifyChartProvider
  listenBrainz: ListenBrainzChartProvider
} {
  async function read(source: Source, chart: Chart, selector: Record<string, string>, paging: MusicChartPaging) {
    const query = new URLSearchParams({ ...selector, page: String(paging.page), pageSize: String(paging.pageSize) })
    if (paging.language) query.set('lang', paging.language)
    const url = new URL(`/api/music/charts/${source}-${chart}?${query}`, origin)
    const response = await fetchImpl(url, {
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(15_000),
    })
    await throwIfMetadataBusy(response, url, origin)
    if (!response.ok) {
      await response.body?.cancel()
      const code = source === 'applemusic' ? 'APPLE_MUSIC_FAILED' : `${source.toUpperCase()}_FAILED`
      throw new MusicProviderError(`Chart could not be read (${response.status})`, 502, code)
    }
    const { items, pagination } = (await readAirMetaAnswer(response, url)) as {
      items: ChartEntry[]
      pagination: Paging & { total: number; totalPages: number }
    }
    return {
      results: items.map(toItem),
      page: pagination.page,
      totalResults: pagination.total,
      totalPages: Math.max(1, pagination.totalPages),
    } satisfies ResourcePage<MusicChartItem>
  }

  return {
    deezer: {
      chart: ({ kind, genreId, ...paging }) => read('deezer', kind, { genre: String(genreId) }, paging),
      newReleases: (paging) => read('deezer', 'new-releases', { genre: '0' }, paging),
    },
    spotify: {
      chart: ({ country, ...paging }) => read('spotify', 'songs', { country }, paging),
    },
    listenBrainz: {
      chart: ({ kind, range, ...paging }) => read('listenbrainz', kind, { range }, paging),
    },
    appleMusic: {
      chart: ({ country, kind, ...paging }) =>
        read('applemusic', kind === 'songs' ? 'tracks' : 'albums', { country: country.toLowerCase() }, paging),
    },
  }
}
