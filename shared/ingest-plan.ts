import {
  type FulfilmentRules,
  type FulfilmentTarget,
  isShareRelease,
  type JudgeOptions,
  type ReleasePick,
  rankReleases,
} from './fulfilment-rules'
import type { IndexerSearchItem, IngestCapabilities } from './types/acquisition'

export type { IngestCapabilities }

export const INGEST_METHODS = ['transfer', 'instant', 'download'] as const
export type IngestMethod = (typeof INGEST_METHODS)[number]
export type FastIngestMethod = Exclude<IngestMethod, 'download'>

// [spec: requests/share-outranks-torrent] [spec: requests/cross-disk-instant] [spec: requests/share-downloads] [spec: requests/manual-ingest-methods]
export function ingestMethods(
  release: Pick<IndexerSearchItem, 'protocol' | 'provider'>,
  capabilities: IngestCapabilities | null,
): IngestMethod[] {
  if (!isShareRelease(release)) return ['download']
  const provider = release.provider
  if (!capabilities || !provider) return []
  const methods: IngestMethod[] = []
  if (capabilities.transfersShares && provider === capabilities.storageKind) methods.push('transfer')
  if (
    capabilities.reusesDigests &&
    provider !== capabilities.storageKind &&
    capabilities.shareSources.includes(provider)
  )
    methods.push('instant')
  if (capabilities.readableShares.includes(provider)) methods.push('download')
  return methods
}

// [spec: requests/share-search-scope]
export function shareProviders(capabilities: IngestCapabilities | null): string[] {
  if (!capabilities) return []
  const providers = new Set<string>()
  if (capabilities.transfersShares) providers.add(capabilities.storageKind)
  if (capabilities.reusesDigests) for (const source of capabilities.shareSources) providers.add(source)
  for (const readable of capabilities.readableShares) providers.add(readable)
  return [...providers]
}

export interface IngestPick extends ReleasePick {
  method: IngestMethod
}

/** [spec: requests/share-outranks-torrent] [spec: requests/manual-ingest-order] */
export function rankForIngest(
  rules: FulfilmentRules,
  target: FulfilmentTarget,
  releases: readonly IndexerSearchItem[],
  capabilities: IngestCapabilities | null,
  options: JudgeOptions = {},
): IngestPick[] {
  const tier: Record<IngestMethod, number> = { transfer: 0, instant: 1, download: 2 }
  return rankReleases(rules, target, releases, options)
    .flatMap((pick) => {
      const method = ingestMethods(pick.release, capabilities)[0]
      return method ? [{ ...pick, method }] : []
    })
    .sort((left, right) => tier[left.method] - tier[right.method])
}
