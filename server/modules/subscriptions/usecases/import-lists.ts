import type { Env } from '@server/env'
import type { PageOf, PageWindow } from '@server/kernel/domain/page-window'
import { generateUuidV7 } from '@server/kernel/domain/uuidv7'
import { MetadataBusyError, ResourceConflictError, ResourceNotFoundError } from '@server/kernel/errors'
import { notify } from '@server/modules/notifications'
import { dispatchJob, enqueueJob, type Job, type JobOutcome } from '@server/modules/platform'
import type {
  ImportListFrequency,
  ImportListInput,
  ImportListProvider,
  ImportListSummary,
  ImportListSyncSummary,
  ImportPolicy,
} from '@shared/types/subscriptions'
import { type ImportListRef, isImdbLink, parseImportListUrl } from '../domain/imports'
import type { SubscriptionRecord } from '../ports'
import type { Deps } from './deps'
import { endSubscription } from './end-subscription'
import { checkSubscription } from './subscription-check'
import { listKey, parseListKey } from './subscription-sources'

export class ImportListUrlError extends Error {
  readonly reason: 'unsupported' | 'imdb'

  constructor(reason: 'unsupported' | 'imdb' = 'unsupported') {
    super(
      reason === 'imdb'
        ? 'IMDb lists are not read directly. Import the list into MDBList (mdblist.com) and paste the MDBList link.'
        : 'Paste the link of a public list on Letterboxd, TMDB or MDBList.',
    )
    this.reason = reason
  }
}

export async function listImportLists(
  deps: Deps,
  userId: string,
  window: PageWindow,
): Promise<PageOf<ImportListSummary>> {
  const page = await deps.subscriptionsRepo.pageForUser(userId, ['list'], window)
  return { items: page.items.map(toSummary), total: page.total }
}

async function ownList(deps: Deps, userId: string, id: string): Promise<SubscriptionRecord> {
  const list = await deps.subscriptionsRepo.get(id)
  if (!list || list.userId !== userId || list.source !== 'list') throw new ResourceNotFoundError('List not found.')
  return list
}

export async function addImportList(deps: Deps, userId: string, input: ImportListInput): Promise<ImportListSummary> {
  const ref = parseImportListUrl(input.url)
  if (!ref) throw new ImportListUrlError(isImdbLink(input.url) ? 'imdb' : 'unsupported')
  const now = Date.now()
  const record = await deps.subscriptionsRepo.create({
    id: generateUuidV7(now),
    userId,
    source: 'list',
    sourceKey: listKey(ref.provider, ref.externalId),
    itemId: null,
    connectorId: null,
    listId: null,
    action: actionOf(input.policy),
    scope: null,
    bookFormats: null,
    title: placeholderTitle(ref),
    url: ref.url,
    frequency: input.frequency,
    newCount: 0,
    lastResult: null,
    lastError: null,
    nextCheckAt: null,
    checkedAt: null,
    createdAt: now,
    updatedAt: now,
  })
  if (!record) throw new ResourceConflictError('You already follow this list.')
  await queueSubscriptionCheck(deps, userId, record.id)
  return toSummary(record)
}

export async function updateImportList(
  deps: Deps,
  userId: string,
  id: string,
  input: { frequency?: ImportListFrequency; policy?: ImportPolicy },
): Promise<ImportListSummary> {
  await ownList(deps, userId, id)
  const record = await deps.subscriptionsRepo.update(
    id,
    {
      ...(input.frequency ? { frequency: input.frequency } : {}),
      ...(input.policy ? { action: actionOf(input.policy) } : {}),
    },
    Date.now(),
  )
  if (!record) throw new ResourceNotFoundError('List not found.')
  return toSummary(record)
}

export async function deleteImportList(deps: Deps, userId: string, id: string): Promise<void> {
  const list = await ownList(deps, userId, id)
  await endSubscription(deps, list)
}

export async function getImportList(deps: Deps, userId: string, id: string): Promise<ImportListSummary> {
  return toSummary(await ownList(deps, userId, id))
}

export async function requestImportListSync(
  deps: Deps,
  userId: string,
  id: string,
): Promise<{ sync: ImportListSyncSummary; created: boolean }> {
  await ownList(deps, userId, id)
  const { job, created } = await queueSubscriptionCheck(deps, userId, id, true)
  return { sync: toSyncSummary(job), created }
}

export async function getImportListSync(
  deps: Deps,
  userId: string,
  id: string,
  syncId: string,
): Promise<ImportListSyncSummary | null> {
  await ownList(deps, userId, id)
  const job = await deps.jobsRepo.get(syncId)
  if (job?.kind !== 'subscription_check') return null
  const check = job as Job<SubscriptionCheckPayload>
  return check.payload.subscriptionId === id && check.payload.userId === userId ? toSyncSummary(check) : null
}

function toSyncSummary(job: Job<SubscriptionCheckPayload>): ImportListSyncSummary {
  const iso = (at: number | null) => (at === null ? null : new Date(at).toISOString())
  return {
    id: job.id,
    importListId: job.payload.subscriptionId,
    status: job.status === 'succeeded' ? 'completed' : job.status,
    error: job.error,
    createdAt: new Date(job.createdAt).toISOString(),
    startedAt: iso(job.startedAt),
    completedAt: iso(job.finishedAt),
  }
}

export async function syncDueImportLists(deps: Deps, now = Date.now()): Promise<number> {
  const due = await deps.subscriptionsRepo.listDue(now, 500, ['list', 'account'])
  for (const subscription of due) await queueSubscriptionCheck(deps, subscription.userId, subscription.id)
  return due.length
}

export interface SubscriptionCheckPayload {
  userId: string
  subscriptionId: string
  manual?: boolean
}

async function queueSubscriptionCheck(
  deps: Deps,
  userId: string,
  subscriptionId: string,
  manual = false,
): Promise<{ job: Job<SubscriptionCheckPayload>; created: boolean }> {
  const queued = await enqueueJob<SubscriptionCheckPayload>(deps, {
    kind: 'subscription_check',
    dedupeKey: subscriptionId,
    payload: manual ? { userId, subscriptionId, manual } : { userId, subscriptionId },
    requestedByUserId: userId,
  })
  if (queued.job.status === 'queued') await dispatchJob(deps, queued.job)
  return queued
}

export async function runImportListSyncJob(deps: Deps, env: Env, job: Job): Promise<JobOutcome> {
  const { userId, subscriptionId, manual } = (job as Job<SubscriptionCheckPayload>).payload
  const { error, remaining } = await syncImportList(deps, env, userId, subscriptionId)
  if (error === null && remaining > 0) return { status: 'queued' }
  if (manual) {
    const list = await deps.subscriptionsRepo.get(subscriptionId)
    await notify(deps, {
      event: 'list-sync-finished',
      requesterId: userId,
      onceKey: `list-sync-finished:${job.id}`,
      payload: {
        title: list?.title ?? list?.sourceKey,
        ...(error === null
          ? { sync: { added: list?.lastResult?.added ?? 0, requested: list?.lastResult?.requested ?? 0 } }
          : { reason: error }),
      },
    })
  }
  return error === null ? { status: 'succeeded' } : { status: 'failed', error }
}

export async function syncImportList(
  deps: Deps,
  env: Env,
  userId: string,
  id: string,
): Promise<{ error: string | null; remaining: number }> {
  const subscription = await deps.subscriptionsRepo.get(id)
  if (!subscription || subscription.userId !== userId) return { error: null, remaining: 0 }
  if (subscription.source !== 'list' && subscription.source !== 'account') return { error: null, remaining: 0 }
  try {
    const outcome = await checkSubscription(deps, env, subscription)
    return { error: null, remaining: outcome?.remaining ?? 0 }
  } catch (error) {
    if (error instanceof MetadataBusyError) throw error
    return { error: error instanceof Error ? error.message : 'The list could not be read.', remaining: 0 }
  }
}

function actionOf(policy: ImportPolicy): SubscriptionRecord['action'] {
  return policy === 'request' ? 'request' : 'mark'
}

const PROVIDER_NAMES: Record<ImportListProvider, string> = {
  letterboxd: 'Letterboxd',
  tmdb: 'TMDB',
  mdblist: 'MDBList',
}

function placeholderTitle(ref: ImportListRef): string {
  return `${PROVIDER_NAMES[ref.provider]} ${ref.externalId}`
}

function toSummary(record: SubscriptionRecord): ImportListSummary {
  const iso = (at: number | null) => (at === null ? null : new Date(at).toISOString())
  const result = record.lastResult
  return {
    id: record.id,
    provider: parseListKey(record.sourceKey)?.provider ?? 'tmdb',
    url: record.url ?? '',
    title: record.title ?? record.sourceKey,
    frequency: record.frequency ?? 'daily',
    policy: record.action === 'request' ? 'request' : 'save',
    itemCount: result?.scanned ?? 0,
    inLibraryCount: result?.held ?? 0,
    lastSyncedAt: iso(record.checkedAt),
    lastError: record.lastError,
    lastResult: result
      ? {
          scanned: result.scanned,
          added: result.added,
          requested: result.requested,
          unmatched: result.unmatched,
          pending: result.pending,
          remaining: result.remaining ?? 0,
        }
      : null,
    createdAt: new Date(record.createdAt).toISOString(),
    updatedAt: new Date(record.updatedAt).toISOString(),
  }
}
