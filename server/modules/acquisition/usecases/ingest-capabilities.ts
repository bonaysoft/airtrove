import type { Env } from '@server/env'
import { canLookUpHashes } from '@server/modules/platform'
import {
  copiesLookedUpShares,
  instantFromDigests,
  type StorageRecord,
  storageTakesLookedUpHashes,
} from '@server/modules/storage'
import { type IngestCapabilities, shareProviders } from '@shared/ingest-plan'
import { STORAGE_DIRECTORY_KEYS, type StorageDirectoryKey } from '@shared/types/storage'
import type { Deps } from './deps'
import { pickTargetStorage } from './storage-routing'

type CapabilityDeps = Pick<Deps, 'storagesRepo' | 'storageGateways' | 'siteSettings' | 'secretSealer'>

export interface IngestDestination {
  storage: StorageRecord
  capabilities: IngestCapabilities
  automaticFor: StorageDirectoryKey[]
}

// [spec: requests/ingest-action-table] [spec: requests/cross-disk-instant] [spec: requests/share-digest-trust] [spec: downloads/hash-cache/look-ups/no-look-ups-while-off]
export async function ingestCapabilities(
  deps: CapabilityDeps,
  storage: StorageRecord,
  enabled?: StorageRecord[],
): Promise<IngestCapabilities> {
  const storages = enabled ?? (await deps.storagesRepo?.listEnabled()) ?? []
  const gateway = deps.storageGateways?.[storage.kind]
  const { covered, lookedUp } = await crossDiskSources(deps, storage, storages)
  const canLookUp = lookedUp.length > 0 && (await canLookUpHashes(deps))
  return {
    storageKind: storage.kind,
    transfersShares: Boolean(gateway?.listShareFiles && gateway.transferShare),
    instantSources: canLookUp ? [...covered, ...lookedUp] : covered,
  }
}

// [spec: downloads/hash-cache/shares/look-up-is-a-chance]
export async function lookedUpShareSources(deps: CapabilityDeps, storage: StorageRecord): Promise<string[]> {
  return (await crossDiskSources(deps, storage, (await deps.storagesRepo?.listEnabled()) ?? [])).lookedUp
}

async function crossDiskSources(deps: CapabilityDeps, storage: StorageRecord, enabled: StorageRecord[]) {
  const target = deps.storageGateways?.[storage.kind]
  const covered = new Set<string>()
  const lookedUp = new Set<string>()
  for (const { kind } of enabled) {
    const source = deps.storageGateways?.[kind]
    if (kind === storage.kind || !source?.listShareFiles) continue
    if (instantFromDigests(target?.digests, source.shareDigests ?? [])) covered.add(kind)
    else if (copiesLookedUpShares(source, target)) lookedUp.add(kind)
  }
  if (lookedUp.size > 0 && !(await storageTakesLookedUpHashes(deps, storage))) lookedUp.clear()
  return { covered: [...covered], lookedUp: [...lookedUp] }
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
