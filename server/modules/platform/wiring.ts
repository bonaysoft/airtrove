import type { createDb } from '@server/db/client'
import type { Platform } from './index'
import type { JobQueue, LiveEventsGateway, ReleaseCatalog } from './ports'
import { createJobsRepo } from './repos/jobs'
import { createLeasesRepo } from './repos/leases'
import { createSiteSettingsRepo } from './repos/site-settings'
import { withLiveJobs } from './usecases/live-events'
import { createSecretSealer } from './usecases/secret-sealer'
import { createSiteSettings } from './usecases/site-settings'

export { createJobsRepo } from './repos/jobs'
export { createLeasesRepo } from './repos/leases'
export { createSiteSettingsRepo } from './repos/site-settings'

export function createPlatform(
  db: ReturnType<typeof createDb>,
  credentialsSecret: () => string,
  jobQueue: JobQueue,
  live?: LiveEventsGateway,
  releases?: ReleaseCatalog,
  licenseRulesKey?: string,
): Platform {
  const siteSettingsRepo = createSiteSettingsRepo(db)
  const secretSealer = createSecretSealer(credentialsSecret)
  return {
    siteSettings: createSiteSettings(siteSettingsRepo, secretSealer),
    licenseRulesKey,
    siteSettingsRepo,
    secretSealer,
    jobsRepo: withLiveJobs(createJobsRepo(db), live),
    jobQueue,
    leases: createLeasesRepo(db),
    liveEvents: live,
    releases,
  }
}
export { CLOUD_ORIGIN, createCloud, signInstanceProof } from './gateways/cloud'
export { createGitHubReleases, resetReleaseCache } from './gateways/github-releases'
export { createLiveHubGateway } from './gateways/live-hub'

export { stalledEvents } from './repos/jobs'
