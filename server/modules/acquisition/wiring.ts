import type { createDb } from '@server/db/client'
import type { LiveEventsGateway, SecretSealer } from '@server/modules/platform'
import { createDownloaderHubGateway } from './gateways/downloader-hub'
import { downloaderGateways } from './gateways/downloaders'
import { indexerGateways } from './gateways/indexers'
import { createNodeProofVerifier } from './gateways/node-proof'
import type { Acquisition } from './ports'
import { createDownloadUploadsRepo } from './repos/download-uploads'
import { createDownloadersRepo } from './repos/downloaders'
import { createDownloadsRepo } from './repos/downloads'
import { createHostedUsageRepo } from './repos/hosted-usage'
import { createIndexerChecksRepo } from './repos/indexer-checks'
import { createIndexersRepo } from './repos/indexers'
import { createMusicSourcesRepo } from './repos/music-sources'
import { createReleaseSearchesRepo } from './repos/release-searches'
import { createSongAvailabilityRepo } from './repos/song-availability'
import { withLiveDownloaders, withLiveDownloads } from './usecases/live-events'

export { createDownloaderHubGateway } from './gateways/downloader-hub'
export { createDownloadUploadsRepo } from './repos/download-uploads'
export { createDownloadersRepo } from './repos/downloaders'
export { createDownloadsRepo } from './repos/downloads'
export { createIndexersRepo } from './repos/indexers'
export { createMusicSourcesRepo } from './repos/music-sources'
export { createReleaseSearchesRepo } from './repos/release-searches'

export function createAcquisition(
  db: ReturnType<typeof createDb>,
  sealer: SecretSealer,
  hub: Parameters<typeof createDownloaderHubGateway>[0] | undefined,
  live?: LiveEventsGateway,
): Acquisition {
  return {
    downloadsRepo: withLiveDownloads(createDownloadsRepo(db), live),
    downloadUploadsRepo: createDownloadUploadsRepo(db),
    downloadersRepo: withLiveDownloaders(createDownloadersRepo(db, sealer), live),
    downloaderHub: hub ? createDownloaderHubGateway(hub) : undefined,
    downloaderGateways,
    nodeProofVerifier: createNodeProofVerifier(),
    hostedUsageRepo: createHostedUsageRepo(db),
    indexersRepo: createIndexersRepo(db, sealer),
    indexerChecksRepo: createIndexerChecksRepo(db),
    indexerGateways,
    musicSourcesRepo: createMusicSourcesRepo(db),
    songAvailabilityRepo: createSongAvailabilityRepo(db),
    releaseSearchesRepo: createReleaseSearchesRepo(db),
  }
}
export { downloadSourceContentGateway } from './gateways/download-source-content'
export { createStreamBuffer } from './gateways/stream-buffer'
export { createMusicPlatformRegistry, musicIndex } from './providers/music-platforms/registry'
