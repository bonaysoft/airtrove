import type { Env } from '@server/env'
import { createMemorySiteSettings } from '@server/modules/platform'
import type { HostedTaskState } from '@server/modules/platform/ports'
import { registrationWith } from '@server/test-support/site-settings'
import { describe, expect, it, vi } from 'vitest'
import type { DownloadRecord } from '../domain/download'
import type { DownloaderRecord } from '../ports'
import {
  claimHostedTask,
  requeueNodeDownloads,
  resumeHostedDownload,
  startDownloadTask,
  submitHostedDownload,
  taskAssignment,
  withdrawHostedDownload,
} from './agent-dispatch'
import type { Deps } from './deps'
import { verifyShareSourceToken } from './share-source-token'

const SECRET = '0123456789abcdef0123456789abcdef'
const env = {
  PUBLIC_APP_ORIGIN: 'https://app.test',
  authSecret: 'unit-test-better-auth-secret-0123456789abcdef',
  downloadResourceRefSecret: SECRET,
  connectorCredentialsSecret: SECRET,
} as Env
const SERVICE = 'https://cloud.test/v1/hosted-download'

function node(id: string) {
  return {
    id,
    publicKey: { kty: 'OKP' as const, crv: 'Ed25519' as const, x: id },
    keyThumbprint: `thumb-${id}`,
    nodeName: null,
    agentVersion: null,
    platform: null,
    joinedAt: '2026-12-03T00:00:00.000Z',
    lastSeenAt: null,
  }
}

function downloader(patch: Partial<DownloaderRecord> = {}): DownloaderRecord {
  return {
    id: 'hosted-1',
    description: 'Hosted download',
    kind: 'hosted',
    config: { endpoint: '', credentials: {}, options: {} },
    enabled: true,
    healthStatus: 'online',
    healthMessage: null,
    healthCheckedAt: null,
    node: node('node-b'),
    nodes: [node('node-a'), node('node-b')],
    attachment: { attachmentId: 'att_1', status: 'joined' },
    createdAt: '2026-12-03T00:00:00.000Z',
    updatedAt: '2026-12-03T00:00:00.000Z',
    ...patch,
  }
}

function download(patch: Partial<DownloadRecord> = {}): DownloadRecord {
  return {
    id: 'd1',
    userId: 'user-1',
    idempotencyKey: 'key-1',
    requestHash: 'hash',
    resourceRef: 'ref',
    resourceKey: 'tmdb:movie:550',
    downloaderId: 'hosted-1',
    storageId: 'storage-1',
    infoHash: null,
    spec: { sourceType: 'magnet', uri: 'magnet:?xt=urn:btih:abc', title: 'Release' },
    status: 'submitting',
    stage: null,
    downloadedBytes: 0,
    storageUploadedBytes: 0,
    totalBytes: null,
    downloadBps: 0,
    storageUploadBps: 0,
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
    createdAt: '2026-12-03T00:00:00.000Z',
    updatedAt: '2026-12-03T00:00:00.000Z',
    completedAt: null,
    requestId: null,
    forUserId: null,
    indexerId: null,
    ...patch,
  }
}

async function setup(
  input: { downloads?: DownloadRecord[]; downloader?: DownloaderRecord | null; state?: HostedTaskState } = {},
) {
  const rows = new Map((input.downloads ?? [download()]).map((row) => [row.id, row]))
  let stale = 0
  const hosted = input.downloader === undefined ? downloader() : input.downloader
  const cloud = {
    submitTask: vi.fn(
      async (_key: unknown, task: { downloadId: string }): Promise<HostedTaskState> =>
        input.state ?? { downloadId: task.downloadId, status: 'queued', reason: 'account-limit' },
    ),
    withdrawTask: vi.fn(async () => undefined),
    resumeTask: vi.fn(
      async (_key: unknown, task: { downloadId: string }): Promise<HostedTaskState> =>
        input.state ?? { downloadId: task.downloadId, status: 'queued', reason: 'account-limit' },
    ),
  }
  const assignTask = vi.fn(async (_downloaderId: string, _assignment: unknown) => ({ delivered: true, queued: false }))
  const enqueue = vi.fn(async () => undefined)
  const deps = {
    downloadersRepo: {
      get: async (id: string) => (hosted?.id === id ? hosted : null),
      getEnabled: async (id: string) => (hosted?.id === id && hosted.enabled ? hosted : null),
    },
    downloadsRepo: {
      get: async (_userId: string, id: string) => rows.get(id) ?? null,
      getAssigned: async (downloaderId: string, id: string) => {
        const row = rows.get(id)
        return row?.downloaderId === downloaderId ? row : null
      },
      listOnNode: async (nodeId: string, statuses: readonly string[]) =>
        [...rows.values()].filter((row) => row.downloaderNodeId === nodeId && statuses.includes(row.status)),
      listAssigned: async (downloaderId: string, statuses: readonly string[]) =>
        [...rows.values()].filter((row) => row.downloaderId === downloaderId && statuses.includes(row.status)),
      update: async (_userId: string, id: string, at: string, patch: Partial<DownloadRecord>) => {
        const row = rows.get(id)
        if (!row || row.updatedAt !== at) return null
        if (stale > 0) {
          stale -= 1
          rows.set(id, { ...row, updatedAt: `${row.updatedAt}+` })
          return null
        }
        const next = { ...row, ...patch, updatedAt: `${at}+` }
        rows.set(id, next)
        return next
      },
    },
    siteSettings: createMemorySiteSettings({
      cloud_registration: {
        ...registrationWith(null),
        services: [{ key: 'hosted_download', endpoint: SERVICE, limits: {} }],
      },
      cloud_registration_key: {
        privateJwk: { kty: 'OKP', crv: 'Ed25519', x: 'x', d: 'd' },
        thumbprint: 'instance-key',
      },
    }),
    licensing: { cloud },
    downloaderHub: {
      assignTask,
      getStatus: vi.fn(async () => ({
        online: true,
        connectionCount: 1,
        connectedAt: null,
        lastSeenAt: null,
        agentVersion: null,
      })),
    },
    downloadReconciliationQueue: { enqueue },
    streamBuffer: {},
  } as unknown as Deps
  return {
    deps,
    rows,
    cloud,
    assignTask,
    enqueue,
    staleNext: (count = 1) => {
      stale = count
    },
  }
}

describe('resuming a paused hosted download (ADR 0014 decision 8)', () => {
  it('queues it again through the cloud, pinned to its node, and keeps a claim that landed first', async () => {
    const paused = download({
      status: 'paused',
      downloaderNodeId: 'node-a',
      suspensionCreatedAt: '2026-12-03T01:00:00Z',
    })
    const t = await setup({ downloads: [paused] })
    expect(await resumeHostedDownload(t.deps, downloader(), paused)).toMatchObject({
      status: 'queued',
      queueReason: 'account-limit',
      downloaderNodeId: 'node-a',
      suspensionCreatedAt: null,
    })
    expect(t.cloud.resumeTask).toHaveBeenCalledWith(expect.anything(), {
      serviceEndpoint: SERVICE,
      attachmentId: 'att_1',
      downloadId: 'd1',
      class: 'torrent',
    })

    const starting = await setup({ downloads: [paused], state: { downloadId: 'd1', status: 'starting' } })
    expect(await resumeHostedDownload(starting.deps, downloader(), paused)).toMatchObject({ status: 'submitted' })

    const raced = await setup({ downloads: [paused] })
    raced.staleNext()
    expect(await resumeHostedDownload(raced.deps, downloader(), paused)).toMatchObject({ status: 'paused' })
  })
})

describe('hosted downloads go through the cloud queue (ADR 0014)', () => {
  it('submits a hosted download instead of assigning it, and shows it queued with the reason', async () => {
    const t = await setup()
    const record = t.rows.get('d1') as DownloadRecord
    const queued = await startDownloadTask(t.deps, env, record, { stream: { fileIdx: 2 } })
    expect(queued).toMatchObject({ status: 'queued', queueReason: 'account-limit', spec: { stream: { fileIdx: 2 } } })
    expect(t.assignTask).not.toHaveBeenCalled()
    expect(t.cloud.submitTask).toHaveBeenCalledWith(
      { privateJwk: { kty: 'OKP', crv: 'Ed25519', x: 'x', d: 'd' }, thumbprint: 'instance-key' },
      { serviceEndpoint: SERVICE, attachmentId: 'att_1', downloadId: 'd1', class: 'torrent' },
    )
  })

  it('submits a direct task for an http download and a torrent task for any other source', async () => {
    const direct = await setup({
      downloads: [download({ spec: { sourceType: 'http', uri: 'https://app.test/track', title: 'Track' } })],
    })
    const directRecord = direct.rows.get('d1') as DownloadRecord
    expect(await submitHostedDownload(direct.deps, downloader(), directRecord)).toMatchObject({ status: 'queued' })
    expect(direct.cloud.submitTask).toHaveBeenCalledWith(
      { privateJwk: { kty: 'OKP', crv: 'Ed25519', x: 'x', d: 'd' }, thumbprint: 'instance-key' },
      { serviceEndpoint: SERVICE, attachmentId: 'att_1', downloadId: 'd1', class: 'direct' },
    )

    const torrent = await setup({
      downloads: [
        download({ spec: { sourceType: 'torrent_url', uri: 'https://app.test/a.torrent', title: 'Release' } }),
      ],
    })
    const torrentRecord = torrent.rows.get('d1') as DownloadRecord
    expect(await submitHostedDownload(torrent.deps, downloader(), torrentRecord)).toMatchObject({ status: 'queued' })
    expect(torrent.cloud.submitTask).toHaveBeenCalledWith(
      { privateJwk: { kty: 'OKP', crv: 'Ed25519', x: 'x', d: 'd' }, thumbprint: 'instance-key' },
      { serviceEndpoint: SERVICE, attachmentId: 'att_1', downloadId: 'd1', class: 'torrent' },
    )
  })

  it('waits only for the claim when the cloud is starting the task, and keeps a claim that landed first', async () => {
    const t = await setup({ state: { downloadId: 'd1', status: 'starting' } })
    const record = t.rows.get('d1') as DownloadRecord
    expect(await submitHostedDownload(t.deps, downloader(), record)).toMatchObject({
      status: 'submitted',
      queueReason: null,
    })

    const raced = await setup()
    const before = raced.rows.get('d1') as DownloadRecord
    raced.rows.set('d1', { ...before, status: 'submitted', downloaderNodeId: 'node-a', updatedAt: 'claimed' })
    expect(await submitHostedDownload(raced.deps, downloader(), before)).toMatchObject({
      status: 'submitted',
      downloaderNodeId: 'node-a',
    })
  })

  it('assigns a node downloader’s task through its hub at once', async () => {
    const t = await setup({ downloader: downloader({ id: 'own-1', kind: 'agent', attachment: null }) })
    const record = download({ downloaderId: 'own-1' })
    t.rows.set('d1', record)
    expect(await startDownloadTask(t.deps, env, record)).toMatchObject({ status: 'submitted', stage: 'downloading' })
    expect(t.assignTask).toHaveBeenCalledWith(
      'own-1',
      expect.objectContaining({ type: 'task.assign', downloadId: 'd1' }),
    )
    expect(t.cloud.submitTask).not.toHaveBeenCalled()
  })

  it('refuses to submit without an attachment', async () => {
    const t = await setup({ downloader: downloader({ attachment: null }) })
    await expect(startDownloadTask(t.deps, env, t.rows.get('d1') as DownloadRecord)).rejects.toThrow(
      'Hosted download is not attached to the cloud.',
    )
  })

  it('withdraws a waiting hosted download, and leaves a claimed or self-hosted one to its node', async () => {
    const t = await setup()
    await withdrawHostedDownload(t.deps, download())
    expect(t.cloud.withdrawTask).toHaveBeenCalledOnce()
    await withdrawHostedDownload(t.deps, download({ downloaderNodeId: 'node-a' }))
    await withdrawHostedDownload(t.deps, download({ downloaderId: 'own-1' }))
    expect(t.cloud.withdrawTask).toHaveBeenCalledOnce()

    t.cloud.withdrawTask.mockRejectedValueOnce(new Error('started already'))
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    await expect(withdrawHostedDownload(t.deps, download())).resolves.toBeUndefined()
    expect(warn).toHaveBeenCalled()
    warn.mockRestore()
  })
})

describe('claims of hosted tasks', () => {
  const claim = (downloadId = 'd1', nodeId: string | null = 'node-a', downloaderId = 'hosted-1') => ({
    downloaderId,
    nodeId,
    downloadId,
  })

  it('assigns a waiting download to the claiming hosted node and records it as the download’s node', async () => {
    const t = await setup({
      downloads: [
        download({
          status: 'queued',
          queueReason: 'pool-full',
          spec: { sourceType: 'magnet', uri: 'magnet:?xt=urn:btih:abc', stream: { fileIdx: 1 } },
        }),
      ],
    })
    expect(await claimHostedTask(t.deps, env, claim())).toMatchObject({
      type: 'task.assign',
      downloadId: 'd1',
      storageId: 'storage-1',
      stream: { fileIdx: 1 },
    })
    expect(t.rows.get('d1')).toMatchObject({ status: 'submitted', queueReason: null, downloaderNodeId: 'node-a' })
    expect(await claimHostedTask(t.deps, env, claim())).toMatchObject({ type: 'task.assign' })
    expect(await claimHostedTask(t.deps, env, claim('d1', 'node-b'))).toEqual({
      type: 'task.refused',
      downloadId: 'd1',
      reason: 'not-waiting',
    })
  })

  it('reads the download again when the claim races another write', async () => {
    const t = await setup()
    t.staleNext()
    expect(await claimHostedTask(t.deps, env, claim())).toMatchObject({ type: 'task.assign' })
    t.rows.set('d1', download({ status: 'queued' }))
    t.staleNext(3)
    expect(await claimHostedTask(t.deps, env, claim())).toEqual({
      type: 'task.refused',
      downloadId: 'd1',
      reason: 'not-waiting',
    })
  })

  it('resumes a paused download on the node that holds its data', async () => {
    const t = await setup({ downloads: [download({ status: 'paused', downloaderNodeId: 'node-a' })] })
    expect(await claimHostedTask(t.deps, env, claim('d1', 'node-b'))).toMatchObject({ type: 'task.refused' })
    t.staleNext()
    expect(await claimHostedTask(t.deps, env, claim())).toMatchObject({
      type: 'task.assign',
      downloadId: 'd1',
      uploadToken: expect.stringMatching(/^upl_/u),
    })
    expect(t.rows.get('d1')).toMatchObject({ status: 'resuming', suspensionCreatedAt: null })
  })

  it('refuses a node that is not a hosted node, and a download that ended or is routed elsewhere', async () => {
    const t = await setup({
      downloads: [
        download({ status: 'running', downloaderNodeId: 'node-a' }),
        download({ id: 'd2', status: 'canceled' }),
      ],
    })
    const refused = (downloadId: string, reason: string) => ({ type: 'task.refused', downloadId, reason })
    expect(await claimHostedTask(t.deps, env, claim('d1', 'node-x'))).toEqual(refused('d1', 'not-hosted-node'))
    expect(await claimHostedTask(t.deps, env, claim('d1', null))).toEqual(refused('d1', 'not-hosted-node'))
    expect(await claimHostedTask(t.deps, env, claim('d1', 'node-a', 'own-1'))).toEqual(refused('d1', 'not-hosted-node'))
    expect(await claimHostedTask(t.deps, env, claim('d2'))).toEqual(refused('d2', 'not-waiting'))
    expect(await claimHostedTask(t.deps, env, claim('missing'))).toEqual(refused('missing', 'not-waiting'))
    expect(await claimHostedTask(t.deps, env, claim('d1', 'node-b'))).toEqual(refused('d1', 'not-waiting'))

    const self = await setup({ downloader: downloader({ kind: 'agent' }) })
    expect(await claimHostedTask(self.deps, env, claim())).toEqual(refused('d1', 'not-hosted-node'))
  })

  it('gives a restarted node back the download it was running, and gets it back with its speeds cleared', async () => {
    const t = await setup({
      downloads: [download({ status: 'running', downloaderNodeId: 'node-a', downloadBps: 10, storageUploadBps: 5 })],
    })
    expect(await claimHostedTask(t.deps, env, claim('d1', 'node-a'))).toMatchObject({
      type: 'task.assign',
      downloadId: 'd1',
    })
    expect(t.rows.get('d1')).toMatchObject({
      status: 'submitted',
      downloaderNodeId: 'node-a',
      downloadBps: 0,
      storageUploadBps: 0,
    })
  })
})

describe('a lost hosted node', () => {
  it('submits the downloads it ran to the cloud again, and keeps a paused one on it', async () => {
    const t = await setup({
      downloads: [
        download({ id: 'd1', status: 'running', downloaderNodeId: 'node-a', downloadBps: 10 }),
        download({ id: 'd2', status: 'paused', downloaderNodeId: 'node-a' }),
        download({ id: 'd3', status: 'running', downloaderNodeId: 'node-b' }),
      ],
    })
    await requeueNodeDownloads(t.deps, env, { downloaderId: 'hosted-1', nodeId: 'node-a' })
    expect(t.rows.get('d1')).toMatchObject({ status: 'queued', downloaderNodeId: null, downloadBps: 0 })
    expect(t.rows.get('d2')).toMatchObject({ status: 'paused', downloaderNodeId: 'node-a' })
    expect(t.rows.get('d3')).toMatchObject({ status: 'running', downloaderNodeId: 'node-b' })
    expect(t.cloud.submitTask).toHaveBeenCalledTimes(1)
  })

  it('leaves a download for the reconciliation when the cloud does not take it, and skips a stale one', async () => {
    const t = await setup({ downloads: [download({ status: 'running', downloaderNodeId: 'node-a' })] })
    t.cloud.submitTask.mockRejectedValueOnce(new Error('cloud down'))
    await requeueNodeDownloads(t.deps, env, { downloaderId: 'hosted-1', nodeId: 'node-a' })
    expect(t.rows.get('d1')).toMatchObject({ status: 'submissionUnknown', error: 'cloud down', downloaderNodeId: null })
    expect(t.enqueue).toHaveBeenCalledWith({ userId: 'user-1', downloadId: 'd1' }, 60)

    const stale = await setup({ downloads: [download({ status: 'running', downloaderNodeId: 'node-a' })] })
    stale.staleNext()
    await requeueNodeDownloads(stale.deps, env, { downloaderId: 'hosted-1', nodeId: 'node-a' })
    expect(stale.cloud.submitTask).not.toHaveBeenCalled()
  })

  it('clears a disconnected self-hosted node’s running speed without submitting to the cloud', async () => {
    const own = await setup({
      downloader: downloader({ kind: 'agent' }),
      downloads: [
        download({ status: 'running', downloadBps: 10, storageUploadBps: 4 }),
        download({ id: 'd2', status: 'pausing', suspensionCreatedAt: '2026-12-01T00:00:00Z' }),
        download({ id: 'd3', status: 'resuming' }),
      ],
    })
    await requeueNodeDownloads(own.deps, env, { downloaderId: 'hosted-1', nodeId: 'node-a' })
    expect(own.rows.get('d2')).toMatchObject({ status: 'paused', suspensionCreatedAt: '2026-12-01T00:00:00Z' })
    expect(own.rows.get('d3')).toMatchObject({ status: 'submitted' })
    expect(own.rows.get('d1')).toMatchObject({
      status: 'submitted',
      stage: null,
      downloadBps: 0,
      storageUploadBps: 0,
    })
    expect(own.cloud.submitTask).not.toHaveBeenCalled()
  })

  it('does nothing for a disabled hosted downloader', async () => {
    const disabled = await setup({ downloader: downloader({ enabled: false }) })
    await requeueNodeDownloads(disabled.deps, env, { downloaderId: 'hosted-1', nodeId: 'node-a' })
    expect(disabled.cloud.submitTask).not.toHaveBeenCalled()
  })
})

describe('without the stream buffer', () => {
  it('drops the stream from a re-claimed assignment [spec: downloads/streaming/assignment-without-buffer]', async () => {
    const t = await setup({
      downloads: [
        download({
          status: 'queued',
          queueReason: 'pool-full',
          spec: { sourceType: 'magnet', uri: 'magnet:?xt=urn:btih:abc', stream: { fileIdx: 1 } },
        }),
      ],
    })
    t.deps.streamBuffer = undefined
    const assignment = await claimHostedTask(t.deps, env, {
      downloaderId: 'hosted-1',
      nodeId: 'node-a',
      downloadId: 'd1',
    })
    expect(assignment).toMatchObject({ type: 'task.assign', downloadId: 'd1' })
    expect(assignment).not.toHaveProperty('stream')
  })

  it('drops the stream from a resumed assignment [spec: downloads/streaming/assignment-without-buffer]', async () => {
    const t = await setup({
      downloads: [
        download({
          status: 'paused',
          downloaderNodeId: 'node-a',
          spec: { sourceType: 'magnet', uri: 'magnet:?xt=urn:btih:abc', stream: { fileIdx: 1 } },
        }),
      ],
    })
    t.deps.streamBuffer = undefined
    const assignment = await claimHostedTask(t.deps, env, {
      downloaderId: 'hosted-1',
      nodeId: 'node-a',
      downloadId: 'd1',
    })
    expect(assignment).toMatchObject({ type: 'task.assign', downloadId: 'd1' })
    expect(assignment).not.toHaveProperty('stream')
  })

  it('drops the stream from a new node assignment [spec: downloads/streaming/assignment-without-buffer]', async () => {
    const t = await setup({ downloader: downloader({ id: 'own-1', kind: 'agent', attachment: null }) })
    t.deps.streamBuffer = undefined
    const record = download({
      downloaderId: 'own-1',
      spec: { sourceType: 'magnet', uri: 'magnet:?xt=urn:btih:abc', title: 'Release', stream: { fileIdx: 1 } },
    })
    t.rows.set('d1', record)
    expect(await startDownloadTask(t.deps, env, record)).toMatchObject({ status: 'submitted', stage: 'downloading' })
    expect(t.assignTask).toHaveBeenCalledWith(
      'own-1',
      expect.objectContaining({ type: 'task.assign', downloadId: 'd1' }),
    )
    expect(t.assignTask.mock.calls[0]?.[1]).not.toHaveProperty('stream')
  })
})

describe('a share download’s assignment [spec: requests/share-downloads]', () => {
  const shareSource = {
    storageId: 'storage-1',
    shareUrl: 'https://pan.quark.cn/s/abc',
    passcode: 'pin-1',
    releaseId: 'share-1',
  }
  const proxy = 'https://app.test/api/downloads/d1/share-source'

  function shareDownload(files: Array<{ id: string; path: string; sizeBytes: number }>, uri = proxy) {
    return download({
      downloaderId: 'own-1',
      spec: { sourceType: 'http', uri, title: 'Film', shareSource: { ...shareSource, files } },
    })
  }

  async function tokenOf(uri: string) {
    const token = new URL(uri).searchParams.get('token') ?? ''
    return verifyShareSourceToken(SECRET, token)
  }

  it('hands the node the proxy with a token bound to the download, node and file, and no passcode', async () => {
    const t = await setup()
    const file = { id: 'file-1', path: 'Film (2026).mkv', sizeBytes: 4 }
    const assignment = await taskAssignment(t.deps, env, shareDownload([file]))
    expect(assignment.resource).not.toHaveProperty('files')
    expect(assignment.resource.uri.startsWith(`${proxy}?token=shs_`)).toBe(true)
    expect(await tokenOf(assignment.resource.uri)).toMatchObject({
      downloadId: 'd1',
      downloaderId: 'own-1',
      fileId: 'file-1',
      filePath: 'Film (2026).mkv',
      fileSizeBytes: 4,
    })
    expect(JSON.stringify(assignment)).not.toContain('pin-1')
    expect(JSON.stringify(assignment)).not.toContain('pan.quark.cn')
  })

  it('lists every volume of a multi-part share, each with a token for its own file [spec: requests/share-multipart]', async () => {
    const t = await setup()
    const volumes = [
      { id: 'file-1', path: 'Film/CD1.mkv', sizeBytes: 4 },
      { id: 'file-2', path: 'Film/CD2.mkv', sizeBytes: 5 },
    ]
    const assignment = await taskAssignment(t.deps, env, shareDownload(volumes, `${proxy}?v=1`))
    const files = assignment.resource.files ?? []
    expect(files.map(({ path, sizeBytes }) => ({ path, sizeBytes }))).toEqual([
      { path: 'Film/CD1.mkv', sizeBytes: 4 },
      { path: 'Film/CD2.mkv', sizeBytes: 5 },
    ])
    expect(assignment.resource.uri).toBe(files[0]?.uri)
    for (const [i, entry] of files.entries()) {
      expect(entry.uri.startsWith(`${proxy}?v=1&token=shs_`)).toBe(true)
      expect(await tokenOf(entry.uri)).toMatchObject({ fileId: volumes[i]?.id, filePath: volumes[i]?.path })
    }
  })

  it('keeps an ordinary download’s source as it is', async () => {
    const t = await setup()
    const assignment = await taskAssignment(t.deps, env, download())
    expect(assignment.resource).toEqual({ sourceType: 'magnet', uri: 'magnet:?xt=urn:btih:abc', title: 'Release' })
  })
})
