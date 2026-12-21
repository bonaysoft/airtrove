import type { IndexerServedKind } from '@shared/types/acquisition'
import {
  type IndexerCapabilities,
  IndexerNotConfiguredError,
  type IndexerRecord,
  IndexerRefusedError,
  IndexerSearchError,
  type IndexerSearchInput,
  type SearchIntent,
  ShareIndexersNotConfiguredError,
} from '../ports'
import type { Deps } from './deps'

export async function admit(deps: Deps, row: IndexerRecord, now: number) {
  const state = row.recovery
  if (!state?.retryAt) return true
  const until = now + 150_000
  if (state.retryAt > now || !(await deps.indexersRepo.claimRetry(row, until))) return false
  row.recovery = { ...state, retryAt: until }
  return true
}

export async function record(deps: Deps, row: IndexerRecord, ok: boolean, retryAfterMs?: number) {
  if (!row.recovery || (ok && !row.recovery.failures)) return
  const now = Date.now()
  const next =
    retryAfterMs === undefined
      ? await deps.indexersRepo.recordResult(row, ok, now)
      : await deps.indexersRepo.recordResult(row, ok, now, retryAfterMs)
  if (next) row.recovery = next
}

const WANTED: Record<SearchIntent['kind'], readonly IndexerServedKind[]> = {
  movie: ['movie'],
  tv: ['tv'],
  album: ['album'],
  song: ['song'],
  ebook: ['ebook'],
  audiobook: ['audiobook'],
  video: ['movie', 'tv'],
  music: ['album', 'song'],
}

function rank(kind: SearchIntent['kind'], caps: IndexerCapabilities) {
  if (!WANTED[kind].some((wanted) => caps.kinds.includes(wanted))) return -1
  if (kind === 'song' && caps.direct) return 0
  if (caps.routed || caps.reach === 'specialist') return 1
  return caps.reach === 'aggregator' ? 2 : 3
}

type Groups = { row: IndexerRecord; caps: IndexerCapabilities }[][]
export type StartSearch = (row: IndexerRecord) => Promise<boolean>

export async function withSearchGroups<T>(
  deps: Deps,
  input: IndexerSearchInput,
  run: (groups: Groups, start: StartSearch) => Promise<T>,
) {
  const leases = new Map<IndexerRecord, number>()
  try {
    const groups = await searchGroups(deps, input, leases)
    return await run(groups, async (row) => leases.delete(row) || admit(deps, row, Date.now()))
  } finally {
    for (const [row, previous] of leases) {
      if (await deps.indexersRepo.claimRetry(row, previous)) row.recovery!.retryAt = previous
    }
  }
}

async function searchGroups(deps: Deps, input: IndexerSearchInput, leases: Map<IndexerRecord, number>) {
  const kind = input.intent?.kind
  if (!kind) throw new TypeError('An indexer search names the kind it wants.')
  const rows = await deps.indexersRepo.listEnabled()
  const targets = await Promise.all(
    rows.map(async (row) => {
      if (row.recovery?.retryAt && row.recovery.retryAt > Date.now()) return { unavailable: true }
      const previous = row.recovery?.retryAt
      if (!(await admit(deps, row, Date.now()))) return { unavailable: true }
      let caps: IndexerCapabilities
      try {
        caps = await deps.indexerGateways[row.kind].capabilities(row.config, Boolean(row.recovery?.retryAt))
      } catch (error) {
        const retryAfterMs =
          error instanceof IndexerSearchError || error instanceof IndexerRefusedError ? error.retryAfterMs : undefined
        await record(deps, row, false, retryAfterMs)
        return { unavailable: true, error }
      }
      if (previous) leases.set(row, previous)
      return { row, rank: rank(kind, caps), caps }
    }),
  )
  const groups = new Map<number, { row: IndexerRecord; caps: IndexerCapabilities }[]>()
  let songOnly = false
  for (const target of targets) {
    if (!target.row) continue
    const { row, rank, caps } = target
    if (rank < 0) {
      if (kind === 'album' && caps.kinds.includes('song')) songOnly = true
      continue
    }
    // [spec: requests/share-outranks-torrent]
    if (input.protocol && !caps.protocols?.includes(input.protocol)) continue
    const group = groups.get(rank) ?? []
    group.push({ row, caps })
    groups.set(rank, group)
  }
  if (!groups.size) {
    const unavailable = targets.find((target) => target.unavailable)
    if (input.protocol && !unavailable?.error) throw new ShareIndexersNotConfiguredError()
    if (unavailable) throw new IndexerSearchError('Indexers unavailable or cooling down', { cause: unavailable.error })
    if (!songOnly) throw new IndexerNotConfiguredError()
  }
  return [...groups].sort(([a], [b]) => a - b).map(([, group]) => group)
}
