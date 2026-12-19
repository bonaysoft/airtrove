import type { IndexerMediaKind } from '@shared/types/acquisition'
import {
  IndexerNotConfiguredError,
  type IndexerRecord,
  IndexerSearchError,
  type IndexerSearchInput,
  type SearchCapabilities,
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

export async function record(deps: Deps, row: IndexerRecord, ok: boolean) {
  if (!row.recovery || (ok && !row.recovery.failures)) return
  const next = await deps.indexersRepo.recordResult(row, ok, Date.now())
  if (next) row.recovery = next
}

function rank(row: IndexerRecord, media: IndexerMediaKind, input: IndexerSearchInput, caps?: SearchCapabilities) {
  const kind = input.intent?.kind
  if (caps?.kinds && kind) {
    const targets = kind === 'video' ? ['movie', 'tv'] : kind === 'music' ? ['album', 'song'] : [kind]
    if (!targets.some((k) => caps.kinds!.includes(k))) return -1
  } else if (!row.mediaKinds.includes(media)) return -1
  if (caps?.enabled) return kind === 'song' && caps.direct ? 0 : 1
  switch (row.kind) {
    case 'yts':
      return media === 'video' && kind !== 'tv' ? 1 : -1
    case 'subsplease':
      return media === 'video' && kind !== 'movie' ? 1 : -1
    case 'knaben':
    case 'torrentscsv':
      return 3
    default:
      return 2
  }
}

type Groups = { row: IndexerRecord; caps?: SearchCapabilities }[][]
export type StartSearch = (row: IndexerRecord) => Promise<boolean>

export async function withSearchGroups<T>(
  deps: Deps,
  media: IndexerMediaKind,
  input: IndexerSearchInput,
  run: (groups: Groups, start: StartSearch) => Promise<T>,
) {
  const leases = new Map<IndexerRecord, number>()
  try {
    const groups = await searchGroups(deps, media, input, leases)
    return await run(groups, async (row) => leases.delete(row) || admit(deps, row, Date.now()))
  } finally {
    for (const [row, previous] of leases) {
      if (await deps.indexersRepo.claimRetry(row, previous)) row.recovery!.retryAt = previous
    }
  }
}

async function searchGroups(
  deps: Deps,
  media: IndexerMediaKind,
  input: IndexerSearchInput,
  leases: Map<IndexerRecord, number>,
) {
  const rows = await deps.indexersRepo.listEnabled()
  const targets = await Promise.all(
    rows.map(async (row) => {
      const gateway = deps.indexerGateways[row.kind]
      if (!gateway?.capabilities && !row.mediaKinds.includes(media)) return null
      if (row.recovery?.retryAt && row.recovery.retryAt > Date.now()) return { unavailable: true }
      let caps: SearchCapabilities | undefined
      if (gateway?.capabilities && input.intent) {
        const previous = row.recovery?.retryAt
        if (!(await admit(deps, row, Date.now()))) return { unavailable: true }
        try {
          caps = await gateway.capabilities(row.config, Boolean(row.recovery?.retryAt))
        } catch (error) {
          await record(deps, row, false)
          return { unavailable: true, error }
        }
        if (previous) leases.set(row, previous)
      }
      return { row, rank: rank(row, media, input, caps), caps }
    }),
  )
  const groups = new Map<number, { row: IndexerRecord; caps?: SearchCapabilities }[]>()
  let songOnly = false
  for (const target of targets) {
    if (!target?.row) continue
    const { row, rank, caps } = target
    if (rank < 0) {
      if (input.intent?.kind === 'album' && caps?.kinds?.includes('song')) songOnly = true
      continue
    }
    // [spec: requests/share-outranks-torrent]
    if (input.protocol && !caps?.protocols?.includes(input.protocol)) continue
    const group = groups.get(rank) ?? []
    group.push({ row, caps })
    groups.set(rank, group)
  }
  if (!groups.size) {
    const unavailable = targets.find((target) => target?.unavailable)
    if (unavailable) throw new IndexerSearchError('Indexers unavailable or cooling down', { cause: unavailable.error })
    if (input.protocol) throw new ShareIndexersNotConfiguredError()
    if (!songOnly) throw new IndexerNotConfiguredError()
  }
  return [...groups].sort(([a], [b]) => a - b).map(([, group]) => group)
}
