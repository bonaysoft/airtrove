import { releaseGrade } from '@server/modules/requests'
import { downloadTaskGroup } from '@shared/download-task-groups'
import type { DownloadWork } from '@shared/types/acquisition'
import { describe, expect, it, vi } from 'vitest'
import type { DownloadWorkSource, OwnedDownloadRecord, TaskViews } from '../ports'
import type { Deps } from './deps'
import { managingUserId } from './downloads'
import { getNodeTask, listNodeTasks } from './node-tasks'

function record(overrides: Partial<OwnedDownloadRecord>): OwnedDownloadRecord {
  return {
    id: 'dl-run',
    userId: 'admin',
    ownerName: 'Admin',
    downloaderId: 'nas',
    resourceKey: 'release-1',
    spec: { title: 'Oppenheimer.2023.1080p' },
    status: 'running',
    stage: 'downloading',
    infoHash: 'b3f1c2',
    totalBytes: 100,
    downloadedBytes: 40,
    storageUploadedBytes: 0,
    downloadBps: 12,
    storageUploadBps: 3,
    error: null,
    storageId: null,
    resultTargetFolder: null,
    resultName: null,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
    completedAt: null,
    ...overrides,
  } as OwnedDownloadRecord
}

const request = {
  id: 'req-1',
  kind: 'movie',
  requestedByUserId: 'mum',
  requesterName: '妈妈',
  seasonNumber: null,
  createdAt: 2,
  display: { title: '可怜的东西', year: '2023', imageUrl: 'https://image.test/poor.jpg' },
}

const forRequest = {
  requestId: 'req-1',
  indexerId: 'knaben',
  spec: { title: 'Poor.Things.2023.2160p.WEB-DL' } as OwnedDownloadRecord['spec'],
}

async function unanswered() {
  return { answered: false, reason: 'unsupported' } as const
}

function deps(overrides: Record<string, unknown> = {}) {
  const built = {
    streamBuffer: {},
    downloadsRepo: {
      listAll: vi.fn(async () => ({
        items: [record({}), record({ id: 'dl-done', status: 'completed', ...forRequest })],
        total: 2,
      })),
      countByStatus: vi.fn(async () => ({ running: 1, queued: 2, completed: 1, failed: 1, canceled: 1 })),
      findOwnedById: vi.fn(async (id: string) => (id === 'missing' ? null : record({ id }))),
      findById: vi.fn(async (id: string) => (id === 'missing' ? null : record({ id, userId: 'mum' }))),
    },
    requestsRepo: {
      listByDownloads: vi.fn(async () => [request]),
    },
    downloadersRepo: {
      list: vi.fn(async () => [
        { id: 'nas', description: null, node: { nodeName: 'nas-node' } },
        { id: 'attic', description: 'Attic', node: { nodeName: 'attic-host' } },
        { id: 'office', description: 'Office', node: null },
      ]),
    },
    indexersRepo: { list: vi.fn(async () => [{ id: 'knaben', description: null, kind: 'knaben' }]) },
    storagesRepo: { get: vi.fn(async () => ({ id: 'drive', name: 'Google Drive' })) },
    downloadUploadsRepo: {
      listByDownload: vi.fn(async () => [
        { status: 'completed', fileIdx: 1, fileName: 'b.srt', totalBytes: 2 },
        { status: 'failed', fileIdx: 2, fileName: 'c.nfo', totalBytes: 1 },
        { status: 'completed', fileIdx: 0, fileName: 'a.mkv', totalBytes: 98 },
        { status: 'completed', fileIdx: null, fileName: 'z.txt', totalBytes: 0 },
      ]),
    },
    downloaderHub: {
      getStreamLayout: vi.fn(async () => ({
        pieceCount: 25,
        pieceLength: 4,
        files: [{ path: 'Oppenheimer.mkv', length: 100 }],
      })),
      callNode: vi.fn(unanswered),
    },
    ...overrides,
  } as {
    requestsRepo: { listByDownloads: (ids: readonly string[]) => Promise<unknown[]> }
    worksOf?: TaskViews['worksOf']
  }
  return {
    ...built,
    taskViews: {
      listByDownloads: built.requestsRepo.listByDownloads,
      releaseGrade,
      worksOf:
        built.worksOf ??
        (async (downloads: DownloadWorkSource[]) =>
          new Map(downloads.map((download) => [download.id, work(download)]))),
    },
  } as never as Deps
}

function work(download: DownloadWorkSource, overrides: Partial<DownloadWork> = {}): DownloadWork {
  return {
    kind: 'series',
    mediaKey: download.request?.mediaKey ?? download.resourceKey,
    title: download.request?.display.title ?? download.name,
    creators: [],
    year: null,
    imageUrl: null,
    backdropUrl: null,
    overview: null,
    seasonNumber: download.request?.seasonNumber ?? null,
    episodeNumber: null,
    ...overrides,
  }
}

const requestsOf = (d: Deps) => (d as unknown as { taskViews: TaskViews }).taskViews
const withRequests = (d: Deps) => [d, requestsOf(d)] as const

describe('listNodeTasks', () => {
  it('lists every user’s downloads with their requester, request, node name and group counts', async () => {
    const d = deps()
    const page = await listNodeTasks(d, requestsOf(d), {
      group: 'active',
      downloaderId: 'nas',
      requesterId: 'mum',
      page: 2,
      pageSize: 10,
    })

    expect(d.downloadsRepo.listAll).toHaveBeenCalledWith({
      downloaderId: 'nas',
      requesterId: 'mum',
      statuses: ['submitted', 'running', 'pausing', 'paused', 'resuming'],
      page: 2,
      pageSize: 10,
    })
    expect(page.pagination).toEqual({ totalItems: 2, page: 2, pageSize: 10, totalPages: 1 })
    expect(page.counts).toEqual({ all: 6, active: 1, queued: 2, completed: 1, failed: 2 })
    const [running, done] = page.items
    expect(running).toMatchObject({
      name: 'Oppenheimer.2023.1080p',
      downloaderName: 'nas-node',
      requester: { id: 'admin', name: 'Admin' },
      request: null,
    })
    expect(done).toMatchObject({
      requester: { id: 'mum', name: '妈妈' },
      request: { id: 'req-1', title: '可怜的东西', indexer: 'knaben', grade: '2160p' },
    })
  })

  it('lists every group when none is chosen, and nothing extra for an empty page', async () => {
    const d = deps()
    d.downloadsRepo.listAll = vi.fn(async () => ({ items: [], total: 0 }))
    const page = await listNodeTasks(d, requestsOf(d), { page: 1, pageSize: 20 })
    expect(d.downloadsRepo.listAll).toHaveBeenCalledWith(expect.objectContaining({ statuses: undefined }))
    expect(page.items).toEqual([])
    expect(requestsOf(d).listByDownloads).not.toHaveBeenCalled()
  })
})

describe('getNodeTask', () => {
  it('reads a running download’s pieces and files from its node, and its storage and folder', async () => {
    const d = deps()
    d.downloadsRepo.findOwnedById = vi.fn(async () =>
      record({ storageId: 'drive', spec: { title: 'Oppenheimer', targetFolder: 'Airtrove/电影' } as never }),
    )
    const task = await getNodeTask(d, requestsOf(d), 'dl-run')
    expect(task).toMatchObject({
      storage: { id: 'drive', name: 'Google Drive' },
      destination: 'Airtrove/电影',
      pieces: { count: 25, length: 4 },
      files: [{ path: 'Oppenheimer.mkv', sizeBytes: 100 }],
    })
  })

  it('lists a completed download’s stored files in order', async () => {
    const d = deps()
    d.downloadsRepo.findOwnedById = vi.fn(async () =>
      record({ id: 'dl-done', status: 'completed', resultTargetFolder: 'Airtrove/电影/可怜的东西' }),
    )
    const task = await getNodeTask(d, requestsOf(d), 'dl-done')
    expect(task).toMatchObject({ storage: null, destination: 'Airtrove/电影/可怜的东西', pieces: null })
    expect(task?.files.map((file) => file.path)).toEqual(['a.mkv', 'z.txt', 'b.srt'])
  })

  it('reports no layout when the node has none, cannot be asked, or the download is not on a node', async () => {
    const unreachable = deps({
      downloaderHub: { getStreamLayout: vi.fn(async () => Promise.reject(new Error('gone'))), callNode: unanswered },
    })
    expect(await getNodeTask(unreachable, requestsOf(unreachable), 'dl-run')).toMatchObject({ pieces: null, files: [] })

    const noHub = deps({ downloaderHub: undefined, downloadUploadsRepo: undefined })
    expect(await getNodeTask(noHub, requestsOf(noHub), 'dl-run')).toMatchObject({ pieces: null, files: [] })
    noHub.downloadsRepo.findOwnedById = vi.fn(async () => record({ status: 'completed' }))
    expect(await getNodeTask(noHub, requestsOf(noHub), 'dl-run')).toMatchObject({ files: [] })

    const queued = deps()
    queued.downloadsRepo.findOwnedById = vi.fn(async () => record({ status: 'queued' }))
    expect(await getNodeTask(queued, requestsOf(queued), 'dl-run')).toMatchObject({ pieces: null, files: [] })
  })

  it('adds the connections, peers and file progress the node reports while it runs', async () => {
    const callNode = vi.fn(async () => ({
      answered: true,
      results: [
        [{ status: 'active', connections: '2', numSeeders: '1', numPieces: '8', infoHash: 'b3f1c2' }],
        [[{ index: '1', path: 'Oppenheimer.mkv', length: '100', completedLength: '40', selected: 'true', uris: [] }]],
        [
          [
            {
              peerId: 'A2-1-37-0-abcdefghij',
              ip: '2001:db8::1',
              port: '6881',
              bitfield: 'f0',
              downloadSpeed: '9',
              uploadSpeed: '1',
              seeder: 'false',
            },
          ],
        ],
      ],
    }))
    const d = deps({
      downloaderHub: { getStreamLayout: vi.fn(async () => null), callNode },
    })
    const task = await getNodeTask(d, requestsOf(d), 'dl-run')
    expect(callNode).toHaveBeenCalledWith('nas', 'dl-run', [
      { method: 'aria2.tellStatus', params: [expect.stringMatching(/^[0-9a-f]{16}$/), expect.any(Array)] },
      { method: 'aria2.getFiles', params: [expect.any(String)] },
      { method: 'aria2.getPeers', params: [expect.any(String)] },
    ])
    expect(task?.live).toEqual({
      connections: 2,
      seeders: 1,
      peers: [{ address: '[2001:db8::1]:6881', client: 'aria2 1.37.0', downloadBps: 9, uploadBps: 1, progress: 0.5 }],
      files: [{ path: 'Oppenheimer.mkv', sizeBytes: 100, completedBytes: 40 }],
    })
  })

  it('shows no live details when the node cannot answer, the download has stopped, or no node can be asked', async () => {
    const failing = deps({
      downloaderHub: {
        getStreamLayout: vi.fn(async () => null),
        callNode: vi.fn(async () => Promise.reject(new Error('gone'))),
      },
    })
    expect(await getNodeTask(failing, requestsOf(failing), 'dl-run')).toMatchObject({ downloadedBytes: 40, live: null })

    const offline = deps()
    expect(await getNodeTask(offline, requestsOf(offline), 'dl-run')).toMatchObject({ live: null })

    const done = deps()
    done.downloadsRepo.findOwnedById = vi.fn(async () => record({ status: 'completed' }))
    expect(await getNodeTask(done, requestsOf(done), 'dl-run')).toMatchObject({ live: null })
    expect((done as unknown as { downloaderHub: { callNode: unknown } }).downloaderHub.callNode).not.toHaveBeenCalled()

    const noHub = deps({ downloaderHub: undefined })
    expect(await getNodeTask(noHub, requestsOf(noHub), 'dl-run')).toMatchObject({ live: null })
  })

  it('is null for a download that does not exist', async () => {
    expect(await getNodeTask(deps(), requestsOf(deps()), 'missing')).toBeNull()
  })
  it('offers the film a running download fulfils, from its request or its release key, to watch while it downloads', async () => {
    const fromRequest = deps({
      requestsRepo: {
        listByDownloads: vi.fn(async () => [{ ...request, mediaKey: 'tmdb:movie:872585' }]),
      },
    })
    fromRequest.downloadsRepo.findOwnedById = vi.fn(async () => record({ requestId: 'req-1' }))
    expect(await getNodeTask(fromRequest, requestsOf(fromRequest), 'dl-run')).toMatchObject({
      watch: { kind: 'movie', tmdbId: 872585 },
    })

    const fromRelease = deps({ requestsRepo: { listByDownloads: vi.fn(async () => []) } })
    fromRelease.downloadsRepo.findOwnedById = vi.fn(async () => record({ resourceKey: 'tmdb:movie:792307' }))
    expect(await getNodeTask(fromRelease, requestsOf(fromRelease), 'dl-run')).toMatchObject({
      watch: { kind: 'movie', tmdbId: 792307 },
    })
  })

  it('offers nothing to watch while a download runs on an instance without the stream buffer [spec: downloads/streaming/off-without-buffer]', async () => {
    const off = deps({ streamBuffer: undefined, requestsRepo: { listByDownloads: vi.fn(async () => []) } })
    off.downloadsRepo.findOwnedById = vi.fn(async () => record({ resourceKey: 'tmdb:movie:792307' }))
    expect(await getNodeTask(off, requestsOf(off), 'dl-run')).toMatchObject({ watch: null })
  })

  it('offers the first episode a season download holds once its node reports the files', async () => {
    const season = (files: Array<{ fileIdx: number; path: string; length: number }> | null) => {
      const d = deps({
        requestsRepo: {
          listByDownloads: vi.fn(async () => [{ ...request, kind: 'tv', mediaKey: 'tmdb:tv:95396', seasonNumber: 2 }]),
        },
        downloaderHub: {
          getStreamLayout: vi.fn(async () => (files ? { pieceCount: 1, pieceLength: 1, files } : null)),
          callNode: unanswered,
        },
      })
      d.downloadsRepo.findOwnedById = vi.fn(async () => record({ requestId: 'req-1' }))
      return d
    }
    const held = season([
      { fileIdx: 0, path: 'Severance.S02/Severance.S02E08.2160p.mkv', length: 90 },
      { fileIdx: 1, path: 'Severance.S02/Severance.S02E07.2160p.mkv', length: 90 },
    ])
    expect(await getNodeTask(held, requestsOf(held), 'dl-run')).toMatchObject({
      watch: { kind: 'episode', tmdbId: 95396, seasonNumber: 2, episodeNumber: 7 },
    })
    expect(await getNodeTask(...withRequests(season(null)), 'dl-run')).toMatchObject({ watch: null })
    const single = season([
      { fileIdx: 0, path: 'a.mkv', length: 1 },
      { fileIdx: 1, path: 'b.mkv', length: 1 },
    ])
    single.downloadsRepo.findOwnedById = vi.fn(async () =>
      record({ spec: { title: 'Severance.S02E07.2160p' } as never }),
    )
    expect(await getNodeTask(single, requestsOf(single), 'dl-run')).toMatchObject({ watch: null })
  })

  it('shows each download as the work its views give it, and watches the season that work names [spec: downloads/tasks/showing/started-from-stremio-shows-title]', async () => {
    const worksOf = vi.fn(
      async (downloads: readonly DownloadWorkSource[]) =>
        new Map(
          downloads.map((download) => [
            download.id,
            work(download, { kind: 'episode', title: '人生切割术', seasonNumber: 2, episodeNumber: 7 }),
          ]),
        ),
    )
    const d = deps({
      requestsRepo: { listByDownloads: vi.fn(async () => []) },
      worksOf,
      downloaderHub: {
        getStreamLayout: vi.fn(async () => ({
          pieceCount: 1,
          pieceLength: 1,
          files: [{ fileIdx: 0, path: 'Severance.S02E07.2160p.mkv', length: 90 }],
        })),
        callNode: unanswered,
      },
    })
    d.downloadsRepo.findOwnedById = vi.fn(async () =>
      record({ resourceKey: 'tmdb:tv:95396', spec: { title: 'Severance.S02E07.2160p' } as never }),
    )
    expect(await getNodeTask(d, requestsOf(d), 'dl-run')).toMatchObject({
      work: { kind: 'episode', title: '人生切割术', seasonNumber: 2 },
      watch: { kind: 'episode', tmdbId: 95396, seasonNumber: 2, episodeNumber: 7 },
    })
    expect(worksOf).toHaveBeenCalledWith([
      { id: 'dl-run', resourceKey: 'tmdb:tv:95396', name: 'Severance.S02E07.2160p', label: null, request: null },
    ])
  })

  it('offers nothing to watch when the download cannot stream now or matches no film or season', async () => {
    const tv = deps({
      requestsRepo: {
        listByDownloads: vi.fn(async () => [{ ...request, downloadId: 'dl-run', mediaKey: 'tmdb:tv:95396' }]),
      },
    })
    expect(await getNodeTask(tv, requestsOf(tv), 'dl-run')).toMatchObject({ watch: null })

    const plain = deps({ requestsRepo: { listByDownloads: vi.fn(async () => []) } })
    expect(await getNodeTask(plain, requestsOf(plain), 'dl-run')).toMatchObject({ watch: null })

    const http = deps({ requestsRepo: { listByDownloads: vi.fn(async () => []) } })
    http.downloadsRepo.findOwnedById = vi.fn(async () =>
      record({ resourceKey: 'tmdb:movie:1', spec: { title: 'x', sourceType: 'http' } as never }),
    )
    expect(await getNodeTask(http, requestsOf(http), 'dl-run')).toMatchObject({ watch: null })
    http.downloadsRepo.findOwnedById = vi.fn(async () => record({ resourceKey: 'tmdb:movie:1', status: 'queued' }))
    expect(await getNodeTask(http, requestsOf(http), 'dl-run')).toMatchObject({ watch: null })
  })
})

describe('managingUserId', () => {
  it('lets an administrator manage a download as its owner, and anyone else only as themselves', async () => {
    const d = deps()
    expect(await managingUserId(d, { userId: 'admin', isAdmin: true }, 'dl-1')).toBe('mum')
    expect(await managingUserId(d, { userId: 'admin', isAdmin: true }, 'missing')).toBe('admin')
    expect(await managingUserId(d, { userId: 'kid', isAdmin: false }, 'dl-1')).toBe('kid')
  })
})

describe('downloadTaskGroup', () => {
  it('groups each status', () => {
    expect(downloadTaskGroup('running')).toBe('active')
    expect(downloadTaskGroup('submissionUnknown')).toBe('queued')
    expect(downloadTaskGroup('completed')).toBe('completed')
    expect(downloadTaskGroup('canceled')).toBe('failed')
    expect(downloadTaskGroup('unknown' as never)).toBe('failed')
  })
})
