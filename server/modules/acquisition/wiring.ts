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
import { createReleaseRefusalsRepo } from './repos/release-refusals'
import { createSealedReleaseSearchesRepo } from './repos/release-searches'
import { createShareTransfersRepo } from './repos/share-transfers'
import { withLiveDownloaders, withLiveDownloads } from './usecases/live-events'

export { createDownloaderHubGateway } from './gateways/downloader-hub'
export { createDownloadUploadsRepo } from './repos/download-uploads'
export { createDownloadersRepo } from './repos/downloaders'
export { createDownloadsRepo } from './repos/downloads'
export { createIndexersRepo } from './repos/indexers'
export { createReleaseSearchesRepo } from './repos/release-searches'
export { createShareTransfersRepo } from './repos/share-transfers'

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
    releaseSearchesRepo: createSealedReleaseSearchesRepo(db, sealer),
    shareTransfersRepo: createShareTransfersRepo(db, sealer),
    releaseRefusalsRepo: createReleaseRefusalsRepo(db),
  }
}
export { downloadSourceContentGateway } from './gateways/download-source-content'
export { createStreamBuffer } from './gateways/stream-buffer'

export { expiredPauses, queuedHostedDownloads } from './repos/downloads'
