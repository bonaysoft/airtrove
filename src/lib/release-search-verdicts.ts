import {
  type FulfilmentRules,
  type FulfilmentTarget,
  judgeRelease,
  type RejectionReason,
  rankReleases,
} from '@shared/fulfilment-rules'
import type { IndexerSearchItem, TorrentFull } from '@shared/types/acquisition'

export interface ReleaseVerdict {
  accepted: boolean
  reason: RejectionReason | null
  grade: string | null
  browserPlayable: boolean
}

export interface ReleaseVerdicts {
  matched: TorrentFull[]
  verdicts: Map<string, ReleaseVerdict>
  rejections: Array<{ reason: RejectionReason; count: number }>
}

export function judgeReleases(
  rules: FulfilmentRules,
  target: FulfilmentTarget,
  items: readonly TorrentFull[],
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

  const matched = rankReleases(rules, target, judgeable, options).flatMap((pick) => {
    const item = items.find((candidate) => candidate.id === pick.release.id)
    return item ? [item] : []
  })
  const rejections = [...counts].map(([reason, count]) => ({ reason, count })).sort((a, b) => b.count - a.count)

  return { matched, verdicts, rejections }
}

function asJudgeable(item: TorrentFull): IndexerSearchItem {
  return {
    id: item.id,
    resourceRef: item.resourceRef,
    resourceRefExpiresAt: item.resourceRefExpiresAt,
    downloadTarget: item.downloadTarget,
    title: item.title,
    fileName: item.fileName,
    indexer: item.indexer,
    size: item.size,
    seeders: item.seeders,
    leechers: item.leechers,
    files: item.files,
    protocol: item.sourceType === 'http' ? 'http' : null,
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
