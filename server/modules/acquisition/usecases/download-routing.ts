import type { Env } from '@server/env'
import type { DownloaderOrder } from '@shared/downloader-order'
import { HOSTED_DOWNLOADER_KIND, NODE_DOWNLOADER_KINDS } from '@shared/types/acquisition'
import { type DownloaderRecord, type DownloadRecord, NoDownloaderSetUpError } from '../ports'
import { startDownloadTask, withdrawHostedDownload } from './agent-dispatch'
import type { Deps } from './deps'
import { listDownloaders, recoverOfflineHostedDownloader } from './downloaders'

const REROUTE_BATCH = 20

const MAX_DOWNLOADER_ORDER = 100

export class InvalidDownloaderOrderError extends Error {
  constructor() {
    super('The downloader order must list each downloader once, by its id.')
    this.name = 'InvalidDownloaderOrderError'
  }
}

export async function getDownloaderOrder(deps: Deps): Promise<DownloaderOrder> {
  const order = (await deps.siteSettings.get('downloader_order')) ?? []
  const [ordered, summaries] = await Promise.all([orderedDownloaders(deps, order), listDownloaders(deps)])
  const byId = new Map(summaries.map((summary) => [summary.id, summary]))
  return { items: ordered.flatMap((downloader) => byId.get(downloader.id) ?? []) }
}

export async function setDownloaderOrder(deps: Deps, order: readonly string[], now = Date.now()) {
  if (order.length > MAX_DOWNLOADER_ORDER || new Set(order).size !== order.length) {
    throw new InvalidDownloaderOrderError()
  }
  await deps.siteSettings.set('downloader_order', [...order], now)
  return getDownloaderOrder(deps)
}

export class NoDownloaderOnlineError extends Error {
  constructor() {
    super('No Airtrove downloader is online.')
    this.name = 'NoDownloaderOnlineError'
  }
}

export function isDownloaderSetUp(downloader: Pick<DownloaderRecord, 'enabled' | 'kind' | 'node'>): boolean {
  return downloader.enabled && (downloader.kind === HOSTED_DOWNLOADER_KIND || downloader.node !== null)
}

export async function hasDownloaderSetUp(deps: Pick<Deps, 'downloadersRepo'>): Promise<boolean> {
  return (await deps.downloadersRepo.listEnabled()).some(isDownloaderSetUp)
}

export async function orderedDownloaders(deps: Deps, order: readonly string[]): Promise<DownloaderRecord[]> {
  const enabled = (await deps.downloadersRepo.listEnabled()).filter((downloader) =>
    NODE_DOWNLOADER_KINDS.includes(downloader.kind),
  )
  const rank = (downloader: DownloaderRecord) => {
    const listed = order.indexOf(downloader.id)
    if (listed >= 0) return listed
    return order.length + (downloader.kind === HOSTED_DOWNLOADER_KIND ? 0 : 1)
  }
  return enabled
    .map((downloader, index) => ({ downloader, index }))
    .sort((a, b) => rank(a.downloader) - rank(b.downloader) || a.index - b.index)
    .map(({ downloader }) => downloader)
}

async function firstOnline(
  deps: Deps,
  order: readonly string[],
  skip: (downloader: DownloaderRecord) => boolean = () => false,
  onOffline?: (downloader: DownloaderRecord) => Promise<void> | void,
): Promise<DownloaderRecord | null> {
  const hub = deps.downloaderHub
  if (!hub) return null
  for (const downloader of await orderedDownloaders(deps, order)) {
    if (skip(downloader)) continue
    if ((await hub.getStatus(downloader.id)).online) return downloader
    await onOffline?.(downloader)
  }
  return null
}

export async function pickAutomaticDownloader(deps: Deps, order: readonly string[]): Promise<DownloaderRecord> {
  const downloader = await firstOnline(deps, order, undefined, (offline) => {
    if (offline.kind === HOSTED_DOWNLOADER_KIND) return recoverOfflineHostedDownloader(deps, offline)
  })
  if (!downloader) {
    throw (await hasDownloaderSetUp(deps)) ? new NoDownloaderOnlineError() : new NoDownloaderSetUpError()
  }
  return downloader
}

export async function rerouteQueuedDownloads(deps: Deps, env: Env, only?: string): Promise<DownloadRecord[]> {
  const moved: DownloadRecord[] = []
  const order = env.settings.downloaderOrder
  const hostedDownloaders = (await orderedDownloaders(deps, order)).filter(
    (downloader) => downloader.kind === HOSTED_DOWNLOADER_KIND,
  )
  for (const hosted of hostedDownloaders) {
    const waiting = (await deps.downloadsRepo.listAutoRoutedInQueue(hosted.id, REROUTE_BATCH)).filter(
      (download) => !only || download.id === only,
    )
    if (waiting.length === 0) continue
    const target = await firstOnline(deps, order, (downloader) => downloader.kind === HOSTED_DOWNLOADER_KIND)
    if (!target) return moved
    for (const download of waiting) {
      const record = await deps.downloadsRepo.update(download.userId, download.id, download.updatedAt, {
        downloaderId: target.id,
        status: 'submitting',
        stage: null,
        queueReason: null,
        error: null,
      })
      if (!record) continue
      await withdrawHostedDownload(deps, download)
      moved.push(await startMoved(deps, env, record, target))
    }
  }
  return moved
}

async function startMoved(
  deps: Deps,
  env: Env,
  record: DownloadRecord,
  downloader: DownloaderRecord,
): Promise<DownloadRecord> {
  try {
    return await startDownloadTask(deps, env, record, {
      downloader,
      ...(record.spec.stream ? { stream: record.spec.stream } : {}),
    })
  } catch (error) {
    const unknown = await deps.downloadsRepo.update(record.userId, record.id, record.updatedAt, {
      status: 'submissionUnknown',
      error: error instanceof Error ? error.message : 'The downloader did not take the task.',
    })
    await deps.downloadReconciliationQueue?.enqueue({ userId: record.userId, downloadId: record.id }, 30)
    return unknown ?? record
  }
}
