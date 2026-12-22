import type { Env } from '@server/env'
import { canLookUpHashes } from '@server/modules/platform'
import { copiesLookedUpShares, instantFromDigests, type StorageRecord } from '@server/modules/storage'
import { type IngestCapabilities, shareProviders } from '@shared/ingest-plan'
import { STORAGE_DIRECTORY_KEYS, type StorageDirectoryKey } from '@shared/types/storage'
import type { Deps } from './deps'
import { pickTargetStorage } from './storage-routing'

type CapabilityDeps = Pick<Deps, 'storagesRepo' | 'storageGateways' | 'siteSettings'>

export interface IngestDestination {
  storage: StorageRecord
  capabilities: IngestCapabilities
  automaticFor: StorageDirectoryKey[]
}

// [spec: requests/ingest-action-table] [spec: requests/cross-disk-instant] [spec: requests/share-digest-trust] [spec: downloads/hash-cache/no-look-ups-while-off]
export async function ingestCapabilities(
  deps: CapabilityDeps,
  storage: StorageRecord,
  enabled?: StorageRecord[],
): Promise<IngestCapabilities> {
  const storages = enabled ?? (await deps.storagesRepo?.listEnabled()) ?? []
  const gateway = deps.storageGateways?.[storage.kind]
  const instantSources = new Set<string>()
  const lookedUpSources = new Set<string>()
  for (const { kind } of storages) {
    const candidate = deps.storageGateways?.[kind]
    if (kind === storage.kind || !candidate?.listShareFiles) continue
    if (instantFromDigests(gateway?.digests, candidate.shareDigests ?? [])) instantSources.add(kind)
    else if (copiesLookedUpShares(candidate, gateway)) lookedUpSources.add(kind)
  }
  if (lookedUpSources.size > 0 && (await canLookUpHashes(deps)))
    for (const kind of lookedUpSources) instantSources.add(kind)
  return {
    storageKind: storage.kind,
    transfersShares: Boolean(gateway?.listShareFiles && gateway.transferShare),
    instantSources: [...instantSources],
  }
}

// [spec: requests/share-search-scope]
export async function shareSearchScope(deps: CapabilityDeps): Promise<string[]> {
  const storages = (await deps.storagesRepo?.listEnabled()) ?? []
  const capabilities = await Promise.all(storages.map((storage) => ingestCapabilities(deps, storage, storages)))
  return [...new Set(capabilities.flatMap(shareProviders))]
}

// [spec: requests/manual-ingest-methods]
export async function listIngestDestinations(deps: CapabilityDeps, env: Env): Promise<IngestDestination[]> {
  const storages = (await deps.storagesRepo?.listEnabled()) ?? []
  const automatic = await Promise.all(
    STORAGE_DIRECTORY_KEYS.map(async (key) => [key, (await pickTargetStorage(deps, env, key))?.id] as const),
  )
  return Promise.all(
    storages.map(async (storage) => ({
      storage,
      capabilities: await ingestCapabilities(deps, storage, storages),
      automaticFor: automatic.flatMap(([key, id]) => (id === storage.id ? [key] : [])),
    })),
  )
}
