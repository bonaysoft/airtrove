import type { DownloadProgress } from '@shared/node-channel'
import { describe, expect, it } from 'vitest'
import { type DownloadRecord, newDownloadRecord } from './download'
import { progressOfNotification, progressOfTaskProgress, progressPatch } from './node-progress'

function running(patch: Partial<DownloadRecord> = {}): DownloadRecord {
  return {
    ...newDownloadRecord({
      userId: 'user-1',
      idempotencyKey: 'key',
      requestHash: 'hash',
      resourceRef: 'ref',
      resourceKey: 'btih:abc',
      downloaderId: 'downloader-1',
      storageId: null,
      infoHash: null,
      spec: { sourceType: 'magnet', uri: 'magnet:?xt=urn:btih:abc' },
      isAutoRouted: false,
    }),
    status: 'running',
    stage: 'downloading',
    downloaderNodeId: 'node-1',
    downloadedBytes: 4,
    totalBytes: 16,
    downloadBps: 100,
    connections: 5,
    seeders: 2,
    ...patch,
  }
}

const notified: DownloadProgress = {
  gid: 'bd58049c015e70db',
  status: 'active',
  totalLength: '16',
  completedLength: '8',
  uploadLength: '0',
  downloadSpeed: '0',
  uploadSpeed: '0',
  connections: '7',
  numSeeders: '3',
  airtrove: { downloadId: 'download-1', stage: 'downloading', storageUploadedLength: '0', storageUploadSpeed: '0' },
}

describe('a progress notification', () => {
  it('reads aria2’s decimal strings into the download’s counts', () => {
    expect(progressOfNotification(notified)).toEqual({
      downloadId: 'download-1',
      stage: 'downloading',
      downloadedBytes: 8,
      storageUploadedBytes: undefined,
      totalBytes: 16,
      downloadBps: 0,
      storageUploadBps: 0,
      connections: 7,
      seeders: 3,
    })
  })

  it('stores its counts, a zero speed among them', () => {
    expect(progressPatch(running(), progressOfNotification(notified), 'node-1')).toEqual({
      status: 'running',
      stage: 'downloading',
      checkedBytes: null,
      downloadedBytes: 8,
      storageUploadedBytes: 0,
      totalBytes: 16,
      downloadBps: 0,
      storageUploadBps: 0,
      connections: 7,
      seeders: 3,
    })
  })

  it('clears the seeders of a download that names none, and keeps a total it does not know', () => {
    const web = progressOfNotification({ ...notified, numSeeders: undefined, totalLength: '0', completedLength: '0' })
    expect(progressPatch(running(), web, 'node-1')).toMatchObject({
      downloadedBytes: 4,
      totalBytes: 16,
      seeders: null,
    })
  })

  it('shows a download its node queues as queued without a stage, and keeps a paused one paused', () => {
    const queued = progressOfNotification({
      ...notified,
      status: 'waiting',
      airtrove: { ...notified.airtrove, stage: 'queued' },
    })
    expect(progressPatch(running(), queued, 'node-1')).toMatchObject({ status: 'queued', stage: null })
    expect(progressPatch(running({ status: 'pausing' }), queued, 'node-1')).toMatchObject({ status: 'pausing' })
  })

  it('places the download on the reporting node and clears an earlier error', () => {
    expect(
      progressPatch(running({ downloaderNodeId: null, error: 'offline' }), progressOfNotification(notified), 'node-2'),
    ).toMatchObject({ downloaderNodeId: 'node-2', error: null })
  })
})

describe('task.progress from a node of the previous release', () => {
  it('keeps the connections and seeders it does not report', () => {
    const legacy = progressOfTaskProgress({
      type: 'task.progress',
      downloadId: 'download-1',
      stage: 'uploading',
      downloadedBytes: 16,
      storageUploadedBytes: 8,
      totalBytes: 16,
      downloadBps: 0,
      storageUploadBps: 50,
    })
    expect(progressPatch(running(), legacy, 'node-1')).toEqual({
      status: 'running',
      stage: 'uploading',
      checkedBytes: null,
      downloadedBytes: 16,
      storageUploadedBytes: 8,
      totalBytes: 16,
      downloadBps: 0,
      storageUploadBps: 50,
      connections: 5,
      seeders: 2,
    })
  })
})
