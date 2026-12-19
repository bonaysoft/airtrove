import { countedDownloadNodes, countedIndexers } from '@server/modules/acquisition'
import { countedMembers } from '@server/modules/identity'
import { countedNotificationChannels } from '@server/modules/notifications'
import { type EditionCounts, getEditionSummary as summarizeEdition } from '@server/modules/platform'
import { countedStorages } from '@server/modules/storage'
import { type EditionSummary, usagePeriod } from '@shared/editions'
import type { Deps } from './deps'

export async function getEditionSummary(deps: Deps, now = Date.now()): Promise<EditionSummary> {
  const [storages, downloadNodes, members, indexers, notificationChannels, metered] = await Promise.all([
    countedStorages(deps),
    countedDownloadNodes(deps),
    countedMembers(deps),
    countedIndexers(deps),
    countedNotificationChannels(deps),
    deps.hostedUsageRepo?.get(usagePeriod(now)) ?? null,
  ])
  const counts: EditionCounts = { storages, downloadNodes, members, indexers, notificationChannels }
  return summarizeEdition(deps, counts, metered, now)
}
