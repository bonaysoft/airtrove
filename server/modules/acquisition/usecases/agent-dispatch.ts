import { readConfig } from '@server/config'
import type { Env } from '@server/env'
import { ResourceConflictError, ResourceUpstreamError } from '@server/kernel/errors'
import type { HostedTaskRef, InstanceKey } from '@server/modules/platform'
import { HOSTED_DOWNLOADER_KIND } from '@shared/types/acquisition'
import { HOSTED_DOWNLOAD_SERVICE, type HostedTaskClass } from '@shared/types/platform'
import {
  type AgentTaskAssignment,
  type DownloaderRecord,
  type DownloadRecord,
  type DownloadStatus,
  DownloadSubmissionRejectedError,
} from '../ports'
import type { Deps } from './deps'
import { issueDownloadUploadToken } from './download-upload-token'
import { recoverOfflineHostedDownloader } from './downloaders'
import { issueShareSourceToken } from './share-source-token'

export async function startDownloadTask(
  deps: Deps,
  env: Env,
  record: DownloadRecord,
  options: { stream?: { fileIdx: number }; downloader?: DownloaderRecord } = {},
): Promise<DownloadRecord> {
  const { stream } = options
  const downloader = options.downloader ?? (await deps.downloadersRepo.get(record.downloaderId))
  const current = stream
    ? ((await deps.downloadsRepo.update(record.userId, record.id, record.updatedAt, {
        spec: { ...record.spec, stream },
      })) ?? record)
    : record
  if (downloader?.kind === HOSTED_DOWNLOADER_KIND) {
    if (deps.downloaderHub) {
      const status = await deps.downloaderHub.getStatus(downloader.id).catch(() => null)
      if (status && !status.online) await recoverOfflineHostedDownloader(deps, downloader)
    }
    return submitHostedDownload(deps, downloader, current)
  }
  await dispatchToHub(deps, env, current, stream)
  return (
    (await deps.downloadsRepo.update(current.userId, current.id, current.updatedAt, {
      status: 'submitted',
      stage: 'downloading',
      error: null,
    })) ?? current
  )
}

export async function dispatchToHub(
  deps: Deps,
  env: Env,
  record: DownloadRecord,
  stream = record.spec.stream,
): Promise<void> {
  if (!deps.downloaderHub) throw new ResourceUpstreamError('Downloader hub is not configured.')
  await deps.downloaderHub.assignTask(record.downloaderId, await taskAssignment(deps, env, record, stream))
}

export async function taskAssignment(
  deps: Deps,
  env: Env,
  record: DownloadRecord,
  stream = record.spec.stream,
): Promise<AgentTaskAssignment> {
  if (!record.storageId) throw new ResourceConflictError('An enabled storage is required for agent downloads.')
  const config = readConfig(env)
  const uploadToken = await issueDownloadUploadToken(env.downloadResourceRefSecret, {
    downloadId: record.id,
    storageId: record.storageId,
    downloaderId: record.downloaderId,
    userId: record.userId,
  })
  const resource = await shareSourceResource(env, record)
  return {
    type: 'task.assign',
    downloadId: record.id,
    storageId: record.storageId,
    uploadToken,
    manifestUrl: `${config.resourceUrl}/downloads/${record.id}/manifest`,
    uploadChallengeUrl: `${config.resourceUrl}/downloads/${record.id}/upload-challenges`,
    uploadBaseUrl: `${config.resourceUrl}/downloads/${record.id}/uploads`,
    resource: {
      sourceType: record.spec.sourceType,
      uri: resource.uri,
      title: record.spec.title,
      ...(resource.files ? { files: resource.files } : {}),
    },
    ...(stream && deps.streamBuffer ? { stream } : {}),
    acceptsTags: true,
    issuedAt: Date.now(),
  }
}

export async function submitHostedDownload(
  deps: Deps,
  downloader: DownloaderRecord,
  record: DownloadRecord,
): Promise<DownloadRecord> {
  const { key, task } = await hostedTask(deps, downloader, record)
  const state = await deps.licensing.cloud.submitTask(key, task)
  const updated = await deps.downloadsRepo.update(record.userId, record.id, record.updatedAt, {
    status: state.status === 'queued' ? 'queued' : 'submitted',
    stage: null,
    queueReason: state.status === 'queued' ? (state.reason ?? null) : null,
    downloaderNodeId: null,
    error: null,
  })
  return updated ?? (await deps.downloadsRepo.get(record.userId, record.id)) ?? record
}

export async function resumeHostedDownload(
  deps: Deps,
  downloader: DownloaderRecord,
  record: DownloadRecord,
): Promise<DownloadRecord> {
  const { key, task } = await hostedTask(deps, downloader, record)
  const state = await deps.licensing.cloud.resumeTask(key, task)
  const updated = await deps.downloadsRepo.update(record.userId, record.id, record.updatedAt, {
    status: state.status === 'queued' ? 'queued' : 'submitted',
    stage: null,
    queueReason: state.status === 'queued' ? (state.reason ?? null) : null,
    suspensionCreatedAt: null,
    error: null,
  })
  return updated ?? (await deps.downloadsRepo.get(record.userId, record.id)) ?? record
}

export async function withdrawHostedDownload(deps: Deps, record: DownloadRecord): Promise<void> {
  const downloader = await deps.downloadersRepo.get(record.downloaderId)
  if (downloader?.kind !== HOSTED_DOWNLOADER_KIND || record.downloaderNodeId) return
  try {
    const { key, task } = await hostedTask(deps, downloader, record)
    await deps.licensing.cloud.withdrawTask(key, task)
  } catch (error) {
    console.warn('Could not withdraw the hosted task', error)
  }
}

const CLAIMABLE_STATUSES: readonly DownloadStatus[] = ['submitting', 'submissionUnknown', 'queued', 'submitted']

export type HostedClaimRefusal = 'not-hosted-node' | 'not-waiting'

export type HostedClaimAnswer =
  | AgentTaskAssignment
  | { type: 'task.refused'; downloadId: string; reason: HostedClaimRefusal }

export async function claimHostedTask(
  deps: Deps,
  env: Env,
  claim: { downloaderId: string; nodeId: string | null; downloadId: string },
): Promise<HostedClaimAnswer> {
  const refused = (reason: HostedClaimRefusal) => ({
    type: 'task.refused' as const,
    downloadId: claim.downloadId,
    reason,
  })
  const downloader = await deps.downloadersRepo.getEnabled(claim.downloaderId)
  if (
    downloader?.kind !== HOSTED_DOWNLOADER_KIND ||
    !claim.nodeId ||
    !downloader.nodes.some((node) => node.id === claim.nodeId)
  ) {
    return refused('not-hosted-node')
  }
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const current = await deps.downloadsRepo.getAssigned(downloader.id, claim.downloadId)
    if (!current) return refused('not-waiting')
    if (current.status === 'paused') {
      if (current.downloaderNodeId !== claim.nodeId) return refused('not-waiting')
      const resumed = await deps.downloadsRepo.update(current.userId, current.id, current.updatedAt, {
        status: 'resuming',
        queueReason: null,
        suspensionCreatedAt: null,
        error: null,
      })
      if (resumed) return taskAssignment(deps, env, resumed, resumed.spec.stream)
      continue
    }
    if (current.downloaderNodeId && current.downloaderNodeId !== claim.nodeId) return refused('not-waiting')
    const runningOnRestartedNode =
      current.downloaderNodeId === claim.nodeId && ON_NODE_STATUSES.includes(current.status)
    if (!runningOnRestartedNode && !CLAIMABLE_STATUSES.includes(current.status)) return refused('not-waiting')
    const claimed = await deps.downloadsRepo.update(current.userId, current.id, current.updatedAt, {
      status: 'submitted',
      stage: 'downloading',
      queueReason: null,
      downloaderNodeId: claim.nodeId,
      downloadBps: 0,
      storageUploadBps: 0,
      error: null,
    })
    if (claimed) return taskAssignment(deps, env, claimed, claimed.spec.stream)
  }
  return refused('not-waiting')
}

export const ON_NODE_STATUSES: readonly DownloadStatus[] = ['submitted', 'running', 'resuming']

export async function requeueNodeDownloads(
  deps: Deps,
  _env: Env,
  node: { downloaderId: string; nodeId: string },
): Promise<void> {
  const downloader = await deps.downloadersRepo.getEnabled(node.downloaderId)
  if (downloader?.kind === 'agent') {
    for (const download of await deps.downloadsRepo.listAssigned(downloader.id, ['running', 'resuming', 'pausing'])) {
      await deps.downloadsRepo.update(download.userId, download.id, download.updatedAt, {
        status: download.status === 'pausing' ? 'paused' : 'submitted',
        stage: null,
        downloadBps: 0,
        storageUploadBps: 0,
      })
    }
    return
  }
  if (downloader?.kind !== HOSTED_DOWNLOADER_KIND) return
  for (const download of await deps.downloadsRepo.listOnNode(node.nodeId, ON_NODE_STATUSES)) {
    const released = await deps.downloadsRepo.update(download.userId, download.id, download.updatedAt, {
      status: 'submitting',
      stage: null,
      downloaderNodeId: null,
      downloadBps: 0,
      storageUploadBps: 0,
    })
    if (!released) continue
    try {
      await submitHostedDownload(deps, downloader, released)
    } catch (error) {
      await deps.downloadsRepo.update(released.userId, released.id, released.updatedAt, {
        status: 'submissionUnknown',
        error: error instanceof Error ? error.message : 'The cloud did not take the task.',
      })
      await deps.downloadReconciliationQueue?.enqueue({ userId: released.userId, downloadId: released.id }, 60)
    }
  }
}

async function hostedTask(
  deps: Deps,
  downloader: DownloaderRecord,
  record: DownloadRecord,
): Promise<{ key: InstanceKey; task: HostedTaskRef }> {
  const { cloud_registration: registration, cloud_registration_key: key } = await deps.siteSettings.getMany([
    'cloud_registration',
    'cloud_registration_key',
  ])
  const service = registration?.services.find((item) => item.key === HOSTED_DOWNLOAD_SERVICE)
  const attachmentId = downloader.attachment?.attachmentId
  if (!key || !service || !attachmentId) {
    throw new DownloadSubmissionRejectedError('Hosted download is not attached to the cloud.')
  }
  return {
    key,
    task: {
      serviceEndpoint: service.endpoint,
      attachmentId,
      downloadId: record.id,
      class: hostedTaskClass(record.spec.sourceType),
    },
  }
}

function hostedTaskClass(sourceType: DownloadRecord['spec']['sourceType']): HostedTaskClass {
  return sourceType === 'http' ? 'direct' : 'torrent'
}

interface ShareSourceResource {
  uri: string
  files?: Array<{ path: string; sizeBytes: number; uri: string }>
}

async function shareSourceResource(env: Env, record: DownloadRecord): Promise<ShareSourceResource> {
  const source = record.spec.shareSource
  if (!source) return { uri: record.spec.uri }
  const files = await Promise.all(
    source.files.map(async (file) => {
      const token = await issueShareSourceToken(env.downloadResourceRefSecret, {
        downloadId: record.id,
        downloaderId: record.downloaderId,
        fileId: file.id,
        filePath: file.path,
        fileSizeBytes: file.sizeBytes,
      })
      const separator = record.spec.uri.includes('?') ? '&' : '?'
      return {
        path: file.path,
        sizeBytes: file.sizeBytes,
        uri: `${record.spec.uri}${separator}token=${encodeURIComponent(token)}`,
      }
    }),
  )
  const [first] = files
  return { uri: first?.uri ?? record.spec.uri, ...(files.length > 1 ? { files } : {}) }
}
