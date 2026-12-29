import type { LiveEvent } from '@shared/types/platform'
import { QueryClient } from '@tanstack/react-query'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createLiveEventHandler, patchDownloadProgress } from './live'
import { queryKeys } from './query-keys'

const progress: Extract<LiveEvent, { type: 'download.progress' }> = {
  type: 'download.progress',
  id: 'd1',
  stage: 'downloading',
  downloadedBytes: 500,
  storageUploadedBytes: 0,
  checkedBytes: null,
  totalBytes: 1_000,
  downloadBps: 2_048,
  storageUploadBps: 0,
  connections: null,
  seeders: null,
}

afterEach(() => vi.useRealTimers())

describe('patchDownloadProgress', () => {
  it('updates every shape that shows the download, and leaves the rest as it was', () => {
    const other = { id: 'd2', downloadedBytes: 1, totalBytes: 2 }
    const data = {
      pages: [{ items: [{ id: 'd1', name: 'Film', downloadedBytes: 0, totalBytes: 1_000, downloadBps: 0 }, other] }],
      availability: { id: 'd1', downloadedBytes: 0, totalBytes: 1_000, progress: 0 },
      request: { id: 'r1', download: { id: 'd1', status: 'running', downloadedBytes: 0, totalBytes: null } },
    }

    const next = patchDownloadProgress(data, progress)

    expect(next.pages[0].items[0]).toEqual({
      id: 'd1',
      name: 'Film',
      downloadedBytes: 500,
      totalBytes: 1_000,
      downloadBps: 2_048,
    })
    expect(next.pages[0].items[1]).toBe(other)
    expect(next.availability.progress).toBe(0.5)
    expect(next.request.download).toEqual({ id: 'd1', status: 'running', downloadedBytes: 500, totalBytes: 1_000 })
    expect(patchDownloadProgress(other, progress)).toBe(other)
  })
})

describe('createLiveEventHandler', () => {
  it('coalesces scan batches without refreshing storage usage or unmatched files', async () => {
    vi.useFakeTimers()
    const client = new QueryClient()
    const handler = createLiveEventHandler(client)
    const invalidate = vi.spyOn(client, 'invalidateQueries')
    client.setQueryData(queryKeys.storageUsage, {})
    client.setQueryData(queryKeys.scanFiles.counts, {})
    client.setQueryData(queryKeys.storageScans, [])
    for (let i = 0; i < 5; i++) {
      handler.handle({ type: 'storage-scan.changed', id: String(i) })
      await vi.advanceTimersByTimeAsync(300)
    }
    expect(invalidate).toHaveBeenCalledTimes(1)
    expect(client.getQueryState(queryKeys.storageScans)?.isInvalidated).toBe(true)
    expect(client.getQueryState(queryKeys.storageUsage)?.isInvalidated).toBe(false)
    expect(client.getQueryState(queryKeys.scanFiles.counts)?.isInvalidated).toBe(false)
    handler.handle({ type: 'storage-scan.changed', id: 'last' })
    await vi.advanceTimersByTimeAsync(1500)
    expect(invalidate).toHaveBeenCalledTimes(2)
    handler.handle({ type: 'storage-scan.changed', id: 'after' })
    handler.dispose()
    await vi.advanceTimersByTimeAsync(1500)
    expect(invalidate).toHaveBeenCalledTimes(2)
  })

  it('applies pushed progress without a request and reads changed lists again once [spec: downloads/tasks/progress/live-progress, downloads/tasks/progress/live-change-reconciles]', async () => {
    vi.useFakeTimers()
    const client = new QueryClient()
    const list = vi.fn(async () => ({ items: [{ id: 'd1', downloadedBytes: 0, totalBytes: 1_000 }] }))
    await client.fetchQuery({ queryKey: queryKeys.downloadTasks('all'), queryFn: list })
    const handler = createLiveEventHandler(client)

    handler.handle(progress)
    expect(client.getQueryData(queryKeys.downloadTasks('all'))).toEqual({
      items: [{ id: 'd1', downloadedBytes: 500, totalBytes: 1_000 }],
    })
    expect(list).toHaveBeenCalledTimes(1)

    handler.handle({ type: 'download.changed', id: 'd1' })
    handler.handle({ type: 'download.changed', id: 'd1' })
    expect(client.getQueryState(queryKeys.downloadTasks('all'))?.isInvalidated).toBe(false)
    await vi.advanceTimersByTimeAsync(300)
    expect(client.getQueryState(queryKeys.downloadTasks('all'))?.isInvalidated).toBe(true)
    handler.dispose()
  })
})
