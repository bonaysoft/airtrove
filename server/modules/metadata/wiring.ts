import type { createDb } from '@server/db/client'
import type { SecretSealer, SiteSettings } from '@server/modules/platform'
import { createAirMetaArtistAlbums } from './gateways/airmeta-artist-albums'
import { createAirMetaArtworkCheck } from './gateways/airmeta-artwork'
import { createAirMetaBooks } from './gateways/airmeta-books'
import { createAirMetaFilmIds } from './gateways/airmeta-film-ids'
import { createAirMetaRecordingLyrics } from './gateways/airmeta-lyrics'
import { createAirMetaMusicCharts } from './gateways/airmeta-music-charts'
import { createAirMetaMusicDetail } from './gateways/airmeta-music-detail'
import { createAirMetaMusicGenres } from './gateways/airmeta-music-genres'
import { createAirMetaMusicIds } from './gateways/airmeta-music-ids'
import {
  createAirMetaMultiSearch,
  createAirMetaMusicAlbumBatch,
  createAirMetaMusicSearch,
} from './gateways/airmeta-music-search'
import { AIRMETA_ORIGIN, createAirMetaTransport, type MetadataTransport } from './gateways/airmeta-transport'
import { readDoubanCoverImage } from './gateways/douban-cover'
import { createMetadataCloud } from './gateways/metadata-cloud'
import type { Metadata } from './ports'
import { createAniZipEpisodes } from './providers/anizip'
import { createMetadataAddonsProvider } from './providers/metadata-addons'
import { createTmdbMediaProvider } from './providers/tmdb'
import { createTvmazeAirTimes } from './providers/tvmaze'
import { createMetadataSourcesRepos } from './repos/metadata-sources'
import { holdMetadataCooldown } from './usecases/cooldown'

export { createAirMetaTransport } from './gateways/airmeta-transport'
export { createMetadataSourcesRepos } from './repos/metadata-sources'

type TransportOptions = Parameters<typeof createAirMetaTransport>

export interface MetadataWiring {
  origin?: string
  registration: TransportOptions[1]
  signProof: TransportOptions[2]['signProof']
  cacheListing: boolean
}

export function createMetadataTransport({ origin, registration, signProof }: MetadataWiring): MetadataTransport {
  return createAirMetaTransport(origin ?? AIRMETA_ORIGIN, registration, { signProof })
}

export function createMetadata(
  db: ReturnType<typeof createDb>,
  platform: { siteSettings: SiteSettings; secretSealer: SecretSealer },
  transport: MetadataTransport,
  { cacheListing }: Pick<MetadataWiring, 'cacheListing'>,
): Metadata {
  const metadataCloud = createMetadataCloud(transport.origin, transport.fetch, Date.now, {
    cacheListing,
    onBusy: (seconds) => holdMetadataCooldown(platform, seconds, Date.now()),
  })
  const charts = createAirMetaMusicCharts(transport.origin, transport.fetch)
  const books = createAirMetaBooks(transport.origin, transport.fetch)
  const music = createAirMetaMusicDetail(transport.origin, transport.fetch)
  return {
    ...createMetadataSourcesRepos(db, platform.secretSealer),
    metadataCloud,
    metadataAddons: createMetadataAddonsProvider(transport),
    mediaProvider: createTmdbMediaProvider(metadataCloud, transport),
    bookProvider: books,
    composedBooks: books,
    doubanCover: readDoubanCoverImage,
    musicProvider: music,
    composedMusicSearch: createAirMetaMusicSearch(transport.origin, transport.fetch),
    composedMultiSearch: createAirMetaMultiSearch(transport.origin, transport.fetch),
    musicSearchBatch: createAirMetaMusicAlbumBatch(metadataCloud),
    musicDetail: music,
    musicGenreGraph: createAirMetaMusicGenres(transport),
    checkMusicArtwork: createAirMetaArtworkCheck(transport),
    artistAlbums: createAirMetaArtistAlbums(transport.origin, transport.fetch),
    musicCharts: charts.deezer,
    musicCountryCharts: charts.appleMusic,
    spotifyCharts: charts.spotify,
    listenBrainzCharts: charts.listenBrainz,
    musicIds: createAirMetaMusicIds(metadataCloud, transport),
    recordingLyrics: createAirMetaRecordingLyrics(transport.origin, transport.fetch),
    filmIds: createAirMetaFilmIds(metadataCloud),
    airTimes: createTvmazeAirTimes(transport),
    animeEpisodes: createAniZipEpisodes(transport),
  }
}

export { availableSubtitleSources } from './repos/metadata-sources'
