import {
  type FulfilmentRules,
  type FulfilmentTarget,
  judgeRelease,
  type RejectionReason,
  rankReleases,
} from '@shared/fulfilment-rules'
import { type IngestCapabilities, type IngestOffer, ingestOffers, rankForIngest } from '@shared/ingest-plan'
import type { IndexerSearchItem, IngestDestinationSummary, ReleaseFull } from '@shared/types/acquisition'
import type { StorageDirectoryKey } from '@shared/types/storage'

export interface ReleaseVerdict {
  accepted: boolean
  reason: RejectionReason | null
  grade: string | null
  browserPlayable: boolean
}

export interface ReleaseVerdicts {
  matched: ReleaseFull[]
  verdicts: Map<string, ReleaseVerdict>
  rejections: Array<{ reason: RejectionReason; count: number }>
}

/** [spec: requests/manual-ingest-order] */
export function judgeReleases(
  rules: FulfilmentRules,
  target: FulfilmentTarget,
  items: readonly ReleaseFull[],
  capabilities?: IngestCapabilities | null,
): ReleaseVerdicts {
  const judgeable = items.map(asJudgeable)
  const options = { downloadable: true }
  const verdicts = new Map<string, ReleaseVerdict>()
  const counts = new Map<RejectionReason, number>()
  for (const item of judgeable) {
    const verdict = judgeRelease(rules, target, item, options)
    verdicts.set(item.id, {
      accepted: verdict.accepted,
      reason: verdict.reason,
      grade: verdict.grade,
      browserPlayable: verdict.browserPlayable,
    })
    if (verdict.reason) counts.set(verdict.reason, (counts.get(verdict.reason) ?? 0) + 1)
  }

  const ranked = rankReleases(rules, target, judgeable, options).map((pick) => pick.release)
  const ingestible =
    capabilities === undefined
      ? []
      : rankForIngest(rules, target, judgeable, capabilities, options).map((pick) => pick.release)
  const ordered = [...ingestible, ...ranked.filter((release) => !ingestible.includes(release))]
  const matched = ordered.flatMap((release) => {
    const item = items.find((candidate) => candidate.id === release.id)
    return item ? [item] : []
  })
  const rejections = [...counts].map(([reason, count]) => ({ reason, count })).sort((a, b) => b.count - a.count)

  return { matched: fakesLast(matched), verdicts, rejections }
}

// [spec: indexing/releases/fake-release-listed-last]
export function fakesLast(items: ReleaseFull[]): ReleaseFull[] {
  return [...items.filter((item) => !item.probableFake), ...items.filter((item) => item.probableFake)]
}

// [spec: requests/manual-ingest-methods]
export function automaticDestination(
  destinations: readonly IngestDestinationSummary[],
  target: Pick<FulfilmentTarget, 'kind' | 'bookFormat'>,
): IngestDestinationSummary | null {
  const key = workDirectoryKey(target)
  return (
    destinations.find((item) => item.automaticFor.includes(key)) ?? destinations.find((item) => item.isDefault) ?? null
  )
}

// [spec: requests/manual-ingest-methods]
export function releaseIngestOffers(
  item: ReleaseFull,
  destinations: readonly IngestDestinationSummary[],
  automaticStorageId: string | null,
): IngestOffer[] {
  return ingestOffers(asJudgeable(item), destinations, automaticStorageId)
}

function workDirectoryKey(target: Pick<FulfilmentTarget, 'kind' | 'bookFormat'>): StorageDirectoryKey {
  if (target.kind === 'book') return target.bookFormat === 'audiobook' ? 'audiobook' : 'ebook'
  return target.kind
}

function asJudgeable(item: ReleaseFull): IndexerSearchItem {
  return {
    id: item.id,
    resourceRef: item.resourceRef,
    resourceRefExpiresAt: item.resourceRefExpiresAt,
    downloadTarget: item.downloadTarget,
    title: item.title,
    fileName: item.fileName,
    indexer: item.indexer,
    ...(item.origin ? { origin: item.origin } : {}),
    size: item.size,
    seeders: item.seeders,
    leechers: item.leechers,
    files: item.files,
    protocol:
      item.sourceType === 'http'
        ? 'http'
        : item.sourceType === 'share'
          ? 'cloudshare'
          : item.sourceType === 'usenet'
            ? 'usenet'
            : null,
    ...(item.sourceType === 'share'
      ? { provider: item.provider, ...(item.providerName ? { providerName: item.providerName } : {}) }
      : {}),
    publishDate: item.publishDate,
    downloadUrl: null,
    magnetUrl: null,
    infoUrl: item.infoUrl,
    infoHash: null,
    categories: item.categories,
    categoryIds: item.categoryIds,
    indexerFlags: item.indexerFlags,
    imdbId: item.imdbId,
    tmdbId: item.tmdbId,
    tvdbId: item.tvdbId,
    ...(item.track ? { track: item.track } : {}),
    ...(item.durationMs ? { durationMs: item.durationMs } : {}),
  }
}
