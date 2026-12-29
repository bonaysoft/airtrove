import type { DownloadRecord, DownloadStatus } from '@server/modules/acquisition'
import type { StreamLayout } from '@server/modules/acquisition/domain/download-stream'
import type { MediaFileRecord } from '@server/modules/library'
import type { RequestRecord } from '@server/modules/requests'
import type { StorageRecord } from '@server/modules/storage'
import { describe, expect, it, vi } from 'vitest'
import { AvailabilityKeyError, getSeasonAvailability, getTitleAvailability } from './availability'
import type { Deps } from './deps'

const links = {
  mediaFileStream: (id: string) => `/files/${id}`,
  downloadFiles: (id: string) => `/downloads/${id}/files`,
  downloadFileStream: (id: string, fileIdx: number) => `/downloads/${id}/files/${fileIdx}`,
}
const member = { userId: 'member', isAdmin: false }

function file(overrides: Partial<MediaFileRecord> = {}): MediaFileRecord {
  return {
    id: 'file-1',
    tmdbId: 550,
    imdbId: 'tt0137523',
    mediaType: 'movie',
    seasonNumber: null,
    episodeNumber: null,
    storageId: 'storage-1',
    objectKey: 'library/Fight Club.mkv',
    fileName: 'Fight Club.mkv',
    sizeBytes: 100,
    quality: { resolution: '1080p', source: 'bluray' },
    itemId: 'item-1',
    key: 'library/Fight Club.mkv',
    createdAt: 0,
    updatedAt: 0,
    ...overrides,
  }
}

function download(overrides: Partial<DownloadRecord> = {}): DownloadRecord {
  return {
    id: 'download-1',
    userId: 'admin',
    idempotencyKey: 'key',
    requestHash: 'hash',
    resourceRef: 'ref',
    resourceKey: 'tmdb:movie:603',
    downloaderId: 'downloader-1',
    storageId: 'storage-1',
    infoHash: null,
    spec: { sourceType: 'magnet', uri: 'magnet:?xt=urn:btih:abc', title: 'The Matrix 1999 1080p' },
    status: 'running',
    stage: 'downloading',
    downloadedBytes: 25,
    storageUploadedBytes: 0,
    checkedBytes: null,
    totalBytes: 100,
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
    ...overrides,
  }
}

function request(overrides: Partial<RequestRecord> = {}): RequestRecord {
  return {
    id: 'request-1',
    requestedByUserId: 'member',
    requesterName: 'Member',
    itemId: 'item-603',
    asked: null,
    itemType: 'Movie',
    kind: 'movie',
    mediaKey: 'tmdb:movie:603',
    seasonNumber: null,
    bookFormat: null,
    status: 'approved',
    rejectionReason: null,
    downloadId: null,
    download: null,
    subscriptionId: null,
    fulfilment: null,
    fulfilmentMessage: null,
    fulfilmentDetail: null,
    lastSearchedAt: null,
    nextSearchAt: null,
    nextAirDate: null,
    release: null,
    display: { title: 'The Matrix', year: '1999', imageUrl: null },
    createdAt: 0,
    updatedAt: 0,
    ...overrides,
  }
}

function storage(overrides: Partial<StorageRecord> = {}): StorageRecord {
  return {
    id: 'storage-1',
    name: 'Google Drive',
    kind: 'google_drive',
    endpoint: '',
    bucket: '',
    region: 'auto',
    prefix: null,
    credentialsEncrypted: '',
    options: {},
    isDefault: true,
    isEnabled: true,
    healthStatus: 'online',
    healthMessage: null,
    healthCheckedAt: null,
    createdAt: 0,
    updatedAt: 0,
    deletedAt: null,
    ...overrides,
  } as StorageRecord
}

function fakeDeps(state: {
  storages?: StorageRecord[]
  files?: MediaFileRecord[]
  downloads?: DownloadRecord[]
  requests?: RequestRecord[]
  layout?: StreamLayout | null | Error
}) {
  const files = state.files ?? []
  const requests = state.requests ?? []
  const getStreamLayout = vi.fn(async () => {
    if (state.layout instanceof Error) throw state.layout
    return state.layout ?? null
  })
  const deps = {
    streamBuffer: {},
    mediaFilesRepo: {
      listByTitles: async (mediaType: string, tmdbIds: number[], seasonNumber?: number) =>
        files.filter(
          (f) =>
            f.mediaType === mediaType &&
            tmdbIds.includes(f.tmdbId) &&
            (seasonNumber === undefined || f.seasonNumber === seasonNumber),
        ),
      countSeriesEpisodes: async (tmdbIds: number[]) => {
        const counts = new Map<string, { tmdbId: number; seasonNumber: number; episodes: Set<number> }>()
        for (const f of files) {
          if (f.mediaType !== 'series' || !tmdbIds.includes(f.tmdbId) || f.seasonNumber === null) continue
          const key = `${f.tmdbId}:${f.seasonNumber}`
          const entry = counts.get(key) ?? { tmdbId: f.tmdbId, seasonNumber: f.seasonNumber, episodes: new Set() }
          if (f.episodeNumber !== null) entry.episodes.add(f.episodeNumber)
          counts.set(key, entry)
        }
        return [...counts.values()].map(({ episodes, ...rest }) => ({ ...rest, episodeCount: episodes.size }))
      },
    },
    downloadsRepo: {
      listForMedia: async (keys: string[], statuses: DownloadStatus[]) =>
        (state.downloads ?? []).filter((d) => keys.includes(d.resourceKey) && statuses.includes(d.status)),
    },
    requestsRepo: {
      listForItems: async (userId: string, keys: string[]) =>
        requests.filter(
          (r) =>
            keys.includes(r.mediaKey) &&
            (r.status === 'pending' || r.status === 'approved' || r.requestedByUserId === userId),
        ),
      listByDownloads: async (ids: string[]) => requests.filter((r) => r.downloadId && ids.includes(r.downloadId)),
    },
    storagesRepo: { listEnabled: async () => state.storages ?? [storage()] },
    downloaderHub: { getStreamLayout },
  } as unknown as Deps
  return { deps, getStreamLayout }
}

describe('title availability', () => {
  it('answers many titles in one call, in the order asked [spec: title/state]', async () => {
    const { deps } = fakeDeps({
      files: [
        file({ id: 'sd', fileName: 'Fight Club 720p WEB-DL.mp4', quality: { resolution: '720p', source: 'webdl' } }),
        file({ id: 'hd' }),
        file({ id: 'ep', tmdbId: 1399, mediaType: 'series', seasonNumber: 1, episodeNumber: 1 }),
        file({ id: 'ep2', tmdbId: 1399, mediaType: 'series', seasonNumber: 1, episodeNumber: 2 }),
      ],
      downloads: [download(), download({ id: 'old', status: 'completed' })],
      requests: [request({ mediaKey: 'tmdb:movie:680', status: 'pending', id: 'mine' })],
    })
    const items = await getTitleAvailability(
      deps,
      member,
      ['tmdb:tv:1399', 'tmdb:movie:550', 'tmdb:movie:603', 'tmdb:movie:680', 'tmdb:movie:13', 'tmdb:movie:550'],
      links,
    )
    expect(items.map((item) => [item.mediaKey, item.state])).toEqual([
      ['tmdb:tv:1399', 'available'],
      ['tmdb:movie:550', 'available'],
      ['tmdb:movie:603', 'downloading'],
      ['tmdb:movie:680', 'requested'],
      ['tmdb:movie:13', 'none'],
    ])
    expect(items[0]).toMatchObject({ kind: 'tv', versions: [], seasons: [{ seasonNumber: 1, episodeCount: 2 }] })
    expect(items[1]?.versions.map((v) => [v.id, v.links.stream])).toEqual([
      ['hd', '/files/hd'],
      ['sd', '/files/sd'],
    ])
    expect(items[2]?.downloads).toEqual([
      {
        id: 'download-1',
        status: 'running',
        stage: 'downloading',
        downloadedBytes: 25,
        totalBytes: 100,
        progress: 0.25,
        playable: false,
        links: null,
      },
    ])
    expect(items[3]?.requests).toEqual([{ id: 'mine', status: 'pending', seasonNumber: null, rejectionReason: null }])
  })

  it("lets the member play someone else's download only when it fulfils their request [spec: downloads/streaming/requester-may-play]", async () => {
    const fulfilled = fakeDeps({
      downloads: [download()],
      requests: [request({ downloadId: 'download-1' })],
    })
    const [item] = await getTitleAvailability(fulfilled.deps, member, ['tmdb:movie:603'], links)
    expect(item?.downloads[0]).toMatchObject({ playable: true, links: { files: '/downloads/download-1/files' } })

    const other = fakeDeps({
      downloads: [download()],
      requests: [request({ downloadId: 'download-1', requestedByUserId: 'someone-else' })],
    })
    const [foreign] = await getTitleAvailability(other.deps, member, ['tmdb:movie:603'], links)
    expect(foreign?.downloads[0]).toMatchObject({ playable: false, links: null })

    const [asAdmin] = await getTitleAvailability(other.deps, { userId: 'x', isAdmin: true }, ['tmdb:movie:603'], links)
    expect(asAdmin?.downloads[0]?.playable).toBe(true)
  })

  it('does not offer to play a running download on an instance without the stream buffer [spec: downloads/streaming/off-without-buffer]', async () => {
    const { deps } = fakeDeps({ downloads: [download({ userId: 'member' })] })
    const [item] = await getTitleAvailability({ ...deps, streamBuffer: undefined }, member, ['tmdb:movie:603'], links)
    expect(item).toMatchObject({ state: 'downloading', downloads: [{ playable: false, links: null }] })
  })

  it('does not offer to play a download that cannot stream yet', async () => {
    const { deps } = fakeDeps({ downloads: [download({ status: 'queued', userId: 'member' })] })
    const [item] = await getTitleAvailability(deps, member, ['tmdb:movie:603'], links)
    expect(item).toMatchObject({ state: 'downloading', downloads: [{ playable: false }] })
  })

  it('keeps the newest request per season of a series', async () => {
    const { deps } = fakeDeps({
      requests: [
        request({ id: 'new-s1', mediaKey: 'tmdb:tv:1399', seasonNumber: 1, status: 'rejected' }),
        request({ id: 'old-s1', mediaKey: 'tmdb:tv:1399', seasonNumber: 1, status: 'completed' }),
        request({ id: 's2', mediaKey: 'tmdb:tv:1399', seasonNumber: 2, status: 'pending' }),
      ],
    })
    const [item] = await getTitleAvailability(deps, member, ['tmdb:tv:1399'], links)
    expect(item?.state).toBe('requested')
    expect(item?.requests.map((r) => r.id)).toEqual(['new-s1', 's2'])
  })

  it('shows identical copies in two storages as one version, played from the healthier storage [spec: title/versions-and-locations]', async () => {
    const { deps } = fakeDeps({
      storages: [
        storage({ id: 'gd', name: 'Google Drive', healthStatus: 'offline' }),
        storage({ id: 'od', name: 'OneDrive', healthStatus: 'online' }),
      ],
      files: [
        file({
          id: 'remux-gd',
          storageId: 'gd',
          fileName: 'Dune 2160p BluRay REMUX HEVC DV TrueHD 7.1.mkv',
          sizeBytes: 900,
          quality: { resolution: '2160p', source: 'remux' },
        }),
        file({ id: 'web', storageId: 'gd', fileName: 'Dune 1080p WEB-DL H.264 AAC5.1.mp4', sizeBytes: 300 }),
        file({
          id: 'remux-od',
          storageId: 'od',
          fileName: 'Dune 2160p BluRay REMUX HEVC DV TrueHD 7.1.mkv',
          sizeBytes: 900,
          quality: { resolution: '2160p', source: 'remux' },
        }),
        file({ id: 'gone', storageId: 'disabled', fileName: 'Dune 720p.mkv', sizeBytes: 50 }),
      ],
    })
    const [item] = await getTitleAvailability(deps, member, ['tmdb:movie:550'], links)
    expect(item?.versions.map((v) => [v.id, v.locations.map((l) => l.storageName)])).toEqual([
      ['remux-od', ['OneDrive', 'Google Drive']],
      ['web', ['Google Drive']],
    ])
    expect(item?.versions[0]?.tech).toEqual({
      container: 'mkv',
      videoCodec: 'hevc',
      audioCodec: 'truehd',
      audioChannels: '7.1',
      hdr: 'dv',
      bitDepth: null,
    })
    expect(item?.versions[1]?.tech).toMatchObject({ container: 'mp4', videoCodec: 'h264', audioCodec: 'aac' })
  })

  it('leaves out files whose storage is disabled', async () => {
    const { deps } = fakeDeps({ storages: [], files: [file({ id: 'hd' })] })
    const [item] = await getTitleAvailability(deps, member, ['tmdb:movie:550'], links)
    expect(item).toMatchObject({ state: 'none', versions: [] })
  })

  it('refuses keys that are not TMDB films or series', async () => {
    const { deps } = fakeDeps({})
    await expect(getTitleAvailability(deps, member, ['openlibrary:work:OL1W'], links)).rejects.toBeInstanceOf(
      AvailabilityKeyError,
    )
  })
})

describe('season availability', () => {
  const series = (overrides: Partial<MediaFileRecord>) =>
    file({ tmdbId: 1399, mediaType: 'series', seasonNumber: 1, ...overrides })

  it('gives each episode its own state [spec: title/state]', async () => {
    const { deps } = fakeDeps({
      files: [
        series({ id: 'e1', episodeNumber: 1 }),
        series({ id: 'extra', episodeNumber: null }),
        series({ id: 's2e1', seasonNumber: 2, episodeNumber: 1 }),
      ],
      downloads: [
        download({
          id: 'pack',
          userId: 'member',
          resourceKey: 'tmdb:tv:1399',
          spec: { sourceType: 'magnet', uri: 'magnet:', title: 'Show S01 1080p' },
        }),
      ],
      requests: [request({ mediaKey: 'tmdb:tv:1399', seasonNumber: 1, status: 'approved', downloadId: 'pack' })],
      layout: {
        pieceLength: 16,
        pieceCount: 1,
        totalLength: 30,
        files: [
          { fileIdx: 0, path: 'Show/Show.S01E01.mkv', offset: 0, length: 10 },
          { fileIdx: 1, path: 'Show/Show.S01E02.mkv', offset: 10, length: 10 },
          { fileIdx: 2, path: 'Show/Show.S01E03.mkv', offset: 20, length: 10 },
        ],
      },
    })
    const season = await getSeasonAvailability(deps, member, { tmdbId: 1399, seasonNumber: 1 }, links)
    expect(season).toMatchObject({
      mediaKey: 'tmdb:tv:1399',
      seasonNumber: 1,
      state: 'available',
      otherEpisodes: 'requested',
      unplacedFiles: [{ id: 'extra' }],
      downloads: [{ id: 'pack', playable: true }],
      request: { id: 'request-1', status: 'approved', seasonNumber: 1 },
    })
    expect(season.episodes.map((episode) => [episode.episodeNumber, episode.state, episode.download?.links])).toEqual([
      [1, 'available', { stream: '/downloads/pack/files/0' }],
      [2, 'downloading', { stream: '/downloads/pack/files/1' }],
      [3, 'downloading', { stream: '/downloads/pack/files/2' }],
    ])
    expect(season.episodes[0]?.versions.map((v) => v.id)).toEqual(['e1'])
  })

  it('counts a season pack for every episode until its files are known', async () => {
    const { deps } = fakeDeps({
      downloads: [
        download({ resourceKey: 'tmdb:tv:1399', spec: { sourceType: 'magnet', uri: 'm', title: 'Show S01' } }),
        download({
          id: 'other-season',
          resourceKey: 'tmdb:tv:1399',
          spec: { sourceType: 'magnet', uri: 'm', title: 'Show S03' },
        }),
      ],
      layout: new Error('hub unreachable'),
    })
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const season = await getSeasonAvailability(deps, member, { tmdbId: 1399, seasonNumber: 1 }, links)
    warn.mockRestore()
    expect(season).toMatchObject({
      state: 'downloading',
      episodes: [],
      otherEpisodes: 'downloading',
      downloads: [{ id: 'download-1', playable: false }],
      request: null,
    })
  })

  it('places a single-episode download without a stream link while the viewer cannot play it', async () => {
    const { deps, getStreamLayout } = fakeDeps({
      downloads: [
        download({
          status: 'queued',
          resourceKey: 'tmdb:tv:1399',
          spec: { sourceType: 'magnet', uri: 'm', title: 'Show S01E04' },
        }),
      ],
    })
    const season = await getSeasonAvailability(deps, member, { tmdbId: 1399, seasonNumber: 1 }, links)
    expect(getStreamLayout).not.toHaveBeenCalled()
    expect(season.otherEpisodes).toBe('none')
    expect(season.episodes).toEqual([
      {
        episodeNumber: 4,
        state: 'downloading',
        versions: [],
        download: { downloadId: 'download-1', fileIdx: null, playable: false, links: null },
      },
    ])
  })
})
