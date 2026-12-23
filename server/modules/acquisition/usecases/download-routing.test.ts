import type { Env } from '@server/env'
import { createMemorySiteSettings } from '@server/modules/platform'
import { describe, expect, it, vi } from 'vitest'
import type { DownloadRecord } from '../domain/download'
import { type DownloaderRecord, NoDownloaderSetUpError } from '../ports'
import type { Deps } from './deps'
import {
  NoDownloaderOnlineError,
  orderedDownloaders,
  pickAutomaticDownloader,
  rerouteQueuedDownloads,
} from './download-routing'

const env = {
  PUBLIC_APP_ORIGIN: 'https://app.test',
  authSecret: 'unit-test-better-auth-secret-0123456789abcdef',
  downloadResourceRefSecret: '0123456789abcdef0123456789abcdef',
  settings: { downloaderOrder: [] },
} as unknown as Env

function downloader(id: string, kind: DownloaderRecord['kind'] = 'agent'): DownloaderRecord {
  return { id, kind, enabled: true, nodes: [], attachment: null } as unknown as DownloaderRecord
}

function waiting(id: string, patch: Partial<DownloadRecord> = {}): DownloadRecord {
  return {
    id,
    userId: 'user-1',
    downloaderId: 'hosted',
    storageId: 'storage-1',
    status: 'queued',
    queueReason: 'account-limit',
    downloaderNodeId: null,
    isAutoRouted: true,
    spec: { sourceType: 'magnet', uri: 'magnet:?xt=urn:btih:abc', stream: { fileIdx: 1 } },
    updatedAt: 't0',
    ...patch,
  } as DownloadRecord
}

function fixture(input: { downloaders: DownloaderRecord[]; online: string[]; downloads?: DownloadRecord[] }) {
  const rows = new Map((input.downloads ?? []).map((row) => [row.id, row]))
  const assignTask = vi.fn(async (_downloaderId: string, _assignment: unknown) => ({ delivered: true, queued: false }))
  const enqueue = vi.fn(async () => undefined)
  const deps = {
    downloadersRepo: {
      listEnabled: async () => input.downloaders,
      get: async (id: string) => input.downloaders.find((item) => item.id === id) ?? null,
    },
    downloaderHub: {
      getStatus: async (id: string) => ({ online: input.online.includes(id) }),
      assignTask,
    },
    downloadsRepo: {
      listAutoRoutedInQueue: async (downloaderId: string) =>
        [...rows.values()].filter((row) => row.downloaderId === downloaderId && row.status === 'queued'),
      update: async (_userId: string, id: string, at: string, patch: Partial<DownloadRecord>) => {
        const row = rows.get(id)
        if (!row || row.updatedAt !== at) return null
        const next = { ...row, ...patch, updatedAt: `${at}+` }
        rows.set(id, next)
        return next
      },
    },
    siteSettings: createMemorySiteSettings(),
    downloadReconciliationQueue: { enqueue },
    streamBuffer: {},
  } as unknown as Deps
  return { deps, rows, assignTask, enqueue }
}

describe('routing automatic downloads (ADR 0014 decision 2)', () => {
  it("orders the downloaders by the administrator's order, the hosted one first until one is saved", async () => {
    const downloaders = [downloader('own-1'), downloader('hosted', 'hosted'), downloader('own-2')]
    const { deps } = fixture({ downloaders, online: [] })
    expect((await orderedDownloaders(deps, [])).map((item) => item.id)).toEqual(['hosted', 'own-1', 'own-2'])
    expect((await orderedDownloaders(deps, ['own-2', 'hosted'])).map((item) => item.id)).toEqual([
      'own-2',
      'hosted',
      'own-1',
    ])
  })

  it('picks the first online downloader in the order, and says when none is online', async () => {
    const downloaders = [downloader('hosted', 'hosted'), downloader('own-1')]
    expect((await pickAutomaticDownloader(fixture({ downloaders, online: ['own-1'] }).deps, [])).id).toBe('own-1')
    await expect(pickAutomaticDownloader(fixture({ downloaders, online: [] }).deps, [])).rejects.toBeInstanceOf(
      NoDownloaderOnlineError,
    )
    const noHub = fixture({ downloaders, online: ['own-1'] })
    ;(noHub.deps as { downloaderHub?: unknown }).downloaderHub = undefined
    await expect(pickAutomaticDownloader(noHub.deps, [])).rejects.toBeInstanceOf(NoDownloaderOnlineError)
  })

  it('says that none is set up when no enabled downloader is hosted or has a node', async () => {
    const pick = (downloaders: DownloaderRecord[]) =>
      pickAutomaticDownloader(fixture({ downloaders, online: [] }).deps, [])
    await expect(pick([])).rejects.toBeInstanceOf(NoDownloaderSetUpError)
    await expect(pick([{ ...downloader('own-1'), node: null }])).rejects.toBeInstanceOf(NoDownloaderSetUpError)
  })

  it("moves the downloads waiting in the cloud's queue to the first other online downloader, with their stream", async () => {
    const downloaders = [downloader('hosted', 'hosted'), downloader('own-1'), downloader('own-2')]
    const t = fixture({
      downloaders,
      online: ['hosted', 'own-2'],
      downloads: [waiting('d1'), waiting('d2'), waiting('stale', { updatedAt: 'other' })],
    })
    Object.assign(t.deps.downloadsRepo, {
      listAutoRoutedInQueue: async () =>
        [...t.rows.values()].map((row) => (row.id === 'stale' ? { ...row, updatedAt: 't0' } : row)),
    })
    const moved = await rerouteQueuedDownloads(t.deps, env, undefined)
    expect(moved.map((row) => [row.id, row.downloaderId, row.status])).toEqual([
      ['d1', 'own-2', 'submitted'],
      ['d2', 'own-2', 'submitted'],
    ])
    expect(t.assignTask).toHaveBeenCalledWith(
      'own-2',
      expect.objectContaining({ downloadId: 'd1', stream: { fileIdx: 1 } }),
    )
    expect(t.rows.get('stale')).toMatchObject({ downloaderId: 'hosted' })
  })

  it('moves them without their stream once the buffer is gone [spec: downloads/streaming/assignment-without-buffer]', async () => {
    const downloaders = [downloader('hosted', 'hosted'), downloader('own-1')]
    const t = fixture({
      downloaders,
      online: ['own-1'],
      downloads: [waiting('d1')],
    })
    t.deps.streamBuffer = undefined
    const moved = await rerouteQueuedDownloads(t.deps, env, undefined)
    expect(moved.map((row) => [row.id, row.downloaderId, row.status])).toEqual([['d1', 'own-1', 'submitted']])
    expect(t.assignTask).toHaveBeenCalledWith('own-1', expect.objectContaining({ downloadId: 'd1' }))
    expect(t.assignTask.mock.calls[0]?.[1]).not.toHaveProperty('stream')
  })

  it('leaves them waiting while no other downloader is online, and moves only the one asked for', async () => {
    const downloaders = [downloader('hosted', 'hosted'), downloader('own-1')]
    const offline = fixture({ downloaders, online: ['hosted'], downloads: [waiting('d1')] })
    expect(await rerouteQueuedDownloads(offline.deps, env)).toEqual([])
    expect(offline.rows.get('d1')).toMatchObject({ downloaderId: 'hosted', status: 'queued' })

    const one = fixture({ downloaders, online: ['own-1'], downloads: [waiting('d1'), waiting('d2')] })
    expect((await rerouteQueuedDownloads(one.deps, env, 'd2')).map((row) => row.id)).toEqual(['d2'])
    expect(one.rows.get('d1')).toMatchObject({ downloaderId: 'hosted' })
  })

  it('keeps a moved download for the reconciliation when its new downloader does not take it', async () => {
    const downloaders = [downloader('hosted', 'hosted'), downloader('own-1')]
    const t = fixture({
      downloaders,
      online: ['own-1'],
      downloads: [waiting('d1', { spec: { sourceType: 'magnet', uri: 'magnet:?xt=urn:btih:abc' } })],
    })
    t.assignTask.mockRejectedValueOnce(new Error('hub down'))
    const [moved] = await rerouteQueuedDownloads(t.deps, env)
    expect(moved).toMatchObject({ downloaderId: 'own-1', status: 'submissionUnknown', error: 'hub down' })
    expect(t.enqueue).toHaveBeenCalledWith({ userId: 'user-1', downloadId: 'd1' }, 30)

    const thrown = fixture({ downloaders, online: ['own-1'], downloads: [waiting('d1')] })
    thrown.assignTask.mockRejectedValueOnce('no reason')
    Object.assign(thrown.deps.downloadsRepo, {
      update: vi.fn(async (_u: string, _i: string, _a: string, patch: Partial<DownloadRecord>) =>
        patch.status === 'submissionUnknown' ? null : { ...waiting('d1'), ...patch },
      ),
    })
    expect((await rerouteQueuedDownloads(thrown.deps, env))[0]).toMatchObject({ status: 'submitting' })
  })
})
