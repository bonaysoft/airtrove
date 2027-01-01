import type { createDb } from '@server/db/client'
import type { LiveEventsGateway } from '@server/modules/platform'
import type { RequestItems, Requests } from './ports'
import { createRequestRows } from './repos/requests'
import { withLiveRequests } from './usecases/live-events'
import { createRequestsRepo } from './usecases/requests-repo'

export { createRequestRows } from './repos/requests'

export function createRequests(
  db: ReturnType<typeof createDb>,
  items: RequestItems,
  live?: LiveEventsGateway,
): Requests {
  return { requestsRepo: withLiveRequests(createRequestsRepo(createRequestRows(db), items), live) }
}

export { dueRequests, withdrawnStillFetched } from './repos/requests'
