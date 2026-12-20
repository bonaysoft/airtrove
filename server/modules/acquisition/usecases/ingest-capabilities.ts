import { reusesShareDigest, type StorageRecord } from '@server/modules/storage'
import { type IngestCapabilities, shareProviders } from '@shared/ingest-plan'
import type { Deps } from './deps'

type CapabilityDeps = Pick<Deps, 'storagesRepo' | 'storageGateways'>

export interface IngestDestination {
  storage: StorageRecord
  capabilities: IngestCapabilities
}

// [spec: requests/share-outranks-torrent] [spec: requests/cross-disk-instant] [spec: requests/share-downloads]
export async function ingestCapabilities(
  deps: CapabilityDeps,
  storage: StorageRecord,
  enabled?: StorageRecord[],
): Promise<IngestCapabilities> {
  const storages = enabled ?? (await deps.storagesRepo?.listEnabled()) ?? []
  const gateway = deps.storageGateways?.[storage.kind]
  const shareSources = new Set<string>()
  const readableShares = new Set<string>()
  for (const record of storages) {
    const candidate = deps.storageGateways?.[record.kind]
    if (record.kind !== storage.kind && candidate?.listShareFiles && reusesShareDigest(gateway, candidate.shareDigest))
      shareSources.add(record.kind)
    if (candidate?.listShareFiles && candidate.createShareDownloadRequest) readableShares.add(record.kind)
  }
  return {
    storageKind: storage.kind,
    transfersShares: Boolean(gateway?.listShareFiles && gateway.transferShare),
    reusesDigests: Boolean(gateway?.digests),
    shareSources: [...shareSources],
    readableShares: [...readableShares],
  }
}

// [spec: requests/share-search-scope]
export async function shareSearchScope(deps: CapabilityDeps): Promise<string[]> {
  const destinations = await listIngestDestinations(deps)
  return [...new Set(destinations.flatMap(({ capabilities }) => shareProviders(capabilities)))]
}

// [spec: requests/manual-ingest-methods]
export async function listIngestDestinations(deps: CapabilityDeps): Promise<IngestDestination[]> {
  const storages = (await deps.storagesRepo?.listEnabled()) ?? []
  return Promise.all(
    storages.map(async (storage) => ({ storage, capabilities: await ingestCapabilities(deps, storage, storages) })),
  )
}
