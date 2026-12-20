import { isAdministrator, problem } from '@server/kernel/http'
import type { IngestDestinationSummary } from '@shared/types/acquisition'
import type { Hono } from 'hono'
import { listIngestDestinations } from '../usecases/ingest-capabilities'
import type { AcquisitionEnv } from './env'

// [spec: requests/manual-ingest-methods]
export function registerIngestDestinationRoutes(routes: Hono<AcquisitionEnv>) {
  routes.get('/ingest-destinations', async (c) => {
    if (!isAdministrator(c)) return problem(c, 403, 'administrator-required', 'Administrator access required')
    const destinations = await listIngestDestinations(c.get('deps'), c.env)
    const items = destinations.map(
      ({ storage, capabilities, automaticFor }): IngestDestinationSummary => ({
        storageId: storage.id,
        name: storage.name,
        kind: storage.kind,
        isDefault: storage.isDefault,
        automaticFor,
        capabilities,
      }),
    )
    c.header('Cache-Control', 'private, no-store')
    return c.json({
      items,
      pagination: { page: 1, pageSize: Math.max(1, items.length), totalItems: items.length, totalPages: 1 },
    })
  })
}
