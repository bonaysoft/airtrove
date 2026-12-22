import type { StorageScanCollectionType, StorageScanFileCandidate, StorageScanFileGuess } from '@shared/types/library'
import type { MediaSearchItem } from '@shared/types/metadata'
import { type Candidate, rankCandidates } from '@tftt/airfin-core'
import { MAX_SCAN_CANDIDATES, titleReason } from '../domain/scan-match'

export function rankScanCandidates(
  guess: StorageScanFileGuess,
  collectionType: StorageScanCollectionType,
  results: readonly MediaSearchItem[],
  extraNames?: ReadonlyMap<number, readonly string[]>,
): StorageScanFileCandidate[] {
  const mediaByCandidate = new Map<Candidate<number>, MediaSearchItem>()
  for (const item of results) {
    if (item.kind !== 'movie' && item.kind !== 'tv') continue
    mediaByCandidate.set(videoCandidate(item, extraNames), item)
  }
  const type = collectionType === 'tvshows' ? 'series' : 'movie'
  const numbered = guess.seasonNumber === null && guess.episodeNumber !== null
  const ranked = rankCandidates(guess, [...mediaByCandidate.keys()], { type }).slice(0, MAX_SCAN_CANDIDATES)
  let bestSeries = -1
  const candidates = ranked.map(({ candidate, matchedName, yearMatched }, index) => {
    const media = mediaByCandidate.get(candidate)!
    const reason = titleReason(Boolean(matchedName), false, yearMatched)
    if (numbered) {
      if (bestSeries === -1 && media.kind === 'tv' && matchedName) bestSeries = index
      return { kind: 'video' as const, media, reason, best: false }
    }
    return { kind: 'video' as const, media, reason, best: index === 0 && reason !== 'search' }
  })
  if (bestSeries >= 0) candidates[bestSeries] = { ...candidates[bestSeries]!, best: true }
  return candidates
}

function videoCandidate(item: MediaSearchItem, extraNames?: ReadonlyMap<number, readonly string[]>): Candidate<number> {
  const names: Candidate<number>['names'] = []
  if (item.title.trim()) names.push({ value: item.title, primary: true })
  if (item.originalTitle.trim()) names.push({ value: item.originalTitle })
  if (item.kind === 'tv' && extraNames) {
    for (const name of extraNames.get(item.id) ?? []) {
      if (name.trim()) names.push({ value: name })
    }
  }
  return {
    id: item.id,
    names,
    year: item.releaseYear ? Number(item.releaseYear) : undefined,
    type: item.kind === 'tv' ? 'series' : 'movie',
  }
}
