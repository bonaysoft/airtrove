import { isDownloaderSetUp } from '@server/modules/acquisition'
import { HOSTED_DOWNLOADER_KIND } from '@shared/types/acquisition'
import type { OnboardingStatus } from '@shared/types/views'
import type { Deps } from './deps'

export async function getOnboardingStatus(deps: Deps): Promise<OnboardingStatus> {
  const [downloaders, indexers, storagesPage] = await Promise.all([
    deps.downloadersRepo.list(),
    deps.indexersRepo.list(),
    deps.storagesRepo?.list({ page: 1, pageSize: 100 }),
  ])

  const setUp = downloaders.filter(isDownloaderSetUp)
  const hosted = setUp.some((item) => item.kind === HOSTED_DOWNLOADER_KIND)
  const selfHostedCount = setUp.filter((item) => item.kind !== HOSTED_DOWNLOADER_KIND).length

  const enabledIndexers = indexers.filter((item) => item.enabled)
  const indexerDone = enabledIndexers.length > 0

  const enabledStorages = storagesPage ? storagesPage.items.filter((item) => item.isEnabled) : null
  const storageCount = enabledStorages ? enabledStorages.length : 0
  const healthyStorageCount = enabledStorages
    ? enabledStorages.filter((item) => item.healthStatus === 'online').length
    : 0
  const storageDone = storageCount > 0

  return {
    required: !indexerDone || !storageDone,
    steps: {
      downloader: { done: hosted || selfHostedCount > 0, hosted, selfHostedCount },
      indexer: { done: indexerDone, count: enabledIndexers.length },
      storage: { done: storageDone, count: storageCount, healthyCount: healthyStorageCount },
    },
  }
}
