import type { Env } from '@server/env'
import { DownloadNotTerminalError, ResourceConflictError, ResourceNotFoundError } from '@server/kernel/errors'
import { createMemorySiteSettings } from '@server/modules/platform'
import { encryptConnectorPayload } from '@server/modules/platform/domain/connector-credentials'
import type { DomainEvent } from '@server/modules/platform/ports'
import type { IndexerSearchItem } from '@shared/types/acquisition'
import { describe, expect, it, vi } from 'vitest'
import type { DownloadRecord } from '../domain/download'
import { DownloadSubmissionRejectedError, DownloadSubmissionUnknownError, StorageFullError } from '../ports'
import type { Deps } from './deps'
import { issueTorrentResourceRef } from './download-resource-ref'
import {
  cancelDownload,
  cancelDownloadsOfRequest,
  cancelLongPausedDownloads,
  createDownload,
  deleteDownload,
  downloadOverview,
  forgetMember,
  forgetRequester,
  pausable,
  processDownloadReconciliation,
  recoverDownloadReconciliations,
  resumeDownload,
  retryDownload,
  suspendDownload,
} from './downloads'
import { STORAGE_SPACE_WAIT_MS } from './storage-routing'

describe('unified download management', () => {
  it('reads the caller’s download overview from the repo', async () => {
    const overview = { counts: { running: 2 }, total: 5, downloadBps: 200, storageUploadBps: 90 }
    const deps = {
      downloadsRepo: { overview: vi.fn(async () => overview) },
    } as unknown as Deps
    await expect(downloadOverview(deps, 'user-1')).resolves.toBe(overview)
    expect(deps.downloadsRepo.overview).toHaveBeenCalledWith('user-1')
  })

  it('marks an explicit downstream rejection failed without retrying it as uncertain', async () => {
    const secret = 'download-test-resource-reference-secret'
    const issued = await issueTorrentResourceRef(secret, 'user-1', 'tmdb:movie:550', torrent())
    const f = submissionFixture()
    f.deps.downloaderHub = {
      assignTask: async () => {
        throw new DownloadSubmissionRejectedError('Rejected')
      },
    } as never as Deps['downloaderHub']
    await expect(
      createDownload(f.deps, testEnv(secret), { userId: 'user-1', isAdmin: false }, 'rejected', {
        downloaderId: 'downloader-1',
        resourceRef: issued.resourceRef,
      }),
    ).rejects.toThrow('rejected the download submission')
    expect(await f.deps.downloadsRepo.get('user-1', 'download-1')).toMatchObject({
      status: 'failed',
      completedAt: expect.any(String),
    })
    expect(f.published).toEqual([
      {
        name: 'download.failed',
        payload: { downloadId: expect.any(String), requestId: null, title: 'Fight Club 1999', error: 'Rejected' },
      },
    ])
  })

  it('[spec: indexing/anynab/private-address-refused] refuses a link the addon may not reach as a conflict, and passes other failures on', async () => {
    const secret = 'download-test-resource-reference-secret'
    const issued = await issueTorrentResourceRef(secret, 'user-1', 'tmdb:movie:550', {
      ...torrent(),
      magnetUrl: null,
      downloadUrl: 'https://addon.test/releases/r1',
    })
    const failure = { error: new Error('unused') as Error }
    const f = submissionFixture()
    f.deps.downloaderGateways = {
      agent: { supportedSourceTypes: ['torrent_url'] },
    } as never as Deps['downloaderGateways']
    f.deps.indexersRepo = {
      listEnabled: async () => [{ id: 'indexer-1', kind: 'anynab', config: {} }],
    } as never as Deps['indexersRepo']
    f.deps.indexerGateways = {
      anynab: {
        matchesDownloadUrl: () => true,
        resolveDownloadSource: async () => {
          throw failure.error
        },
      },
    } as never as Deps['indexerGateways']
    const submit = (key: string) =>
      createDownload(f.deps, testEnv(secret), { userId: 'user-1', isAdmin: false }, key, {
        downloaderId: 'downloader-1',
        resourceRef: issued.resourceRef,
      })

    failure.error = new DownloadSubmissionRejectedError('The link points into a private network.')
    const refused = await submit('private').catch((error: unknown) => error)
    expect(refused).toBeInstanceOf(ResourceConflictError)
    expect(refused).toMatchObject({ message: 'The link points into a private network.' })

    failure.error = new Error('addon timed out')
    await expect(submit('timeout')).rejects.toThrow('addon timed out')
    expect(f.creations()).toBe(0)
  })

  it('recovers interrupted submissions by dispatching them to the hub again, one lease at a time', async () => {
    const secret = 'download-test-resource-reference-secret'
    const issued = await issueTorrentResourceRef(secret, 'user-1', 'tmdb:movie:550', torrent())
    const f = submissionFixture()
    const env = testEnv(secret)
    const first = await createDownload(f.deps, env, { userId: 'user-1', isAdmin: false }, 'recover', {
      downloaderId: 'downloader-1',
      resourceRef: issued.resourceRef,
    })
    expect(first.status).toBe('submissionUnknown')
    f.deps.leases.acquire = async () => false
    const message = { type: 'download_reconciliation' as const, userId: 'user-1', downloadId: first.id }
    expect(await processDownloadReconciliation(f.deps, env, message)).toBeNull()
    expect(f.dispatched).toHaveLength(1)
    f.deps.leases.acquire = async () => true
    expect(await processDownloadReconciliation(f.deps, env, message)).toBeNull()
    expect(await f.deps.downloadsRepo.get('user-1', first.id)).toMatchObject({ status: 'submissionUnknown' })
    f.hub.outcome = 'delivered'
    expect(await processDownloadReconciliation(f.deps, env, message)).toBeNull()
    expect(await f.deps.downloadsRepo.get('user-1', first.id)).toMatchObject({
      status: 'submitted',
      stage: 'downloading',
      error: null,
    })
    expect(f.dispatched).toEqual([first.id, first.id, first.id])
    expect(f.dispatched.length).toBe(3)
  })

  it('fails a recovered submission the hub rejects', async () => {
    const secret = 'download-test-resource-reference-secret'
    const issued = await issueTorrentResourceRef(secret, 'user-1', 'tmdb:movie:550', torrent())
    const f = submissionFixture()
    const env = testEnv(secret)
    const first = await createDownload(f.deps, env, { userId: 'user-1', isAdmin: false }, 'recover', {
      downloaderId: 'downloader-1',
      resourceRef: issued.resourceRef,
    })
    f.hub.outcome = 'rejected'
    const message = { type: 'download_reconciliation' as const, userId: 'user-1', downloadId: first.id }
    expect(await processDownloadReconciliation(f.deps, env, message)).toBeNull()
    expect(await f.deps.downloadsRepo.get('user-1', first.id)).toMatchObject({ status: 'failed' })
  })

  it('queues persisted recovery candidates and deletes a terminal download record', async () => {
    const current = { ...download(), status: 'completed' as const }
    const removeRecord = vi.fn(async () => true)
    const enqueue = vi.fn(async () => undefined)
    const deps = managedDeps(current)
    deps.downloadsRepo.delete = removeRecord
    deps.downloadsRepo.listReconciliationCandidates = async () => [current]
    deps.downloadReconciliationQueue = { enqueue }
    await recoverDownloadReconciliations(deps)
    expect(enqueue).toHaveBeenCalledWith({ userId: current.userId, downloadId: current.id })
    await deleteDownload(deps, current.userId, current.id)
    expect(removeRecord).toHaveBeenCalledWith(current.userId, current.id, current.updatedAt)
  })

  it('recovers an uncertain submission on a retried request by delivering the same task to the hub', async () => {
    const secret = 'download-recovery-test-secret'
    const issued = await issueTorrentResourceRef(secret, 'user-1', 'tmdb:movie:550', torrent())
    const f = submissionFixture()
    const input = { downloaderId: 'downloader-1', resourceRef: issued.resourceRef }
    const actor = { userId: 'user-1', isAdmin: false }
    const first = await createDownload(f.deps, testEnv(secret), actor, 'same-request', input)
    expect(first.status).toBe('submissionUnknown')
    f.hub.outcome = 'delivered'
    const recovered = await createDownload(f.deps, testEnv(secret), actor, 'same-request', input)
    expect(recovered).toMatchObject({ id: first.id, status: 'submitted', error: null })
    expect(f.dispatched).toEqual([first.id, first.id])
    expect(f.creations()).toBe(1)
  })

  it('records a canonical release with only external ID tags', async () => {
    const secret = 'download-test-resource-reference-secret'
    const issued = await issueTorrentResourceRef(secret, 'user-1', 'tmdb:movie:550', torrent())
    let stored: DownloadRecord | null = null
    const deps = {
      ...agentDeps(),
      downloadsRepo: {
        findByIdempotency: async () => null,
        create: async (record: DownloadRecord) => {
          stored = record
          return true
        },
        update: async (_userId: string, _id: string, _revision: string, patch: Partial<DownloadRecord>) => {
          stored = { ...(stored as DownloadRecord), ...patch }
          return stored
        },
      },
    } as never as Deps

    const created = await createDownload(deps, testEnv(secret), { userId: 'user-1', isAdmin: false }, 'request-1', {
      downloaderId: 'downloader-1',
      resourceRef: issued.resourceRef,
    })

    expect(created.spec.tags).toEqual(['tmdbId=550', 'imdbId=137523'])
  })

  it('links a download to the request and the member the requests passed, keeping them out of its idempotency', async () => {
    const secret = 'download-test-resource-reference-secret'
    const issued = await issueTorrentResourceRef(secret, 'admin-1', 'tmdb:movie:550', torrent())
    const created: DownloadRecord[] = []
    const deps = {
      ...agentDeps(),
      downloadsRepo: {
        findByIdempotency: async () => null,
        create: async (record: DownloadRecord) => {
          created.push(record)
          return true
        },
        update: async (_userId: string, _id: string, _revision: string, patch: Partial<DownloadRecord>) =>
          ({ ...patch }) as DownloadRecord,
      },
    } as never as Deps
    const actor = { userId: 'admin-1', isAdmin: true }
    const input = { downloaderId: 'downloader-1', resourceRef: issued.resourceRef }
    await createDownload(deps, testEnv(secret), actor, 'a', { ...input, requestId: 'request-1', forUserId: 'mum' })
    await createDownload(deps, testEnv(secret), actor, 'b', { ...input, requestId: 'request-1' })
    await createDownload(deps, testEnv(secret), actor, 'c', { ...input, forUserId: 'mum' })
    expect(created.map(({ requestId, forUserId }) => ({ requestId, forUserId }))).toEqual([
      { requestId: 'request-1', forUserId: 'mum' },
      { requestId: 'request-1', forUserId: null },
      { requestId: null, forUserId: null },
    ])
    expect(created[0]?.requestHash).toBe(created[1]?.requestHash)
  })

  it('refuses to download a connector song directly, as a song is got by request [spec: music/get/songs/song-requested]', async () => {
    const create = vi.fn(async () => true)
    const deps = {
      ...agentDeps(),
      downloadsRepo: { findByIdempotency: async () => null, create },
    } as never as Deps

    await expect(
      createDownload(deps, testEnv('song-secret'), { userId: 'user-1', isAdmin: false }, 'song', {
        downloaderId: 'downloader-1',
        resourceRef: 'music-track:netease:track:1',
      }),
    ).rejects.toThrow('resourceRef type is unsupported')
    expect(create).not.toHaveBeenCalled()
  })

  it('retries a failed download as a new download that takes over its request [spec: downloads/tasks/retry/retry-takes-over]', async () => {
    const failed: DownloadRecord = {
      ...download(),
      storageId: 'storage-1',
      status: 'failed',
      stage: 'uploading',
      error: 'upload: storage returned HTTP 503 for part 3',
      completedAt: '2026-08-05T00:10:00.000Z',
      requestId: 'request-1',
    }
    const records = new Map([[failed.id, failed]])
    const dispatched: string[] = []
    const deps = {
      ...agentDeps(),
      downloadsRepo: {
        get: async (_userId: string, id: string) => records.get(id) ?? null,
        create: async (record: DownloadRecord) => {
          records.set(record.id, record)
          return true
        },
        update: async (_userId: string, id: string, _revision: string, patch: Partial<DownloadRecord>) => {
          const next = { ...(records.get(id) as DownloadRecord), ...patch }
          records.set(id, next)
          return next
        },
        delete: async (_userId: string, id: string) => records.delete(id),
      },
      siteSettings: createMemorySiteSettings(),
      downloaderHub: {
        assignTask: async (_downloaderId: string, task: { downloadId: string }) => {
          dispatched.push(task.downloadId)
          return { delivered: true, queued: false }
        },
      },
    } as never as Deps
    const env = testEnv('download-retry-test-secret')

    const retried = await retryDownload(deps, env, failed.userId, failed.id)

    expect(retried.id).not.toBe(failed.id)
    expect(retried).toMatchObject({
      status: 'submitted',
      stage: 'downloading',
      error: null,
      completedAt: null,
      downloadedBytes: 0,
      spec: failed.spec,
      storageId: 'storage-1',
    })
    expect(records.has(failed.id)).toBe(false)
    expect(records.get(retried.id)?.requestId).toBe('request-1')
    expect(dispatched).toEqual([retried.id])

    await expect(retryDownload(deps, env, failed.userId, retried.id)).rejects.toThrow('Only a failed or canceled')

    records.set(retried.id, { ...(records.get(retried.id) as DownloadRecord), status: 'failed' })
    const accepted = await retryDownload(deps, env, failed.userId, retried.id, { acceptsShortFilm: true })
    expect(accepted.spec).toEqual({ ...failed.spec, acceptsShortFilm: true })
  })

  it('retries only a release download whose downloader and storage are still enabled [spec: downloads/tasks/retry/retry-takes-over]', async () => {
    const failed: DownloadRecord = { ...download(), storageId: 'storage-1', status: 'failed' }
    const env = testEnv('download-retry-test-secret')
    const depsWith = (overrides: object) =>
      ({ ...agentDeps(), downloadsRepo: { get: async () => failed }, ...overrides }) as never as Deps

    await expect(
      retryDownload(depsWith({ downloadersRepo: { getEnabled: async () => null } }), env, failed.userId, failed.id),
    ).rejects.toThrow('no longer available')
    await expect(
      retryDownload(depsWith({ storagesRepo: { getEnabled: async () => null } }), env, failed.userId, failed.id),
    ).rejects.toThrow('An enabled storage is required')
  })

  it('rejects deletion until the download is terminal', async () => {
    const current = download()
    await expect(deleteDownload(managedDeps(current), current.userId, current.id)).rejects.toBeInstanceOf(
      DownloadNotTerminalError,
    )
  })

  it('pauses a download its node runs, and resumes a paused one with a fresh assignment', async () => {
    const t = pauseFixture(download())
    const paused = await suspendDownload(t.deps, 'user-1', 'download-1')
    expect(paused).toMatchObject({ status: 'pausing', downloadBps: 0, suspensionCreatedAt: expect.any(String) })
    expect(t.pauseTask).toHaveBeenCalledWith('downloader-1', 'download-1')
    expect(await suspendDownload(t.deps, 'user-1', 'download-1')).toBe(t.current())
    await expect(resumeDownload(t.deps, testEnv(SECRET), 'user-1', 'download-1')).rejects.toThrow('still pausing')

    t.set({ status: 'paused' })
    const resumed = await resumeDownload(t.deps, testEnv(SECRET), 'user-1', 'download-1')
    expect(resumed).toMatchObject({ status: 'resuming', suspensionCreatedAt: null })
    expect(t.assignTask).toHaveBeenCalledWith(
      'downloader-1',
      expect.objectContaining({ type: 'task.assign', downloadId: 'download-1' }),
    )
    await expect(resumeDownload(t.deps, testEnv(SECRET), 'user-1', 'download-1')).rejects.toBeInstanceOf(
      ResourceNotFoundError,
    )
  })

  it('refuses to pause a download that is not running on a node', async () => {
    for (const record of [
      { ...download(), status: 'completed' as const },
      { ...download(), status: 'queued' as const },
    ]) {
      await expect(suspendDownload(pauseFixture(record).deps, 'user-1', 'download-1')).rejects.toBeInstanceOf(
        ResourceConflictError,
      )
    }
    const hosted = pauseFixture({ ...download(), status: 'submitted' }, 'hosted')
    await expect(suspendDownload(hosted.deps, 'user-1', 'download-1')).rejects.toBeInstanceOf(ResourceConflictError)
    expect(pausable({ ...download(), downloaderNodeId: 'node-a' }, 'hosted')).toBe(true)
    const gone = pauseFixture({ ...download(), status: 'paused', suspensionCreatedAt: '2026-08-05T00:00:00.000Z' })
    gone.deps.downloadersRepo.getEnabled = async () => null
    await expect(resumeDownload(gone.deps, testEnv(SECRET), 'user-1', 'download-1')).rejects.toThrow(
      'no longer available',
    )
  })

  it('pauses a hosted download still waiting in the cloud queue, and withdraws its queued task', async () => {
    const t = pauseFixture({ ...download(), status: 'queued', queueReason: 'account-limit' }, 'hosted')
    const withdrawTask = vi.fn(async () => undefined)
    const hosted = {
      id: 'downloader-1',
      kind: 'hosted' as const,
      nodes: [],
      attachment: { attachmentId: 'att_1', status: 'joined' },
    }
    Object.assign(t.deps as unknown as Record<string, unknown>, {
      downloadersRepo: { get: async () => hosted, getEnabled: async () => hosted },
      siteSettings: {
        getMany: async () => ({
          cloud_registration: {
            services: [
              {
                key: 'hosted_download',
                endpoint: 'https://cloud.test/v1/hosted-download',
                limits: {},
              },
            ],
          },
          cloud_registration_key: {
            privateJwk: { kty: 'OKP', crv: 'Ed25519', x: 'x', d: 'd' },
            thumbprint: 'instance-key',
          },
        }),
      },
      licensing: { cloud: { withdrawTask } },
    })
    const paused = await suspendDownload(t.deps, 'user-1', 'download-1')
    expect(paused).toMatchObject({
      status: 'paused',
      queueReason: null,
      suspensionCreatedAt: expect.any(String),
      downloadBps: 0,
      storageUploadBps: 0,
    })
    expect(withdrawTask).toHaveBeenCalledExactlyOnceWith(
      { privateJwk: { kty: 'OKP', crv: 'Ed25519', x: 'x', d: 'd' }, thumbprint: 'instance-key' },
      expect.objectContaining({
        serviceEndpoint: 'https://cloud.test/v1/hosted-download',
        attachmentId: 'att_1',
        downloadId: 'download-1',
      }),
    )
    expect(t.pauseTask).not.toHaveBeenCalled()
    expect(pausable({ ...download(), status: 'queued' }, 'hosted')).toBe(true)
    expect(pausable({ ...download(), status: 'queued', downloaderNodeId: 'node-a' }, 'hosted')).toBe(false)
    expect(pausable({ ...download(), status: 'queued' }, 'agent')).toBe(false)
    expect(
      pausable({ ...download(), status: 'running', suspensionCreatedAt: '2026-12-01T00:00:00.000Z' }, 'agent'),
    ).toBe(false)
  })

  it('settles a pause locally when the node cannot receive it', async () => {
    const t = pauseFixture(download())
    t.pauseTask.mockResolvedValue({ delivered: false })
    const paused = await suspendDownload(t.deps, 'user-1', 'download-1')
    expect(paused).toBe(t.current())
    expect(paused).toMatchObject({ status: 'paused', downloadBps: 0, storageUploadBps: 0 })
  })

  it('keeps a cancellation that wins the race with an offline pause', async () => {
    const t = pauseFixture(download())
    t.pauseTask.mockImplementation(async () => {
      t.set({ status: 'canceled' })
      t.deps.downloadsRepo.update = async () => null
      return { delivered: false }
    })
    expect(await suspendDownload(t.deps, 'user-1', 'download-1')).toMatchObject({ status: 'canceled' })
  })

  it('cancels the downloads paused longer than the pause limit [spec: downloads/tasks/pause/pause-limit]', async () => {
    const t = pauseFixture({ ...download(), status: 'paused', suspensionCreatedAt: '2026-08-05T00:00:00.000Z' })
    const listPausedBefore = vi.fn(async (before: string) =>
      (t.current().suspensionCreatedAt ?? '') < before ? [t.current()] : [],
    )
    Object.assign(t.deps.downloadsRepo, { listPausedBefore })
    const env = { ...testEnv(SECRET), settings: { pauseLimitMinutes: 30 } } as Env
    const pausedAt = Date.parse('2026-08-05T00:00:00.000Z')
    expect(await cancelLongPausedDownloads(t.deps, env, pausedAt + 29 * 60_000)).toBe(0)
    expect(await cancelLongPausedDownloads(t.deps, env, pausedAt + 31 * 60_000)).toBe(1)
    expect(listPausedBefore).toHaveBeenLastCalledWith('2026-08-05T00:01:00.000Z', 100)
    expect(t.current()).toMatchObject({ status: 'canceled', error: 'Paused longer than the pause limit.' })
    expect(t.cancelTask).toHaveBeenCalledWith('downloader-1', 'download-1', 'Paused longer than the pause limit.')

    const stale = pauseFixture({ ...download(), status: 'paused', suspensionCreatedAt: '2026-08-05T00:00:00.000Z' })
    Object.assign(stale.deps.downloadsRepo, {
      listPausedBefore: async () => [stale.current()],
      update: async () => null,
    })
    expect(await cancelLongPausedDownloads(stale.deps, env, pausedAt + 31 * 60_000)).toBe(0)
  })
})

const SECRET = '0123456789abcdef0123456789abcdef'

function pauseFixture(initial: DownloadRecord, kind: 'agent' | 'hosted' = 'agent') {
  let row: DownloadRecord = { ...initial, storageId: 'storage-1' }
  const downloader = { id: 'downloader-1', kind, nodes: [] }
  const pauseTask = vi.fn(async () => ({ delivered: true }))
  const assignTask = vi.fn(async () => ({ delivered: true, queued: false }))
  const cancelTask = vi.fn(async () => ({ delivered: true }))
  const deps = {
    downloadsRepo: {
      get: async () => row,
      update: async (_userId: string, _id: string, _at: string, patch: Partial<DownloadRecord>) => {
        row = { ...row, ...patch, updatedAt: new Date().toISOString() }
        return row
      },
    },
    downloadersRepo: { get: async () => downloader, getEnabled: async () => downloader as unknown },
    siteSettings: createMemorySiteSettings(),
    downloaderHub: { pauseTask, assignTask, cancelTask, releaseStream: async () => undefined },
    streamBuffer: { deleteDownload: async () => undefined },
    licensing: {},
  } as never as Deps & { downloadersRepo: { getEnabled: () => Promise<unknown> } }
  return {
    deps,
    pauseTask,
    assignTask,
    cancelTask,
    current: () => row,
    set: (patch: Partial<DownloadRecord>) => {
      row = { ...row, ...patch }
    },
  }
}

function agentDeps() {
  const downloader = {
    id: 'downloader-1',
    description: 'Agent',
    kind: 'agent' as const,
    config: { endpoint: '', credentials: {}, options: {} },
  }
  return {
    downloadersRepo: { get: async () => downloader, getEnabled: async () => downloader },
    storagesRepo: { getEnabled: async () => ({ id: 'storage-1' }), getDefault: async () => ({ id: 'storage-1' }) },
    indexersRepo: { listEnabled: async () => [] },
    downloaderGateways: { agent: { supportedSourceTypes: ['magnet', 'torrent_url', 'http'] } },
    siteSettings: createMemorySiteSettings(),
    downloaderHub: { assignTask: async () => ({ delivered: true, queued: false }) },
  }
}

function submissionFixture() {
  const published: DomainEvent[] = []
  let record: DownloadRecord | null = null
  let created = 0
  const dispatched: string[] = []
  const hub = { outcome: 'unknown' as 'unknown' | 'rejected' | 'delivered' }
  const deps = {
    ...agentDeps(),
    downloadsRepo: {
      findByIdempotency: async () => record,
      get: async () => record,
      create: async (value: DownloadRecord) => {
        record = value
        created += 1
        return true
      },
      update: async (_user: string, _id: string, _revision: string, patch: Partial<DownloadRecord>) => {
        record = { ...(record as DownloadRecord), ...patch }
        return record
      },
    },
    downloaderGateways: { agent: { supportedSourceTypes: ['magnet'] } },
    siteSettings: createMemorySiteSettings(),
    downloaderHub: {
      assignTask: async (_downloaderId: string, task: { downloadId: string }) => {
        dispatched.push(task.downloadId)
        if (hub.outcome === 'rejected') throw new DownloadSubmissionRejectedError('Rejected by the hub')
        if (hub.outcome === 'unknown') throw new DownloadSubmissionUnknownError('Uncertain upstream transport')
        return { delivered: true, queued: false }
      },
    },
    leases: { acquire: async () => true, release: async () => undefined },
    downloadReconciliationQueue: { enqueue: async () => undefined },
    events: { publish: async (event: DomainEvent) => void published.push(event) },
  } as unknown as Deps
  return { deps, dispatched, hub, creations: () => created, published }
}

function managedDeps(current: DownloadRecord): Deps {
  return {
    downloadsRepo: { get: async () => current },
  } as never as Deps
}

function download(): DownloadRecord {
  return {
    id: 'download-1',
    userId: 'user-1',
    idempotencyKey: 'request-1',
    requestHash: 'hash-1',
    resourceRef: 'torrent-ref:v1:opaque',
    resourceKey: 'tmdb:movie:550',
    downloaderId: 'downloader-1',
    storageId: null,
    infoHash: null,
    spec: { sourceType: 'magnet', uri: 'magnet:?xt=urn:btih:test' },
    status: 'running',
    stage: 'downloading',
    downloadedBytes: 10,
    storageUploadedBytes: 0,
    checkedBytes: null,
    totalBytes: 100,
    downloadBps: 1,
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
    createdAt: '2026-08-05T00:00:00.000Z',
    updatedAt: '2026-08-05T00:00:00.000Z',
    completedAt: null,
    requestId: null,
    forUserId: null,
    indexerId: null,
  }
}

function torrent(): IndexerSearchItem {
  return {
    id: 'candidate-1',
    downloadTarget: null,
    title: 'Fight Club 1999',
    fileName: null,
    indexer: 'test',
    size: 1,
    seeders: 1,
    leechers: 0,
    files: 1,
    protocol: 'torrent',
    publishDate: null,
    downloadUrl: null,
    magnetUrl: 'magnet:?xt=urn:btih:abc',
    infoUrl: null,
    infoHash: 'abc',
    categories: [],
    categoryIds: [],
    indexerFlags: [],
    imdbId: 137523,
    tmdbId: 550,
    tvdbId: null,
  }
}

function testEnv(secret: string): Env {
  return {
    PUBLIC_APP_ORIGIN: 'https://app.test',
    authSecret: 'unit-test-better-auth-secret-0123456789abcdef',
    downloadResourceRefSecret: secret,
  } as Env
}

describe('agent download dispatch and cancellation', () => {
  it('resolves target storage, dispatches task.assign over DownloaderHub, and cancels via hub', async () => {
    const secret = '0123456789abcdef0123456789abcdef'
    const { resourceRef } = await issueTorrentResourceRef(secret, 'user-1', 'tmdb:movie:550', torrent())
    let stored: DownloadRecord | null = null
    const assignTask = vi.fn(async () => ({ delivered: true, queued: false }))
    const cancelTask = vi.fn(async () => ({ delivered: true }))
    const releaseStream = vi.fn(async () => undefined)
    const deleteDownload = vi.fn(async () => undefined)

    const agentDownloader = {
      id: 'downloader-agent',
      description: 'Agent',
      kind: 'agent' as const,
      config: { endpoint: '', credentials: {}, options: {} },
      enabled: true,
      healthStatus: 'online' as const,
      healthMessage: null,
      healthCheckedAt: null,
      createdAt: '2026-11-30T00:00:00.000Z',
      updatedAt: '2026-11-30T00:00:00.000Z',
    }

    const deps = {
      downloadsRepo: {
        findByIdempotency: async () => null,
        create: async (record: DownloadRecord) => {
          stored = record
          return true
        },
        get: async (_userId: string, id: string) => (stored?.id === id ? stored : null),
        update: async (_userId: string, id: string, expectedUpdatedAt: string, patch: Partial<DownloadRecord>) => {
          if (!stored || stored.id !== id || stored.updatedAt !== expectedUpdatedAt) return null
          stored = { ...stored, ...patch, updatedAt: new Date(Date.parse(expectedUpdatedAt) + 1).toISOString() }
          return stored
        },
      },
      downloadersRepo: {
        get: async () => agentDownloader,
        getEnabled: async () => agentDownloader,
      },
      storagesRepo: {
        getEnabled: async (id: string) => (id === 'storage-1' ? { id: 'storage-1' } : null),
        getDefault: async () => ({ id: 'storage-default' }),
      },
      indexersRepo: { listEnabled: async () => [] },
      downloaderGateways: {
        agent: { supportedSourceTypes: ['magnet', 'torrent_url', 'http'], supportsIdempotentSubmission: true },
      },
      siteSettings: createMemorySiteSettings(),
      downloaderHub: { assignTask, cancelTask, releaseStream },
      streamBuffer: { deleteDownload },
    } as never as Deps

    const created = await createDownload(deps, testEnv(secret), { userId: 'user-1', isAdmin: false }, 'idem-agent-1', {
      resourceRef,
      downloaderId: agentDownloader.id,
      storageId: 'storage-1',
    })
    expect(created.status).toBe('submitted')
    expect(created.storageId).toBe('storage-1')
    expect(assignTask).toHaveBeenCalledOnce()

    const canceled = await cancelDownload(deps, 'user-1', created.id)
    expect(canceled.status).toBe('canceled')
    expect(cancelTask).toHaveBeenCalledWith(agentDownloader.id, created.id, 'Canceled by user.')
    // [spec: downloads/streaming/buffer-cleanup]
    expect(deleteDownload).toHaveBeenCalledWith(created.id)
    expect(releaseStream).toHaveBeenCalledWith(agentDownloader.id, created.id)

    const noStorageDeps = {
      ...deps,
      storagesRepo: { getEnabled: async () => null, getDefault: async () => null },
    } as never as Deps
    await expect(
      createDownload(noStorageDeps, testEnv(secret), { userId: 'user-1', isAdmin: false }, 'idem-agent-2', {
        resourceRef,
        downloaderId: agentDownloader.id,
      }),
    ).rejects.toThrow('An enabled storage is required')

    const noHubDeps = { ...deps, downloaderHub: undefined } as never as Deps
    stored = null
    const unknownHub = await createDownload(
      noHubDeps,
      testEnv(secret),
      { userId: 'user-1', isAdmin: false },
      'idem-agent-3',
      {
        resourceRef,
        downloaderId: agentDownloader.id,
      },
    )
    expect(unknownHub.status).toBe('submissionUnknown')
  })
})

describe('cancelDownloadsOfRequest', () => {
  it('cancels every unfinished download of the request under its own owner and leaves finished ones', async () => {
    const rows = new Map<string, DownloadRecord>(
      [
        { ...download(), id: 'pack', userId: 'admin', status: 'running' as const },
        { ...download(), id: 'episode', userId: 'other-admin', status: 'queued' as const },
        { ...download(), id: 'done', userId: 'admin', status: 'completed' as const },
      ].map((row) => [row.id, row]),
    )
    const cancelTask = vi.fn(async () => ({ delivered: true }))
    const deps = {
      downloadsRepo: {
        listForRequest: async (requestId: string) => (requestId === 'request-1' ? [...rows.values()] : []),
        get: async (userId: string, id: string) => (rows.get(id)?.userId === userId ? rows.get(id) : null),
        update: async (_userId: string, id: string, _at: string, patch: Partial<DownloadRecord>) => {
          const updated = { ...(rows.get(id) as DownloadRecord), ...patch }
          rows.set(id, updated)
          return updated
        },
      },
      downloadersRepo: { get: async () => ({ id: 'downloader-1', kind: 'agent' }) },
      downloaderHub: { cancelTask, releaseStream: async () => undefined },
      streamBuffer: { deleteDownload: async () => undefined },
    } as never as Deps

    await cancelDownloadsOfRequest(deps, 'request-1')

    expect([...rows.values()].map((row) => [row.id, row.status])).toEqual([
      ['pack', 'canceled'],
      ['episode', 'canceled'],
      ['done', 'completed'],
    ])
    expect(cancelTask.mock.calls.map((call) => (call as unknown[])[1])).toEqual(['pack', 'episode'])
  })
})

describe('forgetRequester', () => {
  it('stops a withdrawn request’s downloads fetching for its requester, safely twice', async () => {
    const forget = vi.fn(async () => undefined)
    const deps = { downloadsRepo: { forgetRequester: forget } } as unknown as Deps
    await forgetRequester(deps, { requestId: 'request-1' })
    await forgetRequester(deps, { requestId: 'request-1' })
    expect(forget.mock.calls).toEqual([['request-1'], ['request-1']])
  })
})

describe('forgetMember', () => {
  it('keeps no id of a removed member on the downloads fetched for them, safely twice', async () => {
    const forget = vi.fn(async () => undefined)
    const deps = { downloadsRepo: { forgetMember: forget } } as unknown as Deps
    await forgetMember(deps, { userId: 'member-1' })
    await forgetMember(deps, { userId: 'member-1' })
    expect(forget.mock.calls).toEqual([['member-1'], ['member-1']])
  })
})

describe('storage capacity on downloads', () => {
  const SECRET = '0123456789abcdef0123456789abcdef'
  const GB = 1024 ** 3
  const RELEASE_SIZE = 3_573_558_811

  async function storageRecord(patch: Record<string, unknown> = {}) {
    return {
      id: 'storage-1',
      name: 'Quark',
      kind: 's3',
      endpoint: 'https://example.test',
      bucket: 'media',
      region: 'auto',
      prefix: null,
      capacityBytes: 10 * GB,
      credentialsEncrypted: await encryptConnectorPayload(SECRET, {
        clientId: 'id',
        clientSecret: 'secret',
        refreshToken: 'refresh',
      }),
      options: {},
      isDefault: true,
      isEnabled: true,
      healthStatus: 'online',
      healthMessage: null,
      healthCheckedAt: null,
      createdAt: 0,
      updatedAt: 0,
      deletedAt: null,
      ...patch,
    }
  }

  async function capacityDeps(options: {
    storage?: Record<string, unknown>
    usedBytes?: number
    quota?: { totalBytes: number; usedBytes: number } | null | 'throw'
    usageThrows?: boolean
    omitLibraryUsage?: boolean
    secret?: string
  }) {
    const f = submissionFixture()
    const storage = await storageRecord(options.storage)
    f.hub.outcome = 'delivered'
    Object.assign(f.deps, {
      storagesRepo: { getEnabled: async () => storage, getDefault: async () => storage },
      storageGateways: {
        google_drive: {
          readQuota: vi.fn(async () => {
            if (options.quota === 'throw') throw new Error('quota unavailable')
            return options.quota ?? null
          }),
        },
      },
    })
    if (!options.omitLibraryUsage) {
      Object.assign(f.deps, {
        libraryVideoItems: {
          usage: async () => {
            if (options.usageThrows) throw new Error('usage unavailable')
            return {
              storages: [
                {
                  storageId: storage.id,
                  movie: options.usedBytes ?? 0,
                  series: 0,
                  music: 0,
                  book: 0,
                  unidentified: 0,
                },
              ],
              library: { movies: 0, series: 0, episodes: 0 },
            }
          },
        },
      })
    }
    const env = { ...testEnv(SECRET), connectorCredentialsSecret: options.secret ?? SECRET } as Env
    return { ...f, env, storage }
  }

  async function ref(size: number | null): Promise<string> {
    return (await issueTorrentResourceRef(SECRET, 'user-1', 'tmdb:movie:550', { ...torrent(), size })).resourceRef
  }

  const actor = { userId: 'user-1', isAdmin: false }
  const input = (resourceRef: string) => ({ downloaderId: 'downloader-1', resourceRef })

  it('[spec: downloads/tasks/routing/refused-when-storage-full] refuses to start a download on a drive already over capacity', async () => {
    const f = await capacityDeps({
      storage: { kind: 'google_drive', capacityBytes: null },
      quota: { totalBytes: 10_737_418_240, usedBytes: 21_120_799_807 },
    })
    const error = await createDownload(f.deps, f.env, actor, 'full-drive', input(await ref(RELEASE_SIZE))).catch(
      (caught) => caught,
    )
    expect(error).toBeInstanceOf(StorageFullError)
    expect(error).toMatchObject({
      message: 'Storage "Quark" is full.',
      storageName: 'Quark',
      usedBytes: 21_120_799_807,
      totalBytes: 10_737_418_240,
      releaseBytes: RELEASE_SIZE,
    })
    expect(f.creations()).toBe(0)
    expect(f.dispatched).toEqual([])
  })

  it('[spec: downloads/tasks/routing/refused-when-storage-full] refuses to start a download that does not fit the remaining room', async () => {
    const f = await capacityDeps({ usedBytes: 8 * GB })
    const error = await createDownload(f.deps, f.env, actor, 'no-room', input(await ref(RELEASE_SIZE))).catch(
      (caught) => caught,
    )
    expect(error).toBeInstanceOf(StorageFullError)
    expect(error).toMatchObject({
      message: 'Storage "Quark" does not have enough free space for this download.',
      usedBytes: 8 * GB,
      totalBytes: 10 * GB,
      releaseBytes: RELEASE_SIZE,
    })
    expect(f.creations()).toBe(0)
    expect(f.dispatched).toEqual([])
  })

  it('[spec: downloads/tasks/routing/refused-when-storage-full] starts a download with room and remembers its release size', async () => {
    const f = await capacityDeps({ usedBytes: 2 * GB })
    const created = await createDownload(f.deps, f.env, actor, 'room', input(await ref(RELEASE_SIZE)))
    expect(created.spec.sizeBytes).toBe(RELEASE_SIZE)
    expect(f.creations()).toBe(1)
    expect(f.dispatched).toEqual([created.id])
  })

  it('[spec: downloads/tasks/routing/refused-when-storage-full] starts a download when the target capacity is unknown or unreadable', async () => {
    for (const options of [
      { storage: { capacityBytes: null }, usedBytes: 0 },
      { storage: { kind: 'google_drive', capacityBytes: null }, quota: null },
      { storage: { kind: 'google_drive', capacityBytes: null }, quota: 'throw' as const },
      {
        storage: { kind: 'google_drive', capacityBytes: null },
        quota: { totalBytes: 10 * GB, usedBytes: 20 * GB },
        secret: '',
      },
      { usedBytes: 20 * GB, usageThrows: true },
      { usedBytes: 20 * GB, omitLibraryUsage: true },
    ]) {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      const f = await capacityDeps(options)
      const created = await createDownload(f.deps, f.env, actor, 'unknown', input(await ref(RELEASE_SIZE)))
      expect(created.status).toBe('submitted')
      expect(f.creations()).toBe(1)
      expect(f.dispatched).toEqual([created.id])
      warn.mockRestore()
    }
  })

  it('[spec: downloads/tasks/routing/refused-when-storage-full] refuses an unknown-size release only while the storage is already full', async () => {
    for (const usedBytes of [10 * GB, 21 * GB]) {
      const f = await capacityDeps({ usedBytes })
      await expect(createDownload(f.deps, f.env, actor, 'unknown-full', input(await ref(null)))).rejects.toMatchObject({
        name: 'StorageFullError',
        releaseBytes: null,
      })
      expect(f.creations()).toBe(0)
      expect(f.dispatched).toEqual([])
    }
    const roomy = await capacityDeps({ usedBytes: 9 * GB })
    const created = await createDownload(roomy.deps, roomy.env, actor, 'unknown-room', input(await ref(null)))
    expect(created.spec).not.toHaveProperty('sizeBytes')
    expect(roomy.creations()).toBe(1)
    expect(roomy.dispatched).toEqual([created.id])
  })

  async function retryDeps(current: DownloadRecord, options: { usedBytes: number }) {
    const storage = await storageRecord()
    const records = new Map([[current.id, current]])
    const created: DownloadRecord[] = []
    const dispatched: string[] = []
    const deps = {
      ...agentDeps(),
      storagesRepo: { getEnabled: async () => storage, getDefault: async () => storage },
      libraryVideoItems: {
        usage: async () => ({
          storages: [
            {
              storageId: storage.id,
              movie: options.usedBytes,
              series: 0,
              music: 0,
              book: 0,
              unidentified: 0,
            },
          ],
          library: { movies: 0, series: 0, episodes: 0 },
        }),
      },
      downloadsRepo: {
        get: async (_userId: string, id: string) => records.get(id) ?? null,
        create: async (record: DownloadRecord) => {
          created.push(record)
          records.set(record.id, record)
          return true
        },
        update: async (_userId: string, id: string, _revision: string, patch: Partial<DownloadRecord>) => {
          const next = { ...(records.get(id) as DownloadRecord), ...patch }
          records.set(id, next)
          return next
        },
        delete: async (_userId: string, id: string) => records.delete(id),
      },
      siteSettings: createMemorySiteSettings(),
      downloaderHub: {
        assignTask: async (_downloaderId: string, task: { downloadId: string }) => {
          dispatched.push(task.downloadId)
          return { delivered: true, queued: false }
        },
      },
    } as never as Deps
    return { deps, records, created, dispatched }
  }

  it('[spec: downloads/tasks/retry/refused-when-storage-full] refuses to retry a failed download whose storage is full', async () => {
    const failed: DownloadRecord = {
      ...download(),
      storageId: 'storage-1',
      status: 'failed',
      totalBytes: RELEASE_SIZE,
    }
    const t = await retryDeps(failed, { usedBytes: 8 * GB })
    const error = await retryDownload(t.deps, testEnv(SECRET), failed.userId, failed.id).catch((caught) => caught)
    expect(error).toBeInstanceOf(StorageFullError)
    expect(error).toMatchObject({
      storageName: 'Quark',
      usedBytes: 8 * GB,
      totalBytes: 10 * GB,
      releaseBytes: RELEASE_SIZE,
    })
    expect(t.records.get(failed.id)).toBe(failed)
    expect(t.created).toEqual([])
    expect(t.dispatched).toEqual([])
  })

  it('[spec: downloads/tasks/retry/refused-when-storage-full] uses the release size kept in the spec when totalBytes is unknown', async () => {
    const failed: DownloadRecord = {
      ...download(),
      storageId: 'storage-1',
      status: 'failed',
      totalBytes: null,
      spec: { sourceType: 'magnet', uri: 'magnet:?xt=urn:btih:test', sizeBytes: RELEASE_SIZE },
    }
    const t = await retryDeps(failed, { usedBytes: 8 * GB })
    const error = await retryDownload(t.deps, testEnv(SECRET), failed.userId, failed.id).catch((caught) => caught)
    expect(error).toBeInstanceOf(StorageFullError)
    expect(error).toMatchObject({ releaseBytes: RELEASE_SIZE })
    expect(t.records.get(failed.id)).toBe(failed)
    expect(t.created).toEqual([])
    expect(t.dispatched).toEqual([])
  })

  it('[spec: downloads/tasks/retry/refused-when-storage-full] retries a failed download without waiting for a slow drive', async () => {
    const failed: DownloadRecord = {
      ...download(),
      storageId: 'storage-1',
      status: 'failed',
      totalBytes: RELEASE_SIZE,
    }
    const t = await retryDeps(failed, { usedBytes: 0 })
    const drive = await storageRecord({ kind: 'google_drive', capacityBytes: null })
    const deps = {
      ...t.deps,
      storagesRepo: { getEnabled: async () => drive, getDefault: async () => drive },
      storageGateways: { google_drive: { readQuota: vi.fn(() => new Promise(() => {})) } },
    } as never as Deps
    const env = { ...testEnv(SECRET), connectorCredentialsSecret: SECRET } as Env
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    vi.useFakeTimers()
    try {
      const retry = retryDownload(deps, env, failed.userId, failed.id)
      await vi.advanceTimersByTimeAsync(STORAGE_SPACE_WAIT_MS)
      const retried = await retry
      expect(retried.status).toBe('submitted')
      expect(t.records.has(failed.id)).toBe(false)
      expect(t.records.has(retried.id)).toBe(true)
      expect(t.dispatched).toEqual([retried.id])
    } finally {
      vi.useRealTimers()
      warn.mockRestore()
    }
  })

  it('[spec: downloads/tasks/retry/refused-when-storage-full] retries a failed download once the storage has room', async () => {
    const failed: DownloadRecord = {
      ...download(),
      storageId: 'storage-1',
      status: 'failed',
      totalBytes: RELEASE_SIZE,
    }
    const t = await retryDeps(failed, { usedBytes: 2 * GB })
    const retried = await retryDownload(t.deps, testEnv(SECRET), failed.userId, failed.id)
    expect(retried.id).not.toBe(failed.id)
    expect(retried.status).toBe('submitted')
    expect(t.records.has(failed.id)).toBe(false)
    expect(t.records.has(retried.id)).toBe(true)
    expect(t.dispatched).toEqual([retried.id])
  })
})
