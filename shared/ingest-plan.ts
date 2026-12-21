import {
  type FulfilmentRules,
  type FulfilmentTarget,
  isShareRelease,
  isUsenetRelease,
  type JudgeOptions,
  type ReleasePick,
  rankReleases,
} from './fulfilment-rules'
import type { IndexerSearchItem, IngestCapabilities, IngestDestinationSummary } from './types/acquisition'

export type { IngestCapabilities }

/** [spec: requests/ingest-action-table] */
export const INGEST_ACTIONS = ['transfer', 'instant', 'download'] as const
export type IngestAction = (typeof INGEST_ACTIONS)[number]

/** [spec: requests/ingest-action-table] [spec: requests/cross-disk-instant] [spec: requests/manual-ingest-methods] */
export function ingestAction(
  release: Pick<IndexerSearchItem, 'protocol' | 'provider'>,
  capabilities: IngestCapabilities | null,
): IngestAction | null {
  // [spec: indexing/indexers/usenet-never-picked]
  if (isUsenetRelease(release)) return null
  if (!isShareRelease(release)) return 'download'
  const provider = release.provider
  if (!capabilities || !provider) return null
  if (provider === capabilities.storageKind) return capabilities.transfersShares ? 'transfer' : null
  return capabilities.instantSources.includes(provider) ? 'instant' : null
}

// [spec: requests/share-search-scope]
export function shareProviders(capabilities: IngestCapabilities | null): string[] {
  if (!capabilities) return []
  const providers = new Set<string>(capabilities.instantSources)
  if (capabilities.transfersShares) providers.add(capabilities.storageKind)
  return [...providers]
}

export interface IngestPick extends ReleasePick {
  action: IngestAction
}

/** [spec: requests/ingest-action-table] [spec: requests/manual-ingest-order] */
export function rankForIngest(
  rules: FulfilmentRules,
  target: FulfilmentTarget,
  releases: readonly IndexerSearchItem[],
  capabilities: IngestCapabilities | null,
  options: JudgeOptions = {},
): IngestPick[] {
  const tier: Record<IngestAction, number> = { transfer: 0, instant: 1, download: 2 }
  return rankReleases(rules, target, releases, options)
    .flatMap((pick) => {
      const action = ingestAction(pick.release, capabilities)
      return action ? [{ ...pick, action }] : []
    })
    .sort((left, right) => tier[left.action] - tier[right.action])
}

export interface IngestOffer {
  destination: IngestDestinationSummary
  action: IngestAction
}

/** [spec: requests/manual-ingest-methods] */
export function ingestOffers(
  release: Pick<IndexerSearchItem, 'protocol' | 'provider'>,
  destinations: readonly IngestDestinationSummary[],
  automaticStorageId: string | null,
): IngestOffer[] {
  const tier: Record<IngestAction, number> = { transfer: 0, instant: 1, download: 2 }
  return destinations
    .flatMap((destination) => {
      const action = ingestAction(release, destination.capabilities)
      return action ? [{ destination, action }] : []
    })
    .sort(
      (left, right) =>
        Number(right.destination.storageId === automaticStorageId) -
          Number(left.destination.storageId === automaticStorageId) || tier[left.action] - tier[right.action],
    )
}
