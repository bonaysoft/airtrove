import type { createDb } from '@server/db/client'
import type { Subscriptions } from './ports'
import { createConnectorLoginAttemptsRepo } from './repos/connector-login-attempts'
import { createConnectorsRepo } from './repos/connectors'
import { createSubscriptionsRepo } from './repos/subscriptions'

export function createSubscriptions(db: ReturnType<typeof createDb>): Subscriptions {
  return {
    subscriptionsRepo: createSubscriptionsRepo(db),
    connectorsRepo: createConnectorsRepo(db),
    connectorLoginAttemptsRepo: createConnectorLoginAttemptsRepo(db),
  }
}
export { doubanLibraryImporter } from './providers/douban'
export { createImportListFetcher } from './providers/import-lists'
export { neteaseProfiles } from './providers/netease'
export { createTraktGateway } from './providers/trakt'

export { dueSubscriptions } from './repos/subscriptions'
