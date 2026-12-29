import type { LiveEventsGateway } from '@server/modules/platform'
import { NO_LISTENER_PAUSE_MS } from '@server/modules/platform/usecases/live-events'
import type { LiveEvent } from '@shared/types/platform'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { DownloadersRepo, DownloadRecord, DownloadsRepo } from '../ports'
import {
  PROGRESS_EVENT_INTERVAL_MS,
  resetLiveEventThrottle,
  withLiveDownloaders,
  withLiveDownloads,
} from './live-events'

const base: DownloadRecord = {
  id: 'download-1',
  userId: 'user-1',
  idempotencyKey: 'key',
  requestHash: 'hash',
  resourceRef: 'ref',
  resourceKey: 'tmdb:movie:1',
  downloaderId: 'downloader-1',
  storageId: null,
  infoHash: null,
  spec: { sourceType: 'magnet', uri: 'magnet:?xt=urn:btih:abc', title: 'Movie' },
  status: 'running',
  stage: 'downloading',
  downloadedBytes: 0,
  storageUploadedBytes: 0,
  checkedBytes: null,
  totalBytes: 1_000,
  downloadBps: 0,
  storageUploadBps: 0,
  connections: null,
  seeders: null,
  failureCode: null,
  resultObjectId: null,
  resultName: null,
  resultTargetFolder: null,
  leftOutFiles: [],
  error: null,
  suspensionCreatedAt: null,
  cancellationCreatedAt: null,
  downloaderNodeId: null,
  queueReason: null,
  isAutoRouted: false,
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z',
  completedAt: null,
  requestId: null,
  forUserId: null,
  indexerId: null,
}

let stored: DownloadRecord
let published: LiveEvent[]
let listeners: number
let live: LiveEventsGateway

function repo(): DownloadsRepo {
  const inner = {
    getAssigned: async () => stored,
    update: async (_userId: string, _id: string, _at: string, patch: Partial<DownloadRecord>) => {
      stored = { ...stored, ...patch }
      return stored
    },
  } as unknown as DownloadsRepo
  return withLiveDownloads(inner, live)
}

async function report(patch: Partial<DownloadRecord>) {
  const downloads = repo()
  const current = await downloads.getAssigned('downloader-1', 'download-1')
  await downloads.update('user-1', 'download-1', current?.updatedAt ?? '', patch)
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date('2026-12-04T00:00:00.000Z'))
  resetLiveEventThrottle()
  stored = base
  published = []
  listeners = 1
  live = {
    publish: vi.fn(async (event: LiveEvent) => {
      published.push(event)
      return { listeners }
    }),
  }
})

afterEach(() => vi.useRealTimers())

describe('withLiveDownloads [spec: downloads/tasks/progress/progress-pushed]', () => {
  it('sends a running download’s progress at most every five seconds', async () => {
    await report({ status: 'running', downloadedBytes: 100, downloadBps: 50 })
    vi.advanceTimersByTime(2_000)
    await report({ status: 'running', downloadedBytes: 200, downloadBps: 50 })
    vi.advanceTimersByTime(PROGRESS_EVENT_INTERVAL_MS)
    await report({ status: 'running', downloadedBytes: 300, downloadBps: 60 })

    expect(published).toEqual([
      expect.objectContaining({ type: 'download.progress', id: 'download-1', downloadedBytes: 100 }),
      expect.objectContaining({ type: 'download.progress', id: 'download-1', downloadedBytes: 300, downloadBps: 60 }),
    ])
  })

  it('says a download changed when its state moves, however soon', async () => {
    await report({ status: 'running', downloadedBytes: 100 })
    await report({ status: 'completed', downloadedBytes: 1_000, downloadBps: 0 })

    expect(published.map((event) => event.type)).toEqual(['download.progress', 'download.changed'])
  })

  it('stops sending progress for a while once nobody listens, but still sends changes', async () => {
    listeners = 0
    await report({ status: 'running', downloadedBytes: 100 })
    vi.advanceTimersByTime(PROGRESS_EVENT_INTERVAL_MS)
    await report({ status: 'running', downloadedBytes: 200 })
    await report({ status: 'paused', downloadBps: 0 })
    vi.advanceTimersByTime(NO_LISTENER_PAUSE_MS)
    await report({ status: 'paused', downloadedBytes: 250 })

    expect(published.map((event) => event.type)).toEqual(['download.progress', 'download.changed', 'download.progress'])
  })

  it('never fails the write when publishing fails', async () => {
    live.publish = vi.fn(async () => {
      throw new Error('hub down')
    })
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)

    await expect(report({ status: 'completed' })).resolves.toBeUndefined()
    expect(stored.status).toBe('completed')
  })
})

describe('withLiveDownloads, writes other than a node report', () => {
  it('says which download was created, deleted or failed with its downloader, and remembers what it read', async () => {
    const inner = {
      create: async () => true,
      delete: async () => true,
      failUnfinished: async () => [{ ...base, id: 'download-2' }],
      get: async () => base,
      findById: async () => base,
      update: async (_userId: string, _id: string, _at: string, patch: Partial<DownloadRecord>) => ({
        ...base,
        ...patch,
      }),
    } as unknown as DownloadsRepo
    const downloads = withLiveDownloads(inner, live)

    await downloads.create(base)
    await downloads.delete('user-1', 'download-1', base.updatedAt)
    await downloads.failUnfinished('downloader-1', 'gone', base.updatedAt)
    await downloads.get('user-1', 'download-1')
    await downloads.update('user-1', 'download-1', base.updatedAt, { downloadedBytes: 10 })
    await downloads.findById('download-1')
    await downloads.update('user-1', 'download-1', base.updatedAt, { error: 'x' })

    expect(published.map((event) => [event.type, 'id' in event ? event.id : null])).toEqual([
      ['download.changed', 'download-1'],
      ['download.changed', 'download-1'],
      ['download.changed', 'download-2'],
      ['download.progress', 'download-1'],
      ['download.changed', 'download-1'],
    ])
  })

  it('says nothing for a write that did not happen, and wraps nothing without a LiveHub', async () => {
    const inner = {
      create: async () => false,
      delete: async () => false,
      update: async () => null,
    } as unknown as DownloadsRepo
    const downloads = withLiveDownloads(inner, live)

    await downloads.create(base)
    await downloads.delete('user-1', 'download-1', base.updatedAt)
    await downloads.update('user-1', 'download-1', base.updatedAt, { status: 'completed' })

    expect(published).toEqual([])
    expect(withLiveDownloads(inner, undefined)).toBe(inner)
  })
})

describe('withLiveDownloaders', () => {
  it('tells administrators which downloader changed', async () => {
    const downloaders = withLiveDownloaders(
      {
        update: async () => ({ id: 'd1' }),
        delete: async () => true,
        bindNode: async () => null,
        recordNodePresence: async () => undefined,
      } as unknown as DownloadersRepo,
      live,
    )
    await downloaders.update('d1', {} as never, '')
    await downloaders.delete('d2', '')
    await downloaders.bindNode({ downloaderId: 'd3' } as never)
    await downloaders.recordNodePresence('d4', {} as never)

    expect(vi.mocked(live.publish).mock.calls).toEqual([
      [{ type: 'downloader.changed', id: 'd1' }, 'admins'],
      [{ type: 'downloader.changed', id: 'd2' }, 'admins'],
      [{ type: 'downloader.changed', id: 'd4' }, 'admins'],
    ])
    expect(withLiveDownloaders({} as DownloadersRepo, undefined)).toEqual({})
  })
})
