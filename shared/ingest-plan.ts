import { isShareRelease } from './fulfilment-rules'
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
