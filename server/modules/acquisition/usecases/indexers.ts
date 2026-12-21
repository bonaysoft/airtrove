import { StaleWriteError } from '@server/kernel/errors'
import { patchStringMap } from '@server/modules/metadata'
import { assertWithinLimit } from '@server/modules/platform'
import {
  INDEXER_KIND_LABELS,
  type IndexerActivity,
  type IndexerAddonManifest,
  type IndexerDetails,
  type IndexerHealth,
  type IndexerInput,
  type IndexerSearchItem,
  type IndexerSummary,
} from '@shared/types/acquisition'
import type { ConnectionPatch } from '@shared/types/common'
import { answersToQuery } from '../domain/query-answers'
import {
  type FulfilmentSearchOutcome,
  IndexerCoolingDownError,
  type IndexerRecord,
  IndexerRefusedError,
  IndexerSearchError,
  type IndexerSearchInput,
  type IndexerSearchPage,
} from '../ports'
import type { Deps } from './deps'
import { admit, record, type StartSearch, withSearchGroups } from './indexer-routing'

export async function listIndexers(deps: Deps): Promise<IndexerSummary[]> {
  const records = await deps.indexersRepo.list()
  return Promise.all(records.map((record) => toSummary(deps, record)))
}

export async function getIndexer(deps: Deps, id: string): Promise<IndexerDetails | null> {
  const record = await deps.indexersRepo.get(id)
  return record ? toDetails(deps, record) : null
}

export async function getIndexerHealth(deps: Deps, id: string): Promise<IndexerHealth | null> {
  const record = await deps.indexersRepo.get(id)
  return record
    ? { status: record.healthStatus, message: record.healthMessage, checkedAt: record.healthCheckedAt }
    : null
}

export async function countedIndexers(deps: Pick<Deps, 'indexersRepo'>): Promise<string[]> {
  return (await deps.indexersRepo.list()).map((item) => item.description || item.kind)
}

export async function createIndexer(deps: Deps, input: IndexerInput): Promise<IndexerSummary> {
  await assertWithinLimit(deps, 'indexers', async () => (await countedIndexers(deps)).length)
  await assertDescribable(deps, input)
  return toSummary(deps, await deps.indexersRepo.create(input))
}

// [spec: indexing/anynab/added-by-url] [spec: indexing/anynab/duplicate-warned]
export async function readIndexerAddon(
  deps: Deps,
  endpoint: string,
  indexerId?: string,
): Promise<IndexerAddonManifest> {
  const gateway = deps.indexerGateways.anynab
  if (!gateway.describe) throw new TypeError('Anynab indexers describe their addon.')
  const addon = await gateway.describe({ endpoint, credentials: {}, options: {} }, true)
  const others = (await deps.indexersRepo.list()).filter((row) => row.kind === 'anynab' && row.id !== indexerId)
  const described = await Promise.all(
    others.map(async (row) => ({ row, id: (await gateway.describe!(row.config, false).catch(() => null))?.id })),
  )
  const duplicate = described.find((entry) => entry.id === addon.id)?.row
  return { ...addon, duplicateOf: duplicate ? { id: duplicate.id, name: duplicate.description || addon.name } : null }
}

async function assertDescribable(deps: Deps, input: IndexerInput) {
  await deps.indexerGateways[input.kind].describe?.(
    { endpoint: input.endpoint, credentials: input.credentials, options: input.options },
    true,
  )
}

export async function updateIndexer(
  deps: Deps,
  id: string,
  input: ConnectionPatch<IndexerInput>,
): Promise<IndexerSummary | null> {
  const current = await deps.indexersRepo.get(id)
  if (!current) return null
  const merged: IndexerInput = {
    description: input.description === null ? undefined : (input.description ?? current.description ?? undefined),
    kind: input.kind ?? current.kind,
    endpoint: input.endpoint ?? current.config.endpoint,
    credentials: patchStringMap(current.config.credentials, input.credentials),
    options: patchStringMap(current.config.options, input.options),
    enabled: input.enabled ?? current.enabled,
    priority: input.priority ?? current.priority,
  }
  if (merged.kind !== current.kind || merged.endpoint !== current.config.endpoint) await assertDescribable(deps, merged)
  const record = await deps.indexersRepo.update(id, merged, current.updatedAt)
  if (!record) throw new StaleWriteError()
  return toSummary(deps, record)
}

export async function deleteIndexer(deps: Deps, id: string): Promise<boolean> {
  const current = await deps.indexersRepo.get(id)
  if (!current) return false
  const deleted = await deps.indexersRepo.delete(id, current.updatedAt)
  if (!deleted && (await deps.indexersRepo.get(id))) throw new StaleWriteError()
  return deleted
}

export async function searchIndexers(
  deps: Deps,
  input: IndexerSearchInput,
  failedSources?: Set<string>,
): Promise<IndexerSearchItem[]> {
  return withSearchGroups(deps, input, async (groups, start) => {
    const rows = groups
      .flat()
      .filter(({ caps }) => !input.broadFallback || !caps.routed)
      .map(({ row }) => row)
    if (!rows.length) return []
    return searchEnabledIndexers(deps, rows, start, input, failedSources)
  })
}

async function searchEnabledIndexers(
  deps: Deps,
  rows: IndexerRecord[],
  start: StartSearch,
  input: IndexerSearchInput,
  failedSources = new Set<string>(),
): Promise<IndexerSearchItem[]> {
  const results = await Promise.allSettled(
    rows.map(async (row) => {
      const page = await searchIndexer(deps, row, start, input)
      for (const source of page.failedSources ?? []) failedSources.add(source)
      return page.items
    }),
  )
  const hasSuccessfulSearch = results.some((result) => result.status === 'fulfilled')

  results.forEach((result, index) => {
    if (result.status !== 'rejected') return
    const row = rows[index]
    const reason = result.reason
    failedSources.add(nameOf(row))
    console.warn(
      JSON.stringify({
        event: 'indexer.search.failed',
        indexerId: row.id,
        indexerKind: row.kind,
        errorClass: reason instanceof Error ? reason.name : 'UnknownError',
        message: reason instanceof Error ? reason.message : 'Indexer search failed.',
        degraded: hasSuccessfulSearch,
      }),
    )
  })

  const items = results.flatMap((result) => (result.status === 'fulfilled' ? result.value : []))
  if (items.length > 0) return items

  if (hasSuccessfulSearch) return []

  const firstError = results.find((result) => result.status === 'rejected')
  if (firstError?.status === 'rejected' && firstError.reason instanceof Error) {
    throw firstError.reason
  }
  throw new Error('Indexer search failed.')
}

async function searchIndexer(
  deps: Deps,
  row: IndexerRecord,
  start: StartSearch,
  input: IndexerSearchInput,
  batch?: number,
  cursor?: string,
): Promise<IndexerSearchPage> {
  if (!(await start(row))) throw new IndexerCoolingDownError()
  const gateway = deps.indexerGateways[row.kind]
  const started = Date.now()
  let page: IndexerSearchPage
  const logPage = (ok: boolean, resultCount: number) =>
    console.info(
      JSON.stringify({
        event: 'indexer.search.page',
        indexerId: row.id,
        batch: batch ?? 0,
        latencyMs: Date.now() - started,
        resultCount,
        ok,
      }),
    )
  try {
    page =
      batch !== undefined && gateway.searchPage
        ? await gateway.searchPage(row.config, input, batch, cursor)
        : gateway.searchAll
          ? await gateway.searchAll(row.config, input)
          : { items: await gateway.search(row.config, input), more: false }
  } catch (error) {
    logPage(false, 0)
    const retryAfterMs =
      error instanceof IndexerSearchError || error instanceof IndexerRefusedError ? error.retryAfterMs : undefined
    await record(deps, row, false, retryAfterMs)
    await deps.indexerChecksRepo?.add({
      indexerId: row.id,
      kind: 'search',
      checkedAt: Date.now(),
      ok: false,
      latencyMs: Date.now() - started,
      message: error instanceof Error ? error.message : 'Indexer search failed.',
    })
    throw error
  }
  // [spec: indexing/search/manual-streamed]
  logPage(true, page.items.length)
  await record(deps, row, true)
  await deps.indexerChecksRepo?.add({
    indexerId: row.id,
    kind: 'search',
    checkedAt: Date.now(),
    ok: true,
    latencyMs: Date.now() - started,
    resultCount: page.items.length,
  })
  // [spec: indexing/anynab/searched-manually]
  const indexer = nameOf(row)
  const named = page.items.map((item) => {
    const { origin, ...rest } = item
    return origin && origin.name !== indexer ? { ...rest, indexer, origin } : { ...rest, indexer }
  })
  const { kept, ignored } = answersToQuery(input.query, named, input.names)
  if (ignored.length) {
    console.warn(
      JSON.stringify({ event: 'indexer.search.ignored-query', indexerId: row.id, query: input.query, ignored }),
    )
  }
  // [spec: indexing/anynab/searched-manually]
  if (page.failedSources?.length) {
    console.warn(
      JSON.stringify({ event: 'indexer.search.sources-failed', indexerId: row.id, sources: page.failedSources }),
    )
  }
  // [spec: indexing/anynab/long-release-ids]
  if (page.invalidReleases) {
    console.warn(
      JSON.stringify({ event: 'indexer.search.releases-invalid', indexerId: row.id, count: page.invalidReleases }),
    )
  }
  return { ...page, items: kept }
}

function nameOf(row: IndexerRecord): string {
  return row.description || INDEXER_KIND_LABELS[row.kind]
}

export async function checkIndexerHealth(deps: Deps, id: string): Promise<IndexerHealth | null> {
  const indexer = await deps.indexersRepo.get(id)
  if (!indexer) return null

  const checkedAt = new Date().toISOString()
  const result = await probeAndRecord(deps, indexer)
  const updated = await deps.indexersRepo.setHealth(id, { ...result, checkedAt })
  if (!updated) return null

  return {
    status: updated.healthStatus === 'online' ? 'online' : 'offline',
    message: updated.healthMessage || result.message,
    checkedAt: updated.healthCheckedAt || checkedAt,
  }
}

async function servesOf(deps: Deps, record: IndexerRecord) {
  try {
    return (await deps.indexerGateways[record.kind].capabilities(record.config, false)).kinds
  } catch {
    return null
  }
}

async function toSummary(deps: Deps, record: IndexerRecord): Promise<IndexerSummary> {
  return {
    id: record.id,
    description: record.description,
    kind: record.kind,
    endpoint: record.config.endpoint,
    enabled: record.enabled,
    builtIn: false,
    healthStatus: record.healthStatus,
    healthMessage: record.healthMessage,
    healthCheckedAt: record.healthCheckedAt,
    priority: record.priority,
    serves: await servesOf(deps, record),
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  }
}

async function toDetails(deps: Deps, record: IndexerRecord): Promise<IndexerDetails> {
  return {
    ...(await toSummary(deps, record)),
    credentials: record.config.credentials,
    options: record.config.options,
  }
}

export const INDEXER_CHECK_RETENTION_MS = 8 * 24 * 3_600_000
const HISTORY_MS = 24 * 3_600_000
const WEEK_MS = 7 * 24 * 3_600_000

export async function probeEnabledIndexers(deps: Deps, now = Date.now()): Promise<void> {
  await moveNabMuxIndexers(deps)
  const rows = await deps.indexersRepo.listEnabled()
  await Promise.all(
    rows.map(async (indexer) => {
      if (!(await admit(deps, indexer, now))) return
      const result = await probeAndRecord(deps, indexer)
      return deps.indexersRepo.setHealth(indexer.id, { ...result, checkedAt: new Date().toISOString() })
    }),
  )
  await deps.indexerChecksRepo?.deleteBefore(now - INDEXER_CHECK_RETENTION_MS)
}

export async function listIndexerActivity(deps: Deps, now: number): Promise<IndexerActivity[]> {
  const [indexers, checks, found] = await Promise.all([
    deps.indexersRepo.list(),
    deps.indexerChecksRepo?.listSince(now - WEEK_MS) ?? Promise.resolve([]),
    deps.downloadsRepo.countByIndexerSince(new Date(now - WEEK_MS).toISOString()),
  ])
  return indexers.map((indexer) => {
    const own = checks.filter((check) => check.indexerId === indexer.id)
    const probes = own.filter((check) => check.kind === 'probe' && check.checkedAt >= now - HISTORY_MS)
    const searches = own.filter((check) => check.kind === 'search' && check.ok)
    const healthy = probes.filter((check) => check.ok)
    let failingSince: number | null = null
    for (let index = probes.length - 1; index >= 0 && !probes[index]?.ok; index -= 1) {
      failingSince = probes[index]?.checkedAt ?? failingSince
    }
    return {
      indexerId: indexer.id,
      checks: probes.map((check) => ({
        checkedAt: new Date(check.checkedAt).toISOString(),
        ok: check.ok,
        latencyMs: check.latencyMs,
        message: check.message,
      })),
      averageLatencyMs: healthy.length
        ? Math.round(healthy.reduce((sum, check) => sum + check.latencyMs, 0) / healthy.length)
        : null,
      failingSince: failingSince === null ? null : new Date(failingSince).toISOString(),
      requestsFoundThisWeek: found[indexer.id] ?? 0,
      averageResults: searches.length
        ? Math.round((searches.reduce((sum, check) => sum + (check.resultCount ?? 0), 0) / searches.length) * 10) / 10
        : null,
    }
  })
}

// [spec: requests/season-search-once]
export type SearchPages = Map<string, Promise<IndexerSearchPage>>

export async function searchIndexersInPriority<T>(
  deps: Deps,
  inputs: IndexerSearchInput[],
  choose: (releases: IndexerSearchItem[]) => T | null | Promise<T | null>,
  selected?: (choice: T) => IndexerSearchItem,
  pages?: SearchPages,
): Promise<FulfilmentSearchOutcome<T>> {
  return withSearchGroups(deps, inputs[0], async (groups, start) => {
    const page = (row: IndexerRecord, input: IndexerSearchInput, batch: number | undefined, cursor?: string) => {
      if (!pages) return searchIndexer(deps, row, start, input, batch, cursor)
      const key = JSON.stringify([row.id, batch ?? null, input])
      const known = pages.get(key)
      if (known) return known
      const read = searchIndexer(deps, row, start, input, batch, cursor)
      pages.set(key, read)
      read.catch(() => pages.delete(key))
      return read
    }
    const releases: IndexerSearchItem[] = []
    const origins = new Map<IndexerSearchItem, string>()
    const failedSources = new Set<string>()
    let answered = groups.length === 0
    let lastError: unknown
    for (const group of groups) {
      const found: IndexerSearchItem[] = []
      const failed = new Set<string>()
      for (const input of inputs) {
        let pending = group.filter(({ row, caps }) => !failed.has(row.id) && !(input.broadFallback && caps.routed))
        const cursors = new Map<string, string>()
        for (let batch = 0; pending.length; batch++) {
          const results = await Promise.allSettled(
            pending.map(({ row, caps }) => page(row, input, caps.routed ? batch : undefined, cursors.get(row.id))),
          )
          pending = pending.filter(({ row }, i) => {
            const result = results[i]
            if (result.status === 'rejected') {
              lastError = result.reason
              failed.add(row.id)
              failedSources.add(nameOf(row))
              return false
            }
            answered = true
            for (const source of result.value.failedSources ?? []) failedSources.add(source)
            if (result.value.cursor) cursors.set(row.id, result.value.cursor)
            for (const item of result.value.items) {
              origins.set(item, row.id)
              found.push(item)
              releases.push(item)
            }
            return result.value.more
          })
          const choice = found.length ? await choose(found) : null
          if (choice !== null) {
            const winner = selected ? selected(choice) : found[0]
            return {
              choice,
              indexerId: origins.get(winner) ?? null,
              releases,
              answered,
              origins,
              failedSources: [...failedSources],
            }
          }
        }
      }
    }
    if (!answered) {
      throw new IndexerSearchError(lastError instanceof Error ? lastError.message : 'Indexer search failed.', {
        cause: lastError,
      })
    }
    return { choice: null, indexerId: null, releases, answered, origins, failedSources: [...failedSources] }
  })
}

export interface ManualSearchPage {
  indexerId: string
  priorityOrder: [number, number, number, number]
  items: IndexerSearchItem[]
  failedSources: string[]
  completed: number
  total: number
}

export interface ManualSearchListener {
  start(total: number): void
  page(page: ManualSearchPage): void
}

// [spec: indexing/search/manual-all-at-once]
export async function searchIndexersAtOnce(
  deps: Deps,
  inputs: IndexerSearchInput[],
  listener: ManualSearchListener,
): Promise<void> {
  return withSearchGroups(deps, inputs[0], async (groups, start) => {
    const reads = groups.flatMap((group, g) =>
      group.flatMap((entry, r) =>
        inputs.flatMap((input, i) => (input.broadFallback && entry.caps.routed ? [] : [{ ...entry, input, g, i, r }])),
      ),
    )
    const left = new Map<string, number>()
    for (const { row } of reads) left.set(row.id, (left.get(row.id) ?? 0) + 1)
    const pending = new Map(left)
    const total = left.size
    let completed = 0
    let answered = groups.length === 0
    let lastError: unknown
    const failed = new Set<string>()
    const answeredBy = new Set<string>()
    const cooling = new Map<string, { read: (typeof reads)[number]; batch: number }[]>()
    listener.start(total)
    const hand = (
      read: (typeof reads)[number],
      batch: number,
      items: IndexerSearchItem[],
      sources: string[],
      done: boolean,
    ) => {
      const fresh = sources.filter((source) => !failed.has(source))
      for (const source of fresh) failed.add(source)
      if (done) {
        const remaining = (left.get(read.row.id) ?? 1) - 1
        left.set(read.row.id, remaining)
        if (remaining === 0) completed += 1
      }
      listener.page({
        indexerId: read.row.id,
        priorityOrder: [read.g, read.i, batch, read.r],
        items,
        failedSources: fresh,
        completed,
        total,
      })
    }
    const settle = (row: IndexerRecord) => {
      const remaining = (pending.get(row.id) ?? 1) - 1
      pending.set(row.id, remaining)
      if (remaining > 0) return
      const deferred = cooling.get(row.id) ?? []
      cooling.delete(row.id)
      const sources = answeredBy.has(row.id) ? [] : [nameOf(row)]
      for (const { read, batch } of deferred) hand(read, batch, [], sources, true)
    }
    await Promise.all(
      reads.map(async (read) => {
        let cursor: string | undefined
        for (let batch = 0; ; batch++) {
          let page: IndexerSearchPage
          try {
            page = await searchIndexer(deps, read.row, start, read.input, read.caps.routed ? batch : undefined, cursor)
          } catch (error) {
            lastError = error
            if (error instanceof IndexerCoolingDownError) {
              const deferred = cooling.get(read.row.id) ?? []
              deferred.push({ read, batch })
              cooling.set(read.row.id, deferred)
              settle(read.row)
              return
            }
            hand(read, batch, [], [nameOf(read.row)], true)
            settle(read.row)
            return
          }
          answered = true
          answeredBy.add(read.row.id)
          cursor = page.cursor
          hand(read, batch, page.items, page.failedSources ?? [], !page.more)
          if (!page.more) {
            settle(read.row)
            return
          }
        }
      }),
    )
    if (!answered) {
      throw new IndexerSearchError(lastError instanceof Error ? lastError.message : 'Indexer search failed.', {
        cause: lastError,
      })
    }
  })
}

async function probeAndRecord(
  deps: Deps,
  indexer: IndexerRecord,
): Promise<{ status: 'online' | 'offline'; message: string }> {
  const started = Date.now()
  const result = await probeIndexer(deps, indexer)
  await record(deps, indexer, result.status === 'online', result.retryAfterMs)
  await deps.indexerChecksRepo?.add({
    indexerId: indexer.id,
    kind: 'probe',
    checkedAt: Date.now(),
    ok: result.status === 'online',
    latencyMs: Date.now() - started,
    message: result.status === 'online' ? null : result.message,
  })
  return { status: result.status, message: result.message }
}

async function probeIndexer(
  deps: Deps,
  indexer: IndexerRecord,
): Promise<{ status: 'online' | 'offline'; message: string; retryAfterMs?: number }> {
  try {
    await deps.indexerGateways[indexer.kind].probe(indexer.config)
    return { status: 'online', message: 'Connection check succeeded.' }
  } catch (error) {
    const retryAfterMs =
      error instanceof IndexerSearchError || error instanceof IndexerRefusedError ? error.retryAfterMs : undefined
    return {
      status: 'offline',
      message: error instanceof Error ? error.message : 'Connection check failed.',
      ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
    }
  }
}

// [spec: indexing/anynab/nabmux-moved]
export async function moveNabMuxIndexers(deps: Deps): Promise<void> {
  const rows = (await deps.indexersRepo.list()).filter((row) => row.kind === 'torznab')
  if (!rows.length) return
  const describe = deps.indexerGateways.anynab.describe
  if (!describe) throw new TypeError('Anynab indexers describe their addon.')
  await Promise.all(
    rows.map(async (row) => {
      if (!URL.canParse(row.config.endpoint)) return
      const endpoint = `${new URL(row.config.endpoint).origin}/anynab`
      if (!(await describe({ ...row.config, endpoint }, false).catch(() => null))) return
      const moved = await deps.indexersRepo.update(
        row.id,
        {
          description: row.description ?? undefined,
          kind: 'anynab',
          endpoint,
          credentials: row.config.credentials,
          options: row.config.options,
          enabled: row.enabled,
          priority: row.priority,
        },
        row.updatedAt,
      )
      if (moved) console.info(JSON.stringify({ event: 'indexer.moved-to-anynab', indexerId: row.id }))
    }),
  )
}
