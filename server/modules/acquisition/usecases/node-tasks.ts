import {
  DOWNLOAD_TASK_GROUP_STATUSES,
  DOWNLOAD_TASK_GROUPS,
  type DownloadTaskGroup,
} from '@shared/download-task-groups'
import { parseTmdbMediaKey } from '@shared/media-key'
import type {
  AdminDownloadTask,
  AdminDownloadTaskDetails,
  AdminDownloadTaskLive,
  AdminDownloadTaskPage,
  AdminDownloadTaskWatch,
} from '@shared/types/acquisition'
import { downloadEpisodes, isStreamableNow, type TorrentFile } from '../domain/availability'
import { liveDetail, liveDetailCalls } from '../domain/node-rpc'
import type {
  AdminDownloadFilter,
  DownloadRecord,
  DownloadRequestView,
  DownloadStatus,
  OwnedDownloadRecord,
  TaskViews,
} from '../ports'
import type { Deps } from './deps'
import { pausable } from './downloads'

const LAYOUT_STATUSES: readonly DownloadStatus[] = DOWNLOAD_TASK_GROUP_STATUSES.active

export interface NodeTaskQuery extends AdminDownloadFilter {
  group?: DownloadTaskGroup
  page: number
  pageSize: number
}

export async function listNodeTasks(
  deps: Deps,
  requests: TaskViews,
  query: NodeTaskQuery,
): Promise<AdminDownloadTaskPage> {
  const filter: AdminDownloadFilter = { downloaderId: query.downloaderId, requesterId: query.requesterId }
  const [page, byStatus] = await Promise.all([
    deps.downloadsRepo.listAll({
      ...filter,
      statuses: query.group ? DOWNLOAD_TASK_GROUP_STATUSES[query.group] : undefined,
      page: query.page,
      pageSize: query.pageSize,
    }),
    deps.downloadsRepo.countByStatus(filter),
  ])
  const counts = { all: 0, active: 0, queued: 0, completed: 0, failed: 0 }
  for (const group of DOWNLOAD_TASK_GROUPS) {
    counts[group] = DOWNLOAD_TASK_GROUP_STATUSES[group].reduce((sum, status) => sum + (byStatus[status] ?? 0), 0)
    counts.all += counts[group]
  }
  return {
    items: (await describeTasks(deps, requests, page.items)).map(({ task }) => task),
    pagination: {
      page: query.page,
      pageSize: query.pageSize,
      totalItems: page.total,
      totalPages: Math.ceil(page.total / query.pageSize),
    },
    counts,
  }
}

export async function getNodeTask(
  deps: Deps,
  requests: TaskViews,
  id: string,
): Promise<AdminDownloadTaskDetails | null> {
  const record = await deps.downloadsRepo.findOwnedById(id)
  if (!record) return null
  const [described] = await describeTasks(deps, requests, [record])
  if (!described) return null
  const [storage, { torrentFiles, ...torrent }, live] = await Promise.all([
    record.storageId ? deps.storagesRepo?.get(record.storageId) : null,
    torrentContents(deps, record),
    liveContents(deps, record),
  ])
  return {
    ...described.task,
    storage: storage ? { id: storage.id, name: storage.name } : null,
    destination: record.resultTargetFolder ?? record.spec.targetFolder ?? null,
    ...torrent,
    watch: deps.streamBuffer ? watchTarget(record, described.request, described.task.work, torrentFiles) : null,
    live,
  }
}

// [spec: downloads/tasks/showing/stored-details-when-node-unreachable]
async function liveContents(deps: Deps, record: OwnedDownloadRecord): Promise<AdminDownloadTaskLive | null> {
  if (!LAYOUT_STATUSES.includes(record.status) || !deps.downloaderHub) return null
  const answer = await deps.downloaderHub
    .callNode(record.downloaderId, record.id, await liveDetailCalls(record.id))
    .catch(() => null)
  return answer?.answered ? liveDetail(answer.results) : null
}

async function torrentContents(
  deps: Deps,
  record: DownloadRecord,
): Promise<Pick<AdminDownloadTaskDetails, 'pieces' | 'files'> & { torrentFiles: TorrentFile[] | null }> {
  if (record.status === 'completed') {
    const uploads = (await deps.downloadUploadsRepo?.listByDownload(record.id)) ?? []
    return {
      pieces: null,
      files: uploads
        .filter((upload) => upload.status === 'completed')
        .sort((a, b) => (a.fileIdx ?? 0) - (b.fileIdx ?? 0))
        .map((upload) => ({ path: upload.fileName, sizeBytes: upload.totalBytes })),
      torrentFiles: null,
    }
  }
  const none = { pieces: null, files: [], torrentFiles: null }
  if (!LAYOUT_STATUSES.includes(record.status) || !deps.downloaderHub) return none
  const layout = await deps.downloaderHub.getStreamLayout(record.downloaderId, record.id).catch(() => null)
  if (!layout) return none
  return {
    pieces: { count: layout.pieceCount, length: layout.pieceLength },
    files: layout.files.map((file) => ({ path: file.path, sizeBytes: file.length })),
    torrentFiles: layout.files.map(({ fileIdx, path, length }) => ({ fileIdx, path, length })),
  }
}

function watchTarget(
  record: DownloadRecord,
  request: DownloadRequestView | null,
  work: AdminDownloadTask['work'],
  files: TorrentFile[] | null,
): AdminDownloadTaskWatch | null {
  if (!isStreamableNow({ status: record.status, sourceType: record.spec.sourceType })) return null
  const mediaKey = request?.mediaKey ?? record.resourceKey
  const title = mediaKey ? parseTmdbMediaKey(mediaKey) : null
  if (!title) return null
  if (title.kind === 'movie') return { kind: 'movie', tmdbId: title.tmdbId }
  const seasonNumber = work?.seasonNumber
  if (seasonNumber == null) return null
  const held = downloadEpisodes(record.spec.title ?? null, files, seasonNumber)
  if (held.wholeSeason) return null
  const episodes = [...held.episodes].filter(([, fileIdx]) => fileIdx !== null).map(([episode]) => episode)
  if (episodes.length === 0) return null
  return { kind: 'episode', tmdbId: title.tmdbId, seasonNumber, episodeNumber: Math.min(...episodes) }
}

async function describeTasks(
  deps: Deps,
  taskViews: TaskViews,
  records: OwnedDownloadRecord[],
): Promise<Array<{ task: AdminDownloadTask; request: DownloadRequestView | null }>> {
  if (records.length === 0) return []
  const [requests, downloaders, indexers] = await Promise.all([
    taskViews.listByDownloads(records.map((record) => record.id)),
    deps.downloadersRepo.list(),
    deps.indexersRepo.list(),
  ])
  const requestById = new Map(requests.map((request) => [request.id, request]))
  const requestByDownload = new Map<string, DownloadRequestView>()
  for (const record of records) {
    const request = record.requestId ? requestById.get(record.requestId) : undefined
    if (request) requestByDownload.set(record.id, request)
  }
  const works = await taskViews.worksOf(
    records.map((record) => ({
      id: record.id,
      resourceKey: record.resourceKey,
      name: record.spec.title ?? record.resultName ?? '',
      label: record.spec.work ?? null,
      request: requestByDownload.get(record.id) ?? null,
    })),
  )
  const downloaderNames = new Map(
    downloaders.map((downloader) => [downloader.id, downloader.description ?? downloader.node?.nodeName ?? null]),
  )
  const downloaderKinds = new Map(downloaders.map((downloader) => [downloader.id, downloader.kind]))
  const indexerNames = new Map(indexers.map((indexer) => [indexer.id, indexer.description ?? indexer.kind]))
  return records.map((record) => {
    const request = requestByDownload.get(record.id) ?? null
    const task: AdminDownloadTask = {
      id: record.id,
      status: record.status,
      stage: record.stage,
      name: record.spec.title ?? record.resultName ?? record.resourceKey,
      resourceKey: record.resourceKey,
      downloaderId: record.downloaderId,
      downloaderName: downloaderNames.get(record.downloaderId) ?? record.downloaderId,
      requester: request
        ? { id: request.requestedByUserId, name: request.requesterName }
        : { id: record.userId, name: record.ownerName },
      request: request
        ? {
            id: request.id,
            title: request.display.title,
            year: request.display.year,
            imageUrl: request.display.imageUrl,
            seasonNumber: request.seasonNumber,
            indexer: record.indexerId ? (indexerNames.get(record.indexerId) ?? null) : null,
            grade: record.spec.title ? taskViews.releaseGrade(request.kind, record.spec.title) : null,
          }
        : null,
      work: works.get(record.id) ?? null,
      infoHash: record.infoHash,
      totalBytes: record.totalBytes,
      downloadedBytes: record.downloadedBytes,
      storageUploadedBytes: record.storageUploadedBytes,
      checkedBytes: record.checkedBytes,
      downloadBps: record.downloadBps,
      storageUploadBps: record.storageUploadBps,
      connections: record.connections,
      seeders: record.seeders,
      pausable: pausable(record, downloaderKinds.get(record.downloaderId)),
      error: record.error,
      failureCode: record.failureCode,
      leftOutFiles: record.leftOutFiles,
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
      completedAt: record.completedAt,
    }
    return { task, request }
  })
}
