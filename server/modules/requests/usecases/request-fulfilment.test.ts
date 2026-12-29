import type { Env } from '@server/env'
import { MetadataBusyError, MetadataPendingError } from '@server/kernel/errors'
import {
  type DownloadRecord,
  DownloadStreamError,
  IndexerNotConfiguredError,
  NoDownloaderSetUpError,
  probeEnabledIndexers,
  rememberRefusedRelease,
  ShareTransferError,
  ShareTransferPartialError,
  StorageFullError,
  startStreamingDownload,
  transferShareRelease,
} from '@server/modules/acquisition'
import { downloadSourceContentGateway } from '@server/modules/acquisition/gateways/download-source-content'
import { torznabIndexerGateway } from '@server/modules/acquisition/gateways/znab'
import type { IndexerCapabilities, IndexerRecord } from '@server/modules/acquisition/ports'
import { listIndexerActivity } from '@server/modules/acquisition/usecases/indexers'
import { copyShareByDigests } from '@server/modules/acquisition/usecases/share-digest-copy'
import { createMemoryUserSettings } from '@server/modules/identity/testing'
import { albumKey, bookKey, episodeKey, PROVIDERS } from '@server/modules/library'
import { createMemoryLibraryCatalog } from '@server/modules/library/testing'
import { createMemorySiteSettings } from '@server/modules/platform'
import { createSecretSealer } from '@server/modules/platform/usecases/secret-sealer'
import { mobileStorageGateway } from '@server/modules/storage/gateways/drives/mobile'
import { bookWork } from '@server/test-support/composed-books'
import { memoryItemCards } from '@server/test-support/item-cards'
import { testMediaKinds } from '@server/test-support/media-kinds'
import { memoryReleaseRefusals } from '@server/test-support/memory-release-refusals'
import { plainlyRequested } from '@server/test-support/requested-items'
import { hashCacheSettings, proSiteSettings } from '@server/test-support/site-settings'
import { DEFAULT_FULFILMENT_RULES, RETRY_INTERVAL_MS } from '@shared/fulfilment-rules'
import type { IndexerSearchItem, IndexerServedKind } from '@shared/types/acquisition'
import { NO_WEEKLY_QUOTAS } from '@shared/types/requests'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { requestedItem } from '..'
import type { RequestRecord } from '../ports'
import { createMemoryRequestsRepo } from '../testing'
import type { Deps } from './deps'
import { MISSING_FORMAT_SEARCH_MS } from './kinds/book'
import { fulfilAlbumSongBySong, fulfilSongRequest } from './music-fulfilment'
import {
  approveAndFulfil,
  completeRequestOfTransferredFile,
  fulfilDueRequests,
  fulfilRequest,
  reopenRequestOfRemovedFile,
  resumeRequestsWithoutDownloader,
  retryFulfilment,
  retryRefusedDownload,
  saveFulfilmentRules,
  scheduleFulfilment,
  settleRequestForDownload,
} from './request-fulfilment'
import { createRequest, requestStage } from './requests'

vi.mock('@server/modules/metadata', async (original) => ({
  ...(await original<typeof import('@server/modules/metadata')>()),
  resolveSourceTarget: vi.fn(async () => ({ kind: 'tmdb', language: 'en-US' })),
  resolveMusicTargets: vi.fn(async () => ({})),
}))
vi.mock('@server/modules/acquisition/usecases/download-uploads', async (original) => ({
  ...(await original<typeof import('@server/modules/acquisition/usecases/download-uploads')>()),
}))

vi.mock('@server/modules/acquisition/usecases/download-streams', async (original) => ({
  ...(await original<typeof import('@server/modules/acquisition/usecases/download-streams')>()),
  startStreamingDownload: vi.fn(),
}))

vi.mock('@server/modules/acquisition/usecases/share-transfer', async (original) => ({
  ...(await original<typeof import('@server/modules/acquisition/usecases/share-transfer')>()),
  transferShareRelease: vi.fn(),
}))

vi.mock('@server/modules/acquisition/usecases/share-digest-copy', async (original) => ({
  ...(await original<typeof import('@server/modules/acquisition/usecases/share-digest-copy')>()),
  copyShareByDigests: vi.fn(),
}))

vi.mock('./music-fulfilment', async (original) => ({
  ...(await original<typeof import('./music-fulfilment')>()),
  fulfilAlbumSongBySong: vi.fn(async () => ({ kind: 'waiting', message: 'no-release' })),
  fulfilSongRequest: vi.fn(async () => ({ kind: 'started', downloadIds: ['song-download'] })),
}))

const env = {} as Env
const DAY = 24 * 3_600_000
const NOW = Date.parse('2026-12-02T08:00:00.000Z')
const RECENT = new Date(NOW - DAY).toISOString()
const GB = 1024 ** 3
const NO_MATCH =
  'upload: submit manifest failed with HTTP 409: {"type":"https://app.test/problems/no-matching-files","status":409}'

function release(title: string, overrides: Partial<IndexerSearchItem> = {}): IndexerSearchItem {
  return {
    id: title,
    downloadTarget: null,
    title,
    fileName: null,
    indexer: 'Knaben',
    size: 4 * GB,
    seeders: 100,
    leechers: 0,
    files: 1,
    protocol: 'torrent',
    publishDate: null,
    downloadUrl: null,
    magnetUrl: null,
    infoUrl: null,
    infoHash: [...title]
      .reduce((hash, char) => (hash * 31 + char.charCodeAt(0)) % 1e9, 7)
      .toString(16)
      .padStart(40, '0'),
    categories: [],
    categoryIds: [],
    indexerFlags: [],
    imdbId: null,
    tmdbId: null,
    tvdbId: null,
    ...overrides,
  }
}

const EVERY_KIND: IndexerServedKind[] = ['movie', 'tv', 'album', 'song', 'ebook', 'audiobook']
const SERVES: Record<string, IndexerServedKind[]> = { 'music-only': ['album', 'song'], 'video-only': ['movie', 'tv'] }

function capabilities(
  kinds: IndexerServedKind[],
  more: Partial<IndexerCapabilities> = { protocols: ['torrent', 'cloudshare'] },
): IndexerCapabilities {
  return { kinds, reach: 'aggregator', routed: false, ...more }
}

function indexer(id: string, overrides: Partial<IndexerRecord> = {}): IndexerRecord {
  return {
    id,
    description: null,
    kind: 'knaben',
    config: { endpoint: `https://${id}.test`, credentials: {}, options: {} },
    enabled: true,
    healthStatus: 'online',
    healthMessage: null,
    healthCheckedAt: null,
    priority: 1,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  }
}

function torrentLinkRelease(title: string, seeders: number, downloadUrl: string) {
  return release(title, { seeders, downloadUrl, infoHash: null })
}

function torznabRequest(releases: IndexerSearchItem[]) {
  const fixture = createDeps({
    indexers: [indexer('prowlarr', { kind: 'torznab' })],
    releases: { 'The Zone of Interest 2023': releases },
  })
  fixture.deps.indexerGateways.torznab = {
    ...torznabIndexerGateway,
    capabilities: async () => capabilities(EVERY_KIND, {}),
    search: fixture.deps.indexerGateways.knaben.search,
  }
  fixture.deps.downloadSourceContent = downloadSourceContentGateway
  return fixture
}

const SHARE_STORAGE = {
  id: 'storage-1',
  name: 'Mock',
  kind: 's3' as const,
  endpoint: 'https://mock.test',
  bucket: 'media',
  region: 'auto',
  prefix: null,
  capacityBytes: null,
  credentialsEncrypted: '',
  options: { forcePathStyle: true },
  isDefault: true,
  isEnabled: true,
  healthStatus: 'online' as const,
  healthMessage: null,
  healthCheckedAt: null,
  createdAt: 0,
  updatedAt: 0,
  deletedAt: null,
}

function shareRelease(title: string, overrides: Partial<IndexerSearchItem> = {}): IndexerSearchItem {
  return release(title, {
    protocol: 'cloudshare',
    provider: 's3',
    infoHash: null,
    downloadUrl: 'https://mock.test/s/share',
    seeders: 0,
    ...overrides,
  })
}

function shareCapableDeps(
  options: { releases?: Record<string, IndexerSearchItem[]>; shares?: Record<string, IndexerSearchItem[]> } = {},
) {
  const fixture = createDeps({
    indexers: [indexer('airindex', { kind: 'torznab' })],
    releases: options.releases,
    shares: options.shares,
  })
  fixture.deps.indexerGateways.torznab = {
    ...torznabIndexerGateway,
    capabilities: vi.fn(async () => capabilities(['movie'])),
    search: fixture.deps.indexerGateways.knaben.search,
  }
  Object.assign(fixture.deps, {
    storagesRepo: { getDefault: vi.fn(async () => SHARE_STORAGE), listEnabled: vi.fn(async () => [SHARE_STORAGE]) },
    storageGateways: { s3: { listShareFiles: vi.fn(), transferShare: vi.fn() } },
  })
  return fixture
}

interface RequestSpec {
  id: string
  requestedByUserId: string
  mediaKey: string
  title: string
  seasonNumber: number | null
  bookFormat: 'audiobook' | null
  status: RequestRecord['status']
  fulfilment: RequestRecord['fulfilment']
  fulfilmentMessage: string | null
  nextSearchAt: number | null
  download: { id: string; status: string; title?: string; indexerId?: string | null; completedAt?: string } | null
}

function requestRecord(overrides: Partial<RequestSpec> = {}): RequestSpec {
  return {
    id: 'request-1',
    requestedByUserId: 'member',
    mediaKey: 'tmdb:movie:467244',
    title: 'The Zone of Interest',
    seasonNumber: null,
    bookFormat: null,
    status: 'approved',
    fulfilment: null,
    fulfilmentMessage: null,
    nextSearchAt: null,
    download: null,
    ...overrides,
  }
}

function createDeps(
  options: {
    releases?: Record<string, IndexerSearchItem[]>
    shares?: Record<string, IndexerSearchItem[]>
    indexers?: IndexerRecord[]
    heldBookFormats?: string[]
  } = {},
) {
  const checks: Array<Parameters<NonNullable<Deps['indexerChecksRepo']>['add']>[0]> = []
  const searches: Array<{ indexer: string; query: string }> = []
  const indexers = options.indexers ?? [indexer('knaben')]
  const releases = options.releases ?? {}
  const shares = options.shares ?? {}
  const search = vi.fn(async (config: { endpoint: string }, input: { query: string; protocol?: string }) => {
    const id = new URL(config.endpoint).hostname.split('.')[0] ?? ''
    searches.push({ indexer: id, query: input.query })
    if (id === 'broken') throw new Error('connect ECONNREFUSED')
    if (input.protocol === 'cloudshare') return shares[input.query] ?? []
    return releases[`${id}:${input.query}`] ?? releases[input.query] ?? []
  })
  const libraryCatalog = createMemoryLibraryCatalog()
  const requestsRepo = createMemoryRequestsRepo(libraryCatalog)
  const { store } = requestsRepo
  vi.spyOn(requestsRepo, 'countMadeSinceByUser')
  const downloads: Array<{
    id: string
    requestId: string
    status: string
    spec: { title?: string }
    completedAt: string | null
    updatedAt: string
  }> = []
  const addDownload = (requestId: string, download: NonNullable<RequestSpec['download']>) => {
    downloads.push({
      id: download.id,
      requestId,
      status: download.status,
      spec: { title: download.title },
      completedAt: download.completedAt ?? null,
      updatedAt: RECENT,
    })
    store.addDownload(requestId, {
      id: download.id,
      status: download.status as never,
      title: download.title ?? null,
      indexerId: download.indexerId ?? null,
      completedAt: download.completedAt ? Date.parse(download.completedAt) : null,
    })
  }
  vi.mocked(startStreamingDownload).mockImplementation(async (_deps, _env, actor, key, input) => {
    const id = `download-${downloads.length + 1}`
    if (input.requestId)
      addDownload(input.requestId, { id, status: 'submitted', title: input.title, indexerId: input.indexerId ?? null })
    return { id, userId: actor.userId, idempotencyKey: key } as never
  })
  const put = async (spec: RequestSpec) => {
    const named = requestedItem(testMediaKinds.request, {
      mediaKey: spec.mediaKey,
      ...(spec.seasonNumber !== null ? { seasonNumber: spec.seasonNumber } : {}),
      ...(spec.bookFormat ? { bookFormat: spec.bookFormat } : {}),
    })
    if (!named) throw new Error(`${spec.mediaKey} cannot be requested`)
    const itemId = await libraryCatalog.put(named.key, { title: spec.title })
    store.rows.set(spec.id, {
      id: spec.id,
      requestedByUserId: spec.requestedByUserId,
      requesterName: spec.requestedByUserId,
      itemId,
      asked: null,
      status: spec.status,
      rejectionReason: null,
      subscriptionId: null,
      fulfilment: spec.fulfilment,
      fulfilmentMessage: spec.fulfilmentMessage,
      fulfilmentDetail: null,
      lastSearchedAt: null,
      nextSearchAt: spec.nextSearchAt,
      nextAirDate: null,
      createdAt: 0,
      updatedAt: 0,
      deletedAt: null,
    })
    if (spec.download) addDownload(spec.id, spec.download)
  }
  const record = (id: string) => requestsRepo.get(id)
  const patch = (id: string, values: Partial<RequestSpec>) => Object.assign(store.rows.get(id) ?? {}, values)
  for (const format of options.heldBookFormats ?? [])
    void libraryCatalog.hold(bookKey('airmeta:book:ol-OL893415W', format as 'ebook') as never)
  const deps = {
    requestsRepo,
    libraryCatalog,
    indexersRepo: {
      listEnabled: vi.fn(async () => indexers.filter((row) => row.enabled)),
      list: vi.fn(async () => indexers),
      setHealth: vi.fn(async () => null),
    },
    indexerGateways: {
      knaben: {
        capabilities: vi.fn(async (config: { endpoint: string }) =>
          capabilities(SERVES[new URL(config.endpoint).hostname.replace(/\.test$/, '')] ?? EVERY_KIND, {
            reach: 'public',
            protocols: ['torrent'],
          }),
        ),
        search,
        probe: vi.fn(async (config: { endpoint: string }) => {
          if (config.endpoint.includes('broken')) throw new Error('connect ECONNREFUSED')
        }),
      },
    },
    indexerChecksRepo: {
      add: vi.fn(async (check) => {
        checks.push(check)
      }),
      listSince: vi.fn(async () => checks.map((check) => ({ resultCount: null, message: null, ...check }))),
      deleteBefore: vi.fn(),
    },
    userSettings: createMemoryUserSettings({
      trusted: { request_policy: { autoApprove: true, weeklyQuotas: NO_WEEKLY_QUOTAS } },
    }),
    itemCards: memoryItemCards([
      ...[1, 467244, 603].map((id) => ({
        kind: 'movie' as const,
        id,
        title: 'The Zone of Interest',
        releaseYear: '2023',
      })),
      { kind: 'tv', id: 95396, title: 'Severance', releaseYear: '2022' },
    ]),
    mediaProvider: {
      summary: vi.fn(async (_source: unknown, kind: 'movie' | 'tv', id: number) => ({
        id,
        kind,
        title: kind === 'movie' ? 'The Zone of Interest' : 'Severance',
        releaseYear: kind === 'movie' ? '2023' : '2022',
        posterUrl: null,
      })),
      imdbId: vi.fn(async () => null),
      season: vi.fn(async (_source: unknown, _id: number, seasonNumber: number) => ({
        seasonNumber,
        episodeCount: 3,
        episodes: [
          { episodeNumber: 1, airDate: '2026-11-20' },
          { episodeNumber: 2, airDate: '2026-11-27' },
          { episodeNumber: 3, airDate: '2026-12-11' },
        ],
      })),
    },
    musicDetail: {
      album: vi.fn(async () => ({
        title: 'Blue',
        artist: 'Joni Mitchell',
        artists: [{ id: null, name: 'Joni Mitchell', joinPhrase: '' }],
        aliases: [],
        releaseYear: '1971',
        coverArt: {},
      })),
    },
    composedBooks: { read: async () => bookWork() },
    musicLibraryRepo: { listTracks: vi.fn(async () => []) },
    mediaFilesRepo: { listByTitles: vi.fn(async () => [] as Array<{ episodeNumber: number | null }>) },
    downloadsRepo: {
      listForRequest: vi.fn(async (requestId: string) =>
        downloads.filter((download) => download.requestId === requestId).reverse(),
      ),
      countByIndexerSince: vi.fn(async () => ({ knaben: 3 })),
      findById: vi.fn(async (id: string) => downloads.find((download) => download.id === id) ?? null),
    },
    siteSettings: proSiteSettings(),
    releaseRefusalsRepo: memoryReleaseRefusals(),
    mediaKinds: plainlyRequested(),
  } as unknown as Deps
  return { deps, put, record, patch, libraryCatalog, checks, searches, downloads, requestsRepo }
}

async function rememberRefusals(deps: Deps, requestId = 'request-1') {
  for (const download of await deps.downloadsRepo.listForRequest(requestId)) {
    const unset = { leftOutFiles: [], resourceRef: '', resourceKey: '', spec: {}, updatedAt: RECENT }
    const whole = Object.assign(unset, download, { requestId }) as unknown as DownloadRecord
    const downloadsRepo = { ...deps.downloadsRepo, findById: async () => whole }
    await rememberRefusedRelease({ ...deps, downloadsRepo }, { downloadId: download.id })
  }
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(NOW)
  vi.mocked(startStreamingDownload).mockReset()
  vi.mocked(transferShareRelease).mockReset()
  vi.mocked(copyShareByDigests).mockReset()
  vi.mocked(fulfilSongRequest).mockClear()
  vi.mocked(fulfilAlbumSongBySong).mockClear()
})

afterEach(() => vi.unstubAllGlobals())

describe('automatic fulfilment', () => {
  it('starts the download the rules choose for an auto-approved request, with nobody stepping in [spec: requests/auto-fulfil]', async () => {
    const { deps, record, searches } = createDeps({
      releases: {
        'The Zone of Interest 2023': [
          release('The.Zone.of.Interest.2023.720p.HDTV', { seeders: 900 }),
          release('The.Zone.of.Interest.2023.1080p.WEB-DL.AAC.H.264', { seeders: 1204 }),
          release('The.Zone.of.Interest.2023.CAM.1080p', { seeders: 3000 }),
        ],
      },
    })
    const created = await createRequest(deps, { userId: 'trusted', isAdmin: false }, { mediaKey: 'tmdb:movie:467244' })
    expect(created.status).toBe('approved')
    await scheduleFulfilment(deps, env, created.id)

    expect(searches).toEqual([{ indexer: 'knaben', query: 'The Zone of Interest 2023' }])
    expect(startStreamingDownload).toHaveBeenCalledWith(
      deps,
      env,
      { userId: 'trusted', isAdmin: false },
      expect.stringMatching(new RegExp(`^request:${created.id}:`)),
      expect.objectContaining({
        title: 'The.Zone.of.Interest.2023.1080p.WEB-DL.AAC.H.264',
        mediaKey: 'tmdb:movie:467244',
      }),
    )
    expect(await record(created.id)).toMatchObject({
      downloadId: 'download-1',
      release: { title: 'The.Zone.of.Interest.2023.1080p.WEB-DL.AAC.H.264', indexerId: 'knaben', grade: '1080p' },
    })
    const pending = await createRequest(deps, { userId: 'member', isAdmin: false }, { mediaKey: 'tmdb:movie:1' })
    expect(pending.status).toBe('pending')
    expect(await fulfilRequest(deps, env, pending.id)).toEqual({ kind: 'skipped' })
  })

  it('passes over a Usenet release and picks from the others [spec: indexing/indexers/usenet-never-picked]', async () => {
    const usenet = release('The.Zone.of.Interest.2023.2160p.WEB-DL.DDP5.1.H.265', {
      protocol: 'usenet',
      seeders: null,
      downloadUrl: 'https://nzb.test/getnzb/1.nzb',
      grabs: 900,
    })
    const { deps, record } = createDeps({
      releases: {
        'The Zone of Interest 2023': [usenet, release('The.Zone.of.Interest.2023.1080p.WEB-DL.AAC.H.264')],
      },
    })
    const created = await createRequest(deps, { userId: 'trusted', isAdmin: false }, { mediaKey: 'tmdb:movie:467244' })
    await scheduleFulfilment(deps, env, created.id)
    expect((await record(created.id))?.release).toMatchObject({
      title: 'The.Zone.of.Interest.2023.1080p.WEB-DL.AAC.H.264',
    })
  })

  it('takes the best-seeded acceptable release through its torrent file link [spec: indexing/releases/torrent-link-release]', async () => {
    const best = torrentLinkRelease(
      'The.Zone.of.Interest.2023.1080p.WEB-DL.x264.Best',
      200,
      'https://prowlarr.test/best',
    )
    const { deps, put, record } = torznabRequest([
      release('The.Zone.of.Interest.2023.1080p.WEB-DL.x264.Other'),
      best,
      torrentLinkRelease('Other.Movie.2023.1080p.WEB-DL.x264', 400, 'https://prowlarr.test/wrong'),
    ])
    const [source] = await deps.indexersRepo.listEnabled()
    source.config.credentials.apiKey = 'test-key'
    const info = 'd6:lengthi1e4:name4:Test12:piece lengthi16384e6:pieces20:12345678901234567890e'
    const fetchSource = vi.fn(
      async () =>
        new Response(`d8:announce21:https://track.test/tx4:info${info}e`, {
          headers: { 'content-type': 'application/x-bittorrent' },
        }),
    )
    vi.stubGlobal('fetch', fetchSource)
    await put(requestRecord())

    expect(await fulfilRequest(deps, env, 'request-1')).toEqual({ kind: 'started', downloadIds: ['download-1'] })
    expect(fetchSource.mock.calls).toEqual([
      ['https://prowlarr.test/best?apikey=test-key', expect.objectContaining({ redirect: 'manual' })],
    ])
    expect(startStreamingDownload).toHaveBeenCalledWith(
      deps,
      env,
      expect.anything(),
      expect.any(String),
      expect.objectContaining({
        magnet: expect.stringContaining('xt=urn:btih:be96ccffc9d0c39130912cd9d1aeb1091cbedd00'),
        title: best.title,
        hideMagnetParameters: true,
      }),
    )
    expect((await record('request-1'))?.release).toMatchObject({ title: best.title, indexerId: 'prowlarr' })
  })

  it('rejects an unresolvable torrent link and takes the next release [spec: indexing/releases/torrent-link-refused]', async () => {
    const broken = torrentLinkRelease(
      'The.Zone.of.Interest.2023.1080p.WEB-DL.x264.Best',
      200,
      'https://prowlarr.test/broken',
    )
    const next = torrentLinkRelease(
      'The.Zone.of.Interest.2023.1080p.WEB-DL.x264.Next',
      150,
      'https://tracker.test/next',
    )
    const { deps, put, record } = torznabRequest([
      next,
      broken,
      release('The.Zone.of.Interest.2023.1080p.WEB-DL.x264.Missing', { seeders: 400, infoHash: null }),
      { ...broken, id: 'duplicate-link', seeders: 175 },
    ])
    const magnet = 'magnet:?xt=urn:btih:be96ccffc9d0c39130912cd9d1aeb1091cbedd00'
    const fetchSource = vi.fn(async (url: string) =>
      url === broken.downloadUrl
        ? new Response(null, { status: 404 })
        : new Response(null, {
            status: 302,
            headers: { location: magnet },
          }),
    )
    vi.stubGlobal('fetch', fetchSource)
    const logged = vi.spyOn(console, 'info').mockImplementation(() => {})
    await put(requestRecord())

    try {
      expect(await fulfilRequest(deps, env, 'request-1')).toEqual({ kind: 'started', downloadIds: ['download-1'] })
      expect(fetchSource.mock.calls.map(([url]) => url)).toEqual([broken.downloadUrl, next.downloadUrl])
      expect(logged.mock.calls.filter(([line]) => String(line).includes('"event":"request.fulfilment.'))).toEqual([
        [
          JSON.stringify({
            event: 'request.fulfilment.release-rejected',
            requestId: 'request-1',
            title: broken.title,
            reason: 'torrent-link-unresolved',
          }),
        ],
      ])
      expect(startStreamingDownload).toHaveBeenCalledExactlyOnceWith(
        deps,
        env,
        expect.anything(),
        expect.any(String),
        expect.objectContaining({ magnet, title: next.title }),
      )
      expect((await record('request-1'))?.release?.title).toBe(next.title)
    } finally {
      logged.mockRestore()
    }
  })

  it('tells the administrators once that a request needs a release picked by hand', async () => {
    const notifications = await import('./notifications')
    const told = vi.spyOn(notifications, 'notifyRequest').mockResolvedValue()
    const { deps, put } = createDeps({ releases: {} })
    await put(requestRecord())

    expect(await fulfilRequest(deps, env, 'request-1')).toEqual({ kind: 'waiting', message: 'no-release' })
    expect(await fulfilRequest(deps, env, 'request-1', NOW + 2 * DAY)).toEqual({
      kind: 'waiting',
      message: 'no-release',
    })
    expect(told).toHaveBeenCalledTimes(1)
    expect(told).toHaveBeenCalledWith(deps, 'fulfilment-failed', expect.objectContaining({ id: 'request-1' }))
    told.mockRestore()
  })

  it('does not tell the administrators when the request was withdrawn while the search ran', async () => {
    const notifications = await import('./notifications')
    const told = vi.spyOn(notifications, 'notifyRequest').mockResolvedValue()
    const { deps, put, requestsRepo } = createDeps({ releases: {} })
    await put(requestRecord())
    const search = deps.indexerGateways.knaben.search
    deps.indexerGateways.knaben.search = async (config, input) => {
      const row = requestsRepo.store.rows.get('request-1')
      if (row) Object.assign(row, { deletedAt: 1 })
      return search(config, input)
    }

    expect(await fulfilRequest(deps, env, 'request-1')).toEqual({ kind: 'waiting', message: 'no-release' })
    expect(told).not.toHaveBeenCalled()
    told.mockRestore()
  })

  it('a search whose releases all fail the rules records how many it found and why [spec: requests/waiting-says-why]', async () => {
    const { deps, put, record } = createDeps({
      releases: {
        'The Zone of Interest 2023': [
          release('The.Zone.of.Interest.2023.1080p.WEB-DL', { seeders: 0 }),
          release('The.Zone.of.Interest.2023.2160p.WEB-DL', { seeders: 1 }),
          release('The.Zone.of.Interest.2023.CAM', { seeders: 300 }),
        ],
      },
    })
    await put(requestRecord())

    expect(await fulfilRequest(deps, env, 'request-1')).toEqual({ kind: 'waiting', message: 'no-release' })
    expect((await record('request-1'))?.fulfilmentDetail).toEqual({
      found: 3,
      rejections: ['too-few-seeders', 'excluded-word'],
    })
  })

  it('a release fetched through its torrent file link is turned down for the rule it fails [spec: requests/waiting-says-why]', async () => {
    const torrentLink = { infoHash: null, downloadUrl: 'https://indexer.test/download/1.torrent' }
    const { deps, put, record } = createDeps({
      releases: {
        'The Zone of Interest 2023': [
          release('The.Zone.of.Interest.2023.1080p.WEB-DL', { ...torrentLink, seeders: 0 }),
          release('The.Zone.of.Interest.2023.720p.WEB-DL', { ...torrentLink, seeders: 1 }),
          release('The.Zone.of.Interest.2023.1080p.BluRay', { infoHash: null }),
        ],
      },
    })
    await put(requestRecord())

    expect(await fulfilRequest(deps, env, 'request-1')).toEqual({ kind: 'waiting', message: 'no-release' })
    expect((await record('request-1'))?.fulfilmentDetail).toEqual({
      found: 3,
      rejections: ['too-few-seeders', 'no-magnet'],
    })
  })

  it('a request with no acceptable release waits and is searched again after the interval [spec: requests/wait-and-retry]', async () => {
    const found: Record<string, IndexerSearchItem[]> = {}
    const { deps, put, record, searches } = createDeps({ releases: found })
    await put(requestRecord())

    expect(await fulfilRequest(deps, env, 'request-1')).toEqual({ kind: 'waiting', message: 'no-release' })
    expect(await record('request-1')).toMatchObject({
      fulfilment: 'waiting',
      fulfilmentMessage: 'no-release',
      fulfilmentDetail: null,
      lastSearchedAt: NOW,
      nextSearchAt: NOW + DAY,
    })

    await fulfilDueRequests(deps, env, NOW + DAY - 1)
    expect(searches).toHaveLength(1)

    found['The Zone of Interest 2023'] = [release('The.Zone.of.Interest.2023.1080p.WEB-DL.H.264')]
    await fulfilDueRequests(deps, env, NOW + DAY)
    expect(searches).toHaveLength(2)
    expect(await record('request-1')).toMatchObject({ downloadId: 'download-1', fulfilment: null, nextSearchAt: null })
    expect(await fulfilRequest(deps, env, 'request-1')).toEqual({ kind: 'skipped' })
  })

  it('records why nothing started: unreleased, unreachable indexers, no indexer, no download node', async () => {
    const { deps, put, record } = createDeps({ indexers: [indexer('broken')] })
    await put(requestRecord())
    expect(await fulfilRequest(deps, env, 'request-1')).toEqual({ kind: 'failed', message: 'indexers-unreachable' })
    expect((await record('request-1'))?.nextSearchAt).toBe(NOW + 3_600_000)

    const none = createDeps({ indexers: [] })
    await none.put(requestRecord())
    expect(await fulfilRequest(none.deps, env, 'request-1')).toEqual({ kind: 'failed', message: 'no-indexer' })

    const future = createDeps({ releases: { 'Avengers: Doomsday 2027': [release('Avengers.Doomsday.2027.CAM')] } })
    await future.put(requestRecord())
    ;(future.deps.itemCards as ReturnType<typeof memoryItemCards>).put({
      kind: 'movie',
      id: 467244,
      title: 'Avengers: Doomsday',
      releaseYear: '2027',
    })
    expect(await fulfilRequest(future.deps, env, 'request-1')).toEqual({ kind: 'waiting', message: 'not-released' })
    expect((await future.record('request-1'))?.fulfilmentDetail).toBeNull()

    const offline = createDeps({
      releases: { 'The Zone of Interest 2023': [release('The.Zone.of.Interest.2023.1080p.WEB-DL.H.264')] },
    })
    await offline.put(requestRecord())
    vi.mocked(startStreamingDownload).mockRejectedValueOnce(
      new DownloadStreamError('agent-offline', 'No Airtrove downloader is online.'),
    )
    expect(await fulfilRequest(offline.deps, env, 'request-1')).toEqual({ kind: 'failed', message: 'no-downloader' })
    expect(await offline.record('request-1')).toMatchObject({
      fulfilment: 'failed',
      fulfilmentMessage: 'no-downloader',
    })
  })

  it('says that no downloader is set up, and searches again only after the interval [spec: requests/waits-for-downloader]', async () => {
    const t = createDeps({
      releases: { 'The Zone of Interest 2023': [release('The.Zone.of.Interest.2023.1080p.WEB-DL.H.264')] },
    })
    await t.put(requestRecord())
    vi.mocked(startStreamingDownload).mockRejectedValueOnce(new NoDownloaderSetUpError())
    const now = Date.now()

    expect(await fulfilRequest(t.deps, env, 'request-1', now)).toEqual({
      kind: 'failed',
      message: 'downloader-not-set-up',
    })
    const { retryEvery } = DEFAULT_FULFILMENT_RULES.automation
    expect(await t.record('request-1')).toMatchObject({
      fulfilment: 'failed',
      fulfilmentMessage: 'downloader-not-set-up',
      nextSearchAt: now + RETRY_INTERVAL_MS[retryEvery],
    })
  })

  it('queues only the requests held up for want of a downloader once one connects', async () => {
    const { deps, put, record } = createDeps()
    const waiting = { fulfilment: 'failed', nextSearchAt: 9_000_000 } as const
    await put(requestRecord({ id: 'held', ...waiting, fulfilmentMessage: 'downloader-not-set-up' }))
    await put(requestRecord({ id: 'full', ...waiting, fulfilmentMessage: 'storage-full' }))
    const enqueue = vi.fn(async () => undefined)
    deps.requestFulfilmentQueue = { enqueue }

    await resumeRequestsWithoutDownloader(deps, 1_000)

    expect(enqueue).toHaveBeenCalledExactlyOnceWith({ requestId: 'held' })
    expect(await record('held')).toMatchObject({ fulfilment: null, fulfilmentMessage: null, nextSearchAt: 3_601_000 })
    expect(await record('full')).toMatchObject({ fulfilmentMessage: 'storage-full', nextSearchAt: 9_000_000 })
  })

  it('searches peers together and attributes the release to its source', async () => {
    const { deps, put, record, searches, checks } = createDeps({
      indexers: [
        indexer('second', { priority: 2 }),
        indexer('broken', { priority: 1 }),
        indexer('music-only', { priority: 1 }),
        indexer('third', { priority: 3 }),
      ],
      releases: { 'second:The Zone of Interest 2023': [release('The.Zone.of.Interest.2023.1080p.WEB-DL.H.264')] },
    })
    vi.mocked(deps.indexersRepo.listEnabled).mockResolvedValue([
      indexer('broken'),
      indexer('music-only'),
      indexer('second'),
      indexer('third'),
    ])
    await put(requestRecord())
    await fulfilRequest(deps, env, 'request-1')
    expect(searches.map((search) => search.indexer)).toEqual(['broken', 'second', 'third'])
    expect((await record('request-1'))?.release?.indexerId).toBe('second')
    expect(checks.map((check) => [check.indexerId, check.ok, check.resultCount ?? null])).toEqual([
      ['broken', false, null],
      ['second', true, 1],
      ['third', true, 0],
    ])
  })

  it('fetches a season episode by episode as they air [spec: requests/season-airs]', async () => {
    const { deps, put, record, searches } = createDeps({
      releases: {
        'Severance S03E01': [release('Severance.S03E01.1080p.WEB-DL.H.264')],
        'Severance S03E02': [release('Severance.S03E02.1080p.WEB-DL.H.264')],
      },
    })
    await put(requestRecord({ mediaKey: 'tmdb:tv:95396', seasonNumber: 3 }))
    vi.mocked(deps.mediaFilesRepo.listByTitles).mockResolvedValue([{ episodeNumber: 1 }] as never)

    const outcome = await fulfilRequest(deps, env, 'request-1')
    expect(searches.map((search) => search.query)).toEqual(['Severance S03E02'])
    expect(outcome).toEqual({ kind: 'started', downloadIds: ['download-1'] })
    expect(await record('request-1')).toMatchObject({ nextAirDate: '2026-12-11', nextSearchAt: NOW + DAY })

    expect(await fulfilRequest(deps, env, 'request-1', NOW + DAY)).toEqual({ kind: 'skipped' })
    expect(searches).toHaveLength(1)
  })

  it('a season that has not aired waits, and a finished one is fetched as a pack', async () => {
    const { deps, put, record } = createDeps({
      releases: { 'Severance S03': [release('Severance.S03.1080p.WEB-DL.H.264', { size: 12 * GB })] },
    })
    await put(requestRecord({ mediaKey: 'tmdb:tv:95396', seasonNumber: 3 }))
    vi.mocked(deps.mediaProvider.season).mockResolvedValueOnce({
      seasonNumber: 3,
      episodeCount: 2,
      episodes: [
        { episodeNumber: 1, airDate: '2027-01-01' },
        { episodeNumber: 2, airDate: null },
      ],
    } as never)
    expect(await fulfilRequest(deps, env, 'request-1')).toEqual({ kind: 'waiting', message: 'not-aired' })
    expect(await record('request-1')).toMatchObject({ fulfilmentMessage: 'not-aired', nextAirDate: '2027-01-01' })

    vi.mocked(deps.mediaProvider.season).mockResolvedValueOnce({
      seasonNumber: 3,
      episodeCount: 2,
      episodes: [
        { episodeNumber: 1, airDate: '2026-11-01' },
        { episodeNumber: 2, airDate: '2026-11-08' },
      ],
    } as never)
    expect(await fulfilRequest(deps, env, 'request-1')).toEqual({ kind: 'started', downloadIds: ['download-1'] })
    expect((await record('request-1'))?.release?.title).toBe('Severance.S03.1080p.WEB-DL.H.264')
  })

  it('a season request stays open while the season airs and completes once it has ended and is held [spec: requests/season-airs]', async () => {
    const { deps, put, record, libraryCatalog, searches } = createDeps()
    await put(requestRecord({ mediaKey: 'tmdb:tv:95396', seasonNumber: 3 }))
    vi.mocked(deps.mediaFilesRepo.listByTitles).mockResolvedValue([{ episodeNumber: 1 }, { episodeNumber: 2 }] as never)

    expect(await fulfilRequest(deps, env, 'request-1')).toEqual({ kind: 'skipped' })
    expect(await record('request-1')).toMatchObject({
      status: 'approved',
      nextAirDate: '2026-12-11',
      nextSearchAt: NOW + DAY,
    })

    vi.mocked(deps.mediaFilesRepo.listByTitles).mockResolvedValue(
      [1, 2, 3].map((episodeNumber) => ({ episodeNumber })) as never,
    )
    for (const episode of [1, 2, 3]) await libraryCatalog.hold(episodeKey(95396, 3, episode))
    const later = Date.parse('2026-12-12T00:00:00Z')
    expect(await fulfilRequest(deps, env, 'request-1', later)).toEqual({ kind: 'skipped' })
    expect(await record('request-1')).toMatchObject({ status: 'completed', nextAirDate: null })
    expect(searches).toEqual([])
  })

  it('upgrades a completed title up to the ceiling, and never past it [spec: requests/upgrade]', async () => {
    const { deps, put, record, patch, searches } = createDeps({
      releases: {
        'The Zone of Interest 2023': [
          release('The.Zone.of.Interest.2023.2160p.WEB-DL.DV.HDR.H.265', { size: 7 * GB }),
          release('The.Zone.of.Interest.2023.2160p.WEB-DL.H.265', { size: 6 * GB }),
        ],
      },
    })
    await saveFulfilmentRules(deps, {
      ...DEFAULT_FULFILMENT_RULES,
      automation: {
        ...DEFAULT_FULFILMENT_RULES.automation,
        upgrade: true,
        upgradeCeiling: { ...DEFAULT_FULFILMENT_RULES.automation.upgradeCeiling, video: '2160p' },
      },
    })
    await put(
      requestRecord({
        status: 'completed',
        download: {
          id: 'download-old',
          status: 'completed',
          title: 'The.Zone.of.Interest.2023.1080p',
          indexerId: 'knaben',
        },
      }),
    )
    await settleRequestForDownload(deps, { requestId: 'request-1', releaseTitle: null })
    expect((await record('request-1'))?.nextSearchAt).toBe(NOW + DAY)

    await fulfilDueRequests(deps, env, NOW + DAY)
    expect(await record('request-1')).toMatchObject({
      status: 'completed',
      release: { title: 'The.Zone.of.Interest.2023.2160p.WEB-DL.H.265', grade: '2160p' },
      nextSearchAt: null,
    })

    patch('request-1', { nextSearchAt: NOW })
    expect(await fulfilRequest(deps, env, 'request-1')).toEqual({ kind: 'skipped' })
    expect(searches).toHaveLength(1)
    expect((await record('request-1'))?.nextSearchAt).toBeNull()
  })

  it('waits the interval after a download completed before searching again, its files may still be filing', async () => {
    const { deps, put, record, searches } = createDeps()
    const completedAt = NOW - 1000
    await put(
      requestRecord({
        download: { id: 'download-0', status: 'completed', completedAt: new Date(completedAt).toISOString() },
      }),
    )
    expect(await fulfilRequest(deps, env, 'request-1')).toEqual({ kind: 'skipped' })
    expect((await record('request-1'))?.nextSearchAt).toBe(completedAt + DAY)
    expect(searches).toEqual([])
  })

  it('leaves a season alone while its pack downloads, and waits when no episode has a release', async () => {
    const { deps, put } = createDeps()
    await put(
      requestRecord({
        mediaKey: 'tmdb:tv:95396',
        seasonNumber: 3,
        download: { id: 'download-0', status: 'running', title: 'Severance.S03.1080p' },
      }),
    )
    expect(await fulfilRequest(deps, env, 'request-1')).toEqual({ kind: 'skipped' })

    const none = createDeps()
    await none.put(requestRecord({ mediaKey: 'tmdb:tv:95396', seasonNumber: 3 }))
    expect(await fulfilRequest(none.deps, env, 'request-1')).toEqual({ kind: 'waiting', message: 'no-release' })
    expect(await none.record('request-1')).toMatchObject({ fulfilmentMessage: 'no-release', nextSearchAt: NOW + DAY })
  })

  it('looks for no upgrade when none is better than the film held', async () => {
    const { deps, put, record } = createDeps({
      releases: { 'The Zone of Interest 2023': [release('The.Zone.of.Interest.2023.720p.WEB-DL')] },
    })
    await saveFulfilmentRules(deps, {
      ...DEFAULT_FULFILMENT_RULES,
      automation: {
        ...DEFAULT_FULFILMENT_RULES.automation,
        upgrade: true,
        upgradeCeiling: { ...DEFAULT_FULFILMENT_RULES.automation.upgradeCeiling, video: '2160p' },
      },
    })
    await put(
      requestRecord({
        status: 'completed',
        download: { id: 'download-old', status: 'completed', title: 'The.Zone.of.Interest.2023.1080p' },
      }),
    )
    expect(await fulfilRequest(deps, env, 'request-1')).toEqual({ kind: 'skipped' })
    expect((await record('request-1'))?.nextSearchAt).toBe(NOW + DAY)
  })

  it('upgrades an album format up to the music ceiling [spec: requests/upgrade-format]', async () => {
    const ALBUM = 'airmeta:album:mb-b1392450-e666-3926-a536-22c65f834433'
    const { deps, put, record, searches } = createDeps({
      releases: {
        'Joni Mitchell Blue': [
          release('Joni Mitchell - Blue (1971) [FLAC]'),
          release('Joni Mitchell - Blue (1971) [320]'),
        ],
      },
    })
    await saveFulfilmentRules(deps, {
      ...DEFAULT_FULFILMENT_RULES,
      automation: {
        ...DEFAULT_FULFILMENT_RULES.automation,
        upgrade: true,
        upgradeCeiling: { ...DEFAULT_FULFILMENT_RULES.automation.upgradeCeiling, music: 'flac' },
      },
      music: { formats: ['flac', 'mp3-320'], minSeeders: 0 },
    })
    await put(
      requestRecord({
        id: 'album',
        mediaKey: ALBUM,
        status: 'completed',
        download: { id: 'download-old', status: 'completed', title: 'Joni Mitchell - Blue (1971) [MP3]' },
      }),
    )
    await settleRequestForDownload(deps, { requestId: 'album', releaseTitle: null })
    expect((await record('album'))?.nextSearchAt).toBe(NOW + DAY)

    expect((await fulfilRequest(deps, env, 'album')).kind).toBe('started')
    expect(vi.mocked(startStreamingDownload).mock.calls.at(-1)?.[4]).toMatchObject({
      title: 'Joni Mitchell - Blue (1971) [FLAC]',
    })
    expect(searches.map((search) => search.query)).toEqual(['Joni Mitchell Blue'])
  })

  it('upgrades an ebook format up to the ebook ceiling [spec: requests/upgrade-format]', async () => {
    const DUNE = 'airmeta:book:ol-OL893415W'
    const { deps, put, record } = createDeps({
      releases: { 'Dune Frank Herbert': [release('Frank Herbert - Dune.epub'), release('Frank Herbert - Dune.pdf')] },
      heldBookFormats: ['ebook', 'audiobook'],
    })
    await saveFulfilmentRules(deps, {
      ...DEFAULT_FULFILMENT_RULES,
      automation: {
        ...DEFAULT_FULFILMENT_RULES.automation,
        upgrade: true,
        upgradeCeiling: { ...DEFAULT_FULFILMENT_RULES.automation.upgradeCeiling, ebook: 'epub' },
      },
    })
    await put(
      requestRecord({
        id: 'book',
        mediaKey: DUNE,
        status: 'completed',
        download: {
          id: 'download-0',
          status: 'completed',
          completedAt: new Date(NOW - DAY).toISOString(),
          title: 'Frank Herbert - Dune.pdf',
        },
      }),
    )
    await settleRequestForDownload(deps, { requestId: 'book', releaseTitle: null })
    expect((await record('book'))?.nextSearchAt).toBe(NOW + DAY)

    expect((await fulfilRequest(deps, env, 'book')).kind).toBe('started')
    expect(vi.mocked(startStreamingDownload).mock.calls.at(-1)?.[4]).toMatchObject({
      title: 'Frank Herbert - Dune.epub',
      category: 'media:ebook',
    })
  })

  it('never upgrades a song request, whose grade is only its file format', async () => {
    const SONG = 'airmeta:song:mb-11111111-1111-4111-8111-111111111111'
    const { deps, put, record, searches } = createDeps()
    await saveFulfilmentRules(deps, {
      ...DEFAULT_FULFILMENT_RULES,
      automation: { ...DEFAULT_FULFILMENT_RULES.automation, upgrade: true },
    })
    await put(
      requestRecord({
        id: 'song',
        mediaKey: SONG,
        status: 'completed',
        download: {
          id: 'download-0',
          status: 'completed',
          completedAt: new Date(NOW - DAY).toISOString(),
          title: 'Joni Mitchell - Blue.mp3',
        },
      }),
    )
    await settleRequestForDownload(deps, { requestId: 'song', releaseTitle: null })

    expect(await fulfilRequest(deps, env, 'song')).toEqual({ kind: 'skipped' })
    expect(searches).toEqual([])
    expect((await record('song'))?.nextSearchAt).toBeNull()
  })

  it('schedules no audiobook upgrade when the preferred format cannot beat what is held', async () => {
    const DUNE = 'airmeta:book:ol-OL893415W'
    const { deps, put, record, searches } = createDeps({ heldBookFormats: ['ebook', 'audiobook'] })
    await saveFulfilmentRules(deps, {
      ...DEFAULT_FULFILMENT_RULES,
      automation: {
        ...DEFAULT_FULFILMENT_RULES.automation,
        upgrade: true,
        upgradeCeiling: { ...DEFAULT_FULFILMENT_RULES.automation.upgradeCeiling, audiobook: 'mp3' },
      },
      book: { ...DEFAULT_FULFILMENT_RULES.book, audiobookFormat: 'mp3' },
    })
    await put(
      requestRecord({
        id: 'book',
        mediaKey: DUNE,
        status: 'completed',
        download: {
          id: 'download-0',
          status: 'completed',
          completedAt: new Date(NOW - DAY).toISOString(),
          title: 'Frank Herbert - Dune.mp3',
        },
      }),
    )
    await settleRequestForDownload(deps, { requestId: 'book', releaseTitle: null })

    expect(await fulfilRequest(deps, env, 'book')).toEqual({ kind: 'skipped' })
    expect(searches).toEqual([])
    expect((await record('book'))?.nextSearchAt).toBeNull()
  })

  it('searches albums and books by artist or author', async () => {
    const { deps, put, searches } = createDeps({
      releases: {
        'Joni Mitchell Blue': [release('Joni Mitchell - Blue (1971) [FLAC]')],
        'Dune Frank Herbert': [release('Frank Herbert - Dune.epub')],
      },
    })
    await put(requestRecord({ id: 'album', mediaKey: 'airmeta:album:mb-b1392450-e666-3926-a536-22c65f834433' }))
    await put(requestRecord({ id: 'book', mediaKey: 'airmeta:book:ol-OL893415W' }))
    expect((await fulfilRequest(deps, env, 'album')).kind).toBe('started')
    expect((await fulfilRequest(deps, env, 'book')).kind).toBe('started')
    expect(searches.map((search) => search.query)).toEqual(['Joni Mitchell Blue', 'Dune Frank Herbert'])
  })
})

describe('works named in Chinese [spec: requests/other-names]', () => {
  const ALBUM = 'airmeta:album:mb-15c7b543-68e6-3e03-a07d-b5e94752327e'
  const chineseAlbum = (title: string, artist: string, overrides: Record<string, unknown> = {}) => ({
    title,
    artist,
    artists: [{ id: null, name: artist, joinPhrase: '' }],
    aliases: [],
    releaseYear: '2000',
    coverArt: {},
    ...overrides,
  })

  it('finds a Chinese album by the Latin names of its artist and title', async () => {
    const { deps, put, record, searches } = createDeps({
      releases: {
        '孫燕姿 我要的幸福': [release('Nine Inch Nails - Nine Inch Noize (2026) [Flac 24-48]')],
        'Stefanie Sun My Desired Happiness': [
          release('(Album) [20001207] 孫燕姿(Stefanie Sun) - 我要的幸福(My Desired Happiness) [FLAC]'),
        ],
      },
    })
    vi.mocked(deps.musicDetail.album).mockResolvedValue(
      chineseAlbum('我要的幸福', '孫燕姿', {
        names: [{ value: '我要的幸福', locale: null, primary: true }],
        aliases: [{ name: 'My Desired Happiness', locale: 'en', primary: true, type: 'Release group name' }],
        artists: [
          {
            id: null,
            name: '孫燕姿',
            joinPhrase: '',
            names: [
              { value: '孫燕姿', locale: null, primary: true },
              { value: 'Stefanie Sun', locale: 'en', primary: true },
            ],
          },
        ],
      }) as never,
    )
    await put(requestRecord({ id: 'album', mediaKey: ALBUM }))

    expect((await fulfilRequest(deps, env, 'album')).kind).toBe('started')
    expect(searches.map((search) => search.query)).toEqual(['孫燕姿 我要的幸福', 'Stefanie Sun My Desired Happiness'])
    expect((await record('album'))?.release?.title).toContain('My Desired Happiness')
  })

  it('takes a release that writes the album in the other Chinese script', async () => {
    const { deps, put, record, searches } = createDeps({
      releases: { '林俊傑 進階': [release('林俊傑 - 進階 (2020) [FLAC]')] },
    })
    vi.mocked(deps.musicDetail.album).mockResolvedValue(chineseAlbum('进阶', '林俊杰') as never)
    await put(requestRecord({ id: 'album', mediaKey: ALBUM }))

    expect((await fulfilRequest(deps, env, 'album')).kind).toBe('started')
    expect(searches.map((search) => search.query)).toEqual(['林俊杰 进阶', '林俊傑 進階'])
    expect((await record('album'))?.release?.title).toBe('林俊傑 - 進階 (2020) [FLAC]')
  })

  it('finds a Chinese book by the Latin names of its title and author', async () => {
    const { deps, put, record } = createDeps({
      releases: { 'To Live Yu Hua': [release('Yu Hua - To Live.epub')] },
    })
    deps.composedBooks = {
      read: async () =>
        bookWork({
          title: 'Huo zhe',
          localizedTitle: '活着',
          names: [
            { value: '活着', locale: null, primary: true },
            { value: 'To Live', locale: 'en', primary: true },
          ],
          authors: [
            {
              airmetaId: 'ol-OL528199A',
              id: 'OL528199A',
              name: '余华',
              names: [{ value: 'Yu Hua', locale: null, primary: null }],
            },
          ],
        }),
    } as never
    await put(requestRecord({ id: 'book', mediaKey: 'airmeta:book:ol-OL3240289W' }))

    expect((await fulfilRequest(deps, env, 'book')).kind).toBe('started')
    expect((await record('book'))?.release?.title).toBe('Yu Hua - To Live.epub')
  })
})

describe('books got whole [spec: books/requests/get-whole]', () => {
  const DUNE = 'airmeta:book:ol-OL893415W'
  const arrived = (at: number) => ({ id: 'download-0', status: 'completed', completedAt: new Date(at).toISOString() })

  it.each([
    'Frank Herbert - Dune & Dune Messiah [EPUB]',
    'Frank Herbert - Dune, Dune Messiah [EPUB]',
    'Frank Herbert - Dune Trilogy EPUB',
    'Frank Herbert - Dune Messiah EPUB',
    'Frank Herbert - Children of Dune [M4B]',
    'Brian Herbert - Dune [EPUB]',
    'Dune [EPUB]',
  ])('waits when the only result is %s [spec: requests/release-names-the-work]', async (title) => {
    const { deps, put, record } = createDeps({ releases: { 'Dune Frank Herbert': [release(title)] } })
    await put(requestRecord({ mediaKey: DUNE }))
    expect(await fulfilRequest(deps, env, 'request-1')).toEqual({ kind: 'waiting', message: 'no-release' })
    expect(await record('request-1')).toMatchObject({ nextSearchAt: NOW + DAY })
    expect(startStreamingDownload).not.toHaveBeenCalled()
  })

  it('skips a rejected manifest across mirrors but retries a transient failure', async () => {
    const rejected = 'a'.repeat(40)
    const retryable = 'b'.repeat(40)
    const { deps, put, record } = createDeps({
      indexers: [indexer('first'), indexer('second')],
      releases: {
        'first:Dune Frank Herbert': [release('Frank Herbert - Dune.epub', { infoHash: rejected })],
        'second:Dune Frank Herbert': [
          release('Dune (1965) EPUB', { magnetUrl: `magnet:?xt=urn:btih:${rejected}` }),
          release('Frank Herbert - Dune.pdf', { infoHash: retryable }),
        ],
      },
    })
    await put(requestRecord({ id: 'book', mediaKey: DUNE, download: { id: 'failed', status: 'failed' } }))
    vi.mocked(deps.downloadsRepo.listForRequest).mockResolvedValue([
      { status: 'failed', infoHash: retryable, error: 'connection reset' },
      { status: 'failed', infoHash: rejected.toUpperCase(), error: NO_MATCH, updatedAt: RECENT },
    ] as DownloadRecord[])
    await rememberRefusals(deps, 'book')
    await retryRefusedDownload(deps, { downloadId: 'failed', requestId: 'book', error: NO_MATCH })
    expect((await record('book'))?.nextSearchAt).toBe(NOW)
    await fulfilDueRequests(deps, env, NOW)
    expect((await record('book'))?.release).toMatchObject({ title: 'Frank Herbert - Dune.pdf', indexerId: 'second' })
    await retryRefusedDownload(deps, { downloadId: 'failed', requestId: 'book', error: NO_MATCH })
    expect((await record('book'))?.nextSearchAt).toBeNull()
  })

  it('waits when the only release was rejected, even on a manual retry', async () => {
    const rejected = release('Frank Herbert - Dune [M4B]')
    const { deps, put, record } = createDeps({ releases: { 'Dune Frank Herbert': [rejected] } })
    await put(requestRecord({ mediaKey: DUNE, bookFormat: 'audiobook', download: { id: 'bad', status: 'failed' } }))
    vi.mocked(deps.downloadsRepo.listForRequest).mockResolvedValue([
      { status: 'failed', infoHash: rejected.infoHash, error: NO_MATCH, updatedAt: RECENT },
    ] as DownloadRecord[])
    await rememberRefusals(deps)
    await retryFulfilment(deps, env, { userId: 'member', isAdmin: false }, 'request-1')
    expect(await record('request-1')).toMatchObject({ fulfilmentMessage: 'no-release', nextSearchAt: NOW + DAY })
    await fulfilDueRequests(deps, env, NOW + DAY)
    expect(startStreamingDownload).not.toHaveBeenCalled()
  })

  it('gets the ebook when one is found, filed as an ebook', async () => {
    const { deps, put, searches } = createDeps({
      releases: { 'Dune Frank Herbert': [release('Frank Herbert - Dune.epub')] },
    })
    await put(requestRecord({ id: 'book', mediaKey: DUNE }))
    expect((await fulfilRequest(deps, env, 'book')).kind).toBe('started')
    expect(searches.map((search) => search.query)).toEqual(['Dune Frank Herbert'])
    expect(vi.mocked(startStreamingDownload).mock.calls.at(-1)?.[4]).toMatchObject({ category: 'media:ebook' })
  })

  it('gets the audiobook when no ebook is found', async () => {
    const { deps, put, searches } = createDeps({
      releases: { 'Dune Frank Herbert': [release('Frank Herbert - Dune [M4B]')] },
    })
    await put(requestRecord({ id: 'book', mediaKey: DUNE }))
    expect((await fulfilRequest(deps, env, 'book')).kind).toBe('started')
    expect(searches.map((search) => search.query)).toEqual([
      'Dune Frank Herbert',
      'Dune Frank Herbert',
      'Dune Frank Herbert',
    ])
    expect(vi.mocked(startStreamingDownload).mock.calls.at(-1)?.[4]).toMatchObject({
      title: 'Frank Herbert - Dune [M4B]',
      mediaKey: DUNE,
      category: 'media:audiobook',
    })
  })

  it('after the book arrives, looks for the format it lacks and files it as that format', async () => {
    const { deps, put, record } = createDeps({
      releases: { 'Dune Frank Herbert audiobook': [release('Frank Herbert - Dune [M4B]')] },
      heldBookFormats: ['ebook'],
    })
    await put(requestRecord({ id: 'book', mediaKey: DUNE, status: 'completed', download: arrived(NOW - DAY) }))
    await settleRequestForDownload(deps, { requestId: 'book', releaseTitle: null })
    expect((await record('book'))?.nextSearchAt).toBeGreaterThan(NOW)
    expect((await fulfilRequest(deps, env, 'book')).kind).toBe('started')
    expect(vi.mocked(startStreamingDownload).mock.calls.at(-1)?.[4]).toMatchObject({ category: 'media:audiobook' })
  })

  it('stops looking for the missing format a month after the book arrived', async () => {
    const { deps, put, record, searches } = createDeps({
      heldBookFormats: ['ebook'],
    })
    await put(
      requestRecord({
        id: 'book',
        mediaKey: DUNE,
        status: 'completed',
        download: arrived(NOW - MISSING_FORMAT_SEARCH_MS - 1),
        nextSearchAt: NOW,
      }),
    )
    expect(await fulfilRequest(deps, env, 'book')).toEqual({ kind: 'skipped' })
    expect(searches).toEqual([])
    expect((await record('book'))?.nextSearchAt).toBeNull()
  })

  it('looks for nothing more once the library holds both formats', async () => {
    const { deps, put, record } = createDeps({ heldBookFormats: ['ebook', 'audiobook'] })
    await put(requestRecord({ id: 'book', mediaKey: DUNE, status: 'completed', download: arrived(NOW - DAY) }))
    await settleRequestForDownload(deps, { requestId: 'book', releaseTitle: null })
    expect((await record('book'))?.nextSearchAt).toBeNull()
  })

  it('an audiobook asked for on its own searches audiobooks by name and is filed as an audiobook', async () => {
    const { deps, put, searches } = createDeps({
      releases: {
        'Dune Frank Herbert': [release('Frank Herbert - Dune.epub')],
        'Dune Frank Herbert audiobook': [
          release('Frank Herbert - Dune (Audiobook) [MP3]', { seeders: 40 }),
          release('Frank Herbert - Dune [M4B]', { seeders: 3 }),
        ],
      },
    })
    await put(requestRecord({ id: 'audio', mediaKey: DUNE, bookFormat: 'audiobook' }))
    expect((await fulfilRequest(deps, env, 'audio')).kind).toBe('started')
    expect(searches.map((search) => search.query)).toEqual(['Dune Frank Herbert', 'Dune Frank Herbert audiobook'])
    expect(vi.mocked(startStreamingDownload).mock.calls.at(-1)?.[4]).toMatchObject({
      title: 'Frank Herbert - Dune [M4B]',
      category: 'media:audiobook',
    })
  })
})

describe('manual fulfilment and retries', () => {
  it('records an unexpected failure while leaving the request open to retry [spec: requests/fulfilment-failure]', async () => {
    const { deps, put, record } = createDeps()
    await put(requestRecord({ mediaKey: 'airmeta:song:mb-11111111-1111-4111-8111-111111111111' }))
    const error = new Error('The music source could not resolve the requested track.')
    vi.mocked(fulfilSongRequest).mockRejectedValueOnce(error).mockRejectedValueOnce(error)

    for (const now of [NOW, NOW + 300_000]) {
      await expect(fulfilRequest(deps, env, 'request-1', now)).rejects.toBe(error)
      const failed = (await record('request-1'))!
      expect(requestStage(failed)).toBe('failed')
      expect(failed).toMatchObject({ status: 'approved', fulfilmentMessage: 'start-failed', lastSearchedAt: now })
      expect(failed.nextSearchAt).toBeGreaterThan(now)
    }

    vi.mocked(fulfilSongRequest).mockImplementationOnce(async (run) => {
      await run.note({ fulfilment: null, fulfilmentMessage: null, lastSearchedAt: run.now, nextSearchAt: null })
      return { kind: 'started', downloadIds: ['song-download'] }
    })
    expect((await fulfilRequest(deps, env, 'request-1', NOW + 600_000)).kind).toBe('started')
    expect(await record('request-1')).toMatchObject({ fulfilment: null, fulfilmentMessage: null })
  })

  it('replaces an old waiting reason when a scheduled attempt fails', async () => {
    const { deps, put, record } = createDeps()
    await put(
      requestRecord({
        mediaKey: 'airmeta:song:mb-11111111-1111-4111-8111-111111111111',
        fulfilment: 'waiting',
        fulfilmentMessage: 'no-release',
        nextSearchAt: NOW,
      }),
    )
    vi.mocked(fulfilSongRequest).mockRejectedValueOnce(new Error('Source unavailable.'))

    await fulfilDueRequests(deps, env, NOW)

    expect(await record('request-1')).toMatchObject({ fulfilment: 'failed', fulfilmentMessage: 'start-failed' })
  })

  it('preserves the waiting reason when a scheduled attempt hits the metadata cooldown', async () => {
    const { deps, put, record } = createDeps()
    await put(
      requestRecord({
        mediaKey: 'airmeta:song:mb-11111111-1111-4111-8111-111111111111',
        fulfilment: 'waiting',
        fulfilmentMessage: 'no-release',
        nextSearchAt: NOW,
      }),
    )
    vi.mocked(fulfilSongRequest).mockRejectedValueOnce(new MetadataBusyError(60))

    await fulfilDueRequests(deps, env, NOW)

    const waiting = (await record('request-1'))!
    expect(waiting).toMatchObject({ fulfilment: 'waiting', fulfilmentMessage: 'no-release' })
    expect(waiting.nextSearchAt).toBeGreaterThan(NOW)
  })

  it('leaves metadata cooldowns and newer request state alone', async () => {
    const { deps, put, record, requestsRepo } = createDeps()
    await put(requestRecord({ mediaKey: 'airmeta:song:mb-11111111-1111-4111-8111-111111111111' }))
    vi.mocked(fulfilSongRequest).mockRejectedValueOnce(new MetadataBusyError(60))
    await expect(fulfilRequest(deps, env, 'request-1')).rejects.toBeInstanceOf(MetadataBusyError)
    expect(await record('request-1')).toMatchObject({ fulfilment: null, fulfilmentMessage: null })

    vi.mocked(fulfilSongRequest).mockImplementationOnce(async () => {
      await requestsRepo.transition('request-1', 'approved', { status: 'completed' }, NOW + 1)
      throw new Error('The earlier attempt failed.')
    })
    await expect(fulfilRequest(deps, env, 'request-1')).rejects.toThrow('The earlier attempt failed.')
    expect(await record('request-1')).toMatchObject({ status: 'completed', fulfilment: null, fulfilmentMessage: null })
  })

  it('searches again now when the requester retries a waiting request', async () => {
    const { deps, put, searches } = createDeps()
    await put(requestRecord({ fulfilment: 'waiting', fulfilmentMessage: 'no-release', nextSearchAt: NOW + DAY }))
    await retryFulfilment(deps, env, { userId: 'member', isAdmin: false }, 'request-1')
    expect(searches).toHaveLength(1)
    await expect(retryFulfilment(deps, env, { userId: 'stranger', isAdmin: false }, 'request-1')).rejects.toThrow(
      'not found',
    )
  })

  it('searches a waiting request now when an admin approves it again', async () => {
    const admin = { userId: 'admin', isAdmin: true }
    const { deps, put, searches } = createDeps()
    await put(requestRecord({ fulfilment: 'waiting', fulfilmentMessage: 'no-release', nextSearchAt: NOW + DAY }))
    await approveAndFulfil(deps, env, admin, 'request-1')
    expect(searches).toHaveLength(1)

    await put(requestRecord({ id: 'busy', download: { id: 'active', status: 'downloading' } }))
    expect((await approveAndFulfil(deps, env, admin, 'busy')).id).toBe('busy')
    expect(searches).toHaveLength(1)
  })

  it('passes over a file release whose upload was refused, and takes another [spec: indexing/releases/http-release]', async () => {
    const ALBUM = 'airmeta:album:mb-b1392450-e666-3926-a536-22c65f834433'
    const file = (id: string) =>
      release('Joni Mitchell - Blue [FLAC]', {
        id,
        protocol: 'http',
        downloadUrl: `https://index.test/dl/${id}`,
        seeders: null,
        infoHash: null,
      })
    const { deps, put, downloads } = createDeps({
      releases: { 'Joni Mitchell Blue': [file('refused'), file('fresh')] },
    })
    await put(requestRecord({ mediaKey: ALBUM, download: { id: 'failed', status: 'failed' } }))
    Object.assign(downloads[0]!, { error: NO_MATCH, infoHash: null, resourceRef: 'http-release:refused' })
    await rememberRefusals(deps)

    expect(await fulfilRequest(deps, env, 'request-1')).toMatchObject({ kind: 'started' })
    expect(vi.mocked(startStreamingDownload).mock.lastCall?.[4]).toMatchObject({
      http: { url: 'https://index.test/dl/fresh', releaseId: 'fresh' },
      mediaKey: ALBUM,
      title: 'Joni Mitchell - Blue [FLAC]',
    })
    expect(vi.mocked(startStreamingDownload).mock.lastCall?.[4]).not.toHaveProperty('magnet')
  })

  it('passes over a file release its source refused, and takes another [spec: indexing/releases/http-release-refused]', async () => {
    const ALBUM = 'airmeta:album:mb-b1392450-e666-3926-a536-22c65f834433'
    const refused = 'download: http source returned 409 Conflict: 此曲在当前地区不可用。'
    const file = (id: string) =>
      release('Joni Mitchell - Blue [FLAC]', {
        id,
        protocol: 'http',
        downloadUrl: `https://index.test/dl/${id}`,
        seeders: null,
        infoHash: null,
      })
    const { deps, put, record, downloads } = createDeps({
      releases: { 'Joni Mitchell Blue': [file('refused'), file('fresh')] },
    })
    await put(requestRecord({ mediaKey: ALBUM, download: { id: 'failed', status: 'failed' } }))
    Object.assign(downloads[0]!, { error: refused, infoHash: null, resourceRef: 'http-release:refused' })
    await rememberRefusals(deps)

    await retryRefusedDownload(deps, { downloadId: 'failed', requestId: 'request-1', error: refused })
    expect((await record('request-1'))?.nextSearchAt).toBe(NOW)
    expect(await fulfilRequest(deps, env, 'request-1')).toMatchObject({ kind: 'started' })
    expect(vi.mocked(startStreamingDownload).mock.lastCall?.[4]).toMatchObject({
      http: { url: 'https://index.test/dl/fresh', releaseId: 'fresh' },
    })
  })

  it.each([
    'download: http source returned 502 Bad Gateway: 索引器暂时无法响应',
    'download: http source returned 410 Gone: 链接已失效',
    'download: http source returned 503 Service Unavailable',
  ])('schedules a later search when a file release failed for a passing reason [spec: indexing/releases/http-release-passing-failure]: %s', async (error) => {
    const { deps, put, record } = createDeps()
    await put(requestRecord({ download: { id: 'failed', status: 'failed' } }))
    await retryRefusedDownload(deps, { downloadId: 'failed', requestId: 'request-1', error })
    expect((await record('request-1'))?.nextSearchAt).toBe(NOW + DAY)
  })

  it('honours the source Retry-After when a rate-limited release schedules a later search [spec: indexing/releases/http-release-passing-failure]', async () => {
    const { deps, put, record } = createDeps()
    await put(requestRecord({ download: { id: 'failed', status: 'failed' } }))
    const error = 'download: http source returned 503 Service Unavailable: 请求过于频繁，请稍后再试。 (retry after 60s)'
    await retryRefusedDownload(deps, { downloadId: 'failed', requestId: 'request-1', error })
    expect((await record('request-1'))?.nextSearchAt).toBe(NOW + 60_000)
  })

  it('schedules a later search when an http release stream broke mid-body [spec: indexing/releases/http-release-passing-failure]', async () => {
    const { deps, put, record, downloads } = createDeps()
    await put(requestRecord({ download: { id: 'failed', status: 'failed' } }))
    Object.assign(downloads[0]!, { resourceRef: 'http-release:failed' })
    const error = 'download: stream error: stream ID 1; INTERNAL_ERROR'
    await retryRefusedDownload(deps, { downloadId: 'failed', requestId: 'request-1', error })
    expect((await record('request-1'))?.nextSearchAt).toBe(NOW + DAY)
  })

  it('schedules a later search when the http GET itself failed [spec: indexing/releases/http-release-passing-failure]', async () => {
    const { deps, put, record, downloads } = createDeps()
    await put(requestRecord({ download: { id: 'failed', status: 'failed' } }))
    Object.assign(downloads[0]!, { resourceRef: 'http-release:failed' })
    const error = 'download: Get "https://index.test/dl/x": connection reset'
    await retryRefusedDownload(deps, { downloadId: 'failed', requestId: 'request-1', error })
    expect((await record('request-1'))?.nextSearchAt).toBe(NOW + DAY)
  })

  it('leaves a torrent download that broke to a hand, unchanged [spec: indexing/releases/http-release-passing-failure]', async () => {
    const { deps, put, record, downloads } = createDeps()
    await put(requestRecord({ download: { id: 'failed', status: 'failed' } }))
    Object.assign(downloads[0]!, { resourceRef: 'torrent-ref:failed' })
    const error = 'download: connection reset'
    await retryRefusedDownload(deps, { downloadId: 'failed', requestId: 'request-1', error })
    expect((await record('request-1'))?.nextSearchAt).toBeNull()
  })
})

describe('a film or series release whose files were refused [spec: indexing/releases/refused-video-release-passed-over]', () => {
  const hashOf = (item: IndexerSearchItem) => item.infoHash as string
  const refuse = (downloads: ReturnType<typeof createDeps>['downloads'], refused: IndexerSearchItem, at = NOW - DAY) =>
    Object.assign(downloads[0]!, {
      error: NO_MATCH,
      updatedAt: new Date(at).toISOString(),
      infoHash: hashOf(refused).toUpperCase(),
      resourceRef: `magnet:?xt=urn:btih:${hashOf(refused)}`,
      spec: { title: refused.title, uri: `magnet:?xt=urn:btih:${hashOf(refused).toUpperCase()}&dn=refused` },
    })
  const picked = () => vi.mocked(startStreamingDownload).mock.lastCall?.[4]
  const season3 = (deps: ReturnType<typeof createDeps>['deps']) =>
    vi.mocked(deps.mediaProvider.season).mockResolvedValue({
      seasonNumber: 3,
      episodeCount: 2,
      episodes: [
        { episodeNumber: 1, airDate: '2026-11-01' },
        { episodeNumber: 2, airDate: '2026-11-08' },
      ],
    } as never)

  it('takes another copy for a film whose files were refused', async () => {
    const refused = release('The.Zone.of.Interest.2023.1080p.WEB-DL.H.264-WRONG', { seeders: 500 })
    const fresh = release('The.Zone.of.Interest.2023.1080p.WEB-DL.H.264-RIGHT', { seeders: 20 })
    const { deps, put, record, downloads } = createDeps({ releases: { 'The Zone of Interest 2023': [refused, fresh] } })
    await put(requestRecord({ download: { id: 'failed', status: 'failed' } }))
    refuse(downloads, refused)
    await rememberRefusals(deps)

    await retryRefusedDownload(deps, { downloadId: 'failed', requestId: 'request-1', error: NO_MATCH })
    expect((await record('request-1'))?.nextSearchAt).toBe(NOW)
    expect(await fulfilRequest(deps, env, 'request-1')).toMatchObject({ kind: 'started' })
    expect(picked()).toMatchObject({ magnet: expect.stringContaining(hashOf(fresh)) })
  })

  it('takes a refused release again once its refusal is a week old [spec: indexing/releases/refusal-expires]', async () => {
    const refused = release('The.Zone.of.Interest.2023.1080p.WEB-DL.H.264-RARBG', { seeders: 500 })
    const { deps, put, downloads } = createDeps({ releases: { 'The Zone of Interest 2023': [refused] } })
    await put(requestRecord({ download: { id: 'failed', status: 'failed' } }))
    refuse(downloads, refused, NOW - 7 * DAY)
    await rememberRefusals(deps)

    expect(await fulfilRequest(deps, env, 'request-1')).toMatchObject({ kind: 'started' })
    expect(picked()).toMatchObject({ magnet: expect.stringContaining(hashOf(refused)) })
  })

  it('takes another pack for a series whose files were refused', async () => {
    const refused = release('Severance.S03.1080p.WEB-DL.H.264-WRONG', { size: 12 * GB, seeders: 500 })
    const fresh = release('Severance.S03.1080p.WEB-DL.H.264-RIGHT', { size: 12 * GB, seeders: 20 })
    const { deps, put, downloads } = createDeps({ releases: { 'Severance S03': [refused, fresh] } })
    await put(
      requestRecord({ mediaKey: 'tmdb:tv:95396', seasonNumber: 3, download: { id: 'failed', status: 'failed' } }),
    )
    refuse(downloads, refused)
    await rememberRefusals(deps)
    season3(deps)

    expect(await fulfilRequest(deps, env, 'request-1')).toMatchObject({ kind: 'started' })
    expect(picked()).toMatchObject({ title: fresh.title })
  })

  it.each([
    [
      'a film',
      {},
      'The Zone of Interest 2023',
      'The.Zone.of.Interest.2023.1080p.WEB-DL.H.264-WRONG',
      4 * GB,
      { kind: 'waiting', message: 'no-release' },
    ],
    [
      'a series',
      { mediaKey: 'tmdb:tv:95396', seasonNumber: 3 },
      'Severance S03',
      'Severance.S03.1080p.WEB-DL.H.264-WRONG',
      12 * GB,
      { kind: 'skipped' },
    ],
  ] as const)('waits for its next search when %s has no other acceptable release', async (_, spec, query, title, size, outcome) => {
    const refused = release(title, { size, seeders: 500 })
    const { deps, put, record, downloads } = createDeps({ releases: { [query]: [refused] } })
    await put(requestRecord({ ...spec, download: { id: 'failed', status: 'failed' } }))
    refuse(downloads, refused)
    await rememberRefusals(deps)
    season3(deps)

    expect(await fulfilRequest(deps, env, 'request-1')).toEqual(outcome)
    expect(startStreamingDownload).not.toHaveBeenCalled()
    expect((await record('request-1'))?.nextSearchAt).toBe(NOW + DAY)
  })
})

describe('a film’s release known as a fake [spec: indexing/releases/fake-release-passed-over]', () => {
  const FILM = 'tmdb:movie:467244'
  const FAKE = { requestId: null, reason: 'far-shorter-than-film', expiresAt: null } as const
  const minutes = { fileMinutes: 24, filmMinutes: 105 }

  it('is passed over by a request that never tried it, however long ago it was refused', async () => {
    const fake = release('The.Zone.of.Interest.2023.1080p.WEB-DL.H.264-FAKE', { seeders: 500 })
    const real = release('The.Zone.of.Interest.2023.1080p.WEB-DL.H.264-REAL', { seeders: 20 })
    const { deps, put } = createDeps({ releases: { 'The Zone of Interest 2023': [fake, real] } })
    await put(requestRecord({ mediaKey: FILM }))
    const releaseKey = fake.infoHash as string
    await deps.releaseRefusalsRepo.record({ ...FAKE, releaseKey, mediaKey: FILM, fake: minutes })

    expect(await fulfilRequest(deps, env, 'request-1', NOW + 365 * DAY)).toMatchObject({ kind: 'started' })
    expect(vi.mocked(startStreamingDownload).mock.lastCall?.[4]).toMatchObject({ title: real.title })
  })

  it('may still be taken for another film', async () => {
    const only = release('The.Zone.of.Interest.2023.1080p.WEB-DL.H.264-ONLY', { seeders: 500 })
    const { deps, put } = createDeps({ releases: { 'The Zone of Interest 2023': [only] } })
    await put(requestRecord({ mediaKey: FILM }))
    const releaseKey = only.infoHash as string
    await deps.releaseRefusalsRepo.record({ ...FAKE, releaseKey, mediaKey: 'tmdb:movie:1', fake: minutes })
    expect(await fulfilRequest(deps, env, 'request-1')).toMatchObject({ kind: 'started' })
  })
})

describe('a torrent that stalled [spec: indexing/releases/stalled-release-passed-over]', () => {
  const STALLED = 'download: torrent stalled: no metadata within 1h0m0s'
  const hashOf = (item: IndexerSearchItem) => item.infoHash as string
  const failWith = (
    downloads: ReturnType<typeof createDeps>['downloads'],
    stalled: IndexerSearchItem,
    error: string,
    recorded: boolean,
  ) =>
    Object.assign(downloads[0]!, {
      error,
      infoHash: recorded ? hashOf(stalled) : null,
      resourceRef: `magnet:?xt=urn:btih:${hashOf(stalled)}`,
      spec: { title: stalled.title, uri: `magnet:?xt=urn:btih:${hashOf(stalled).toUpperCase()}&dn=stalled` },
    })
  const picked = () => vi.mocked(startStreamingDownload).mock.lastCall?.[4]

  it.each([
    ['with no infoHash recorded', false],
    ['with its infoHash recorded', true],
  ])('takes another copy for a film whose torrent stalled, %s', async (_, recorded) => {
    const stalled = release('The.Zone.of.Interest.2023.1080p.WEB-DL.H.264-DEAD', { seeders: 500 })
    const fresh = release('The.Zone.of.Interest.2023.1080p.WEB-DL.H.264-LIVE', { seeders: 20 })
    const { deps, put, record, downloads } = createDeps({ releases: { 'The Zone of Interest 2023': [stalled, fresh] } })
    await put(requestRecord({ download: { id: 'failed', status: 'failed' } }))
    failWith(downloads, stalled, STALLED, recorded)
    await rememberRefusals(deps)

    await retryRefusedDownload(deps, { downloadId: 'failed', requestId: 'request-1', error: STALLED })
    expect((await record('request-1'))?.nextSearchAt).toBe(NOW)
    expect(await fulfilRequest(deps, env, 'request-1')).toMatchObject({ kind: 'started' })
    expect(picked()).toMatchObject({ magnet: expect.stringContaining(hashOf(fresh)) })
  })

  it('takes another pack for a series whose torrent stopped receiving bytes', async () => {
    const stalled = release('Severance.S03.1080p.WEB-DL.H.264-DEAD', { size: 12 * GB, seeders: 500 })
    const fresh = release('Severance.S03.1080p.WEB-DL.H.264-LIVE', { size: 12 * GB, seeders: 20 })
    const { deps, put, downloads } = createDeps({ releases: { 'Severance S03': [stalled, fresh] } })
    await put(
      requestRecord({ mediaKey: 'tmdb:tv:95396', seasonNumber: 3, download: { id: 'failed', status: 'failed' } }),
    )
    failWith(downloads, stalled, 'download: torrent stalled: no new bytes for 6h0m0s', true)
    await rememberRefusals(deps)
    vi.mocked(deps.mediaProvider.season).mockResolvedValueOnce({
      seasonNumber: 3,
      episodeCount: 2,
      episodes: [
        { episodeNumber: 1, airDate: '2026-11-01' },
        { episodeNumber: 2, airDate: '2026-11-08' },
      ],
    } as never)

    expect(await fulfilRequest(deps, env, 'request-1')).toMatchObject({ kind: 'started' })
    expect(picked()).toMatchObject({ title: fresh.title })
  })

  it('takes another copy for an album whose torrent stalled', async () => {
    const ALBUM = 'airmeta:album:mb-b1392450-e666-3926-a536-22c65f834433'
    const stalled = release('Joni Mitchell - Blue (1971) [FLAC]', { seeders: 500 })
    const fresh = release('Joni Mitchell - Blue (1971) [FLAC] WEB', { seeders: 20 })
    const { deps, put, downloads } = createDeps({ releases: { 'Joni Mitchell Blue': [stalled, fresh] } })
    await put(requestRecord({ mediaKey: ALBUM, download: { id: 'failed', status: 'failed' } }))
    failWith(downloads, stalled, STALLED, false)
    await rememberRefusals(deps)

    expect(await fulfilRequest(deps, env, 'request-1')).toMatchObject({ kind: 'started' })
    expect(picked()).toMatchObject({ magnet: expect.stringContaining(hashOf(fresh)) })
  })

  it('still takes the same copy for a film whose torrent failed for another reason', async () => {
    const broken = release('The.Zone.of.Interest.2023.1080p.WEB-DL.H.264-DEAD', { seeders: 500 })
    const other = release('The.Zone.of.Interest.2023.1080p.WEB-DL.H.264-LIVE', { seeders: 20 })
    const { deps, put, record, downloads } = createDeps({ releases: { 'The Zone of Interest 2023': [broken, other] } })
    await put(requestRecord({ download: { id: 'failed', status: 'failed' } }))
    const error = 'download: verify kept data: disk full'
    failWith(downloads, broken, error, true)
    await rememberRefusals(deps)

    await retryRefusedDownload(deps, { downloadId: 'failed', requestId: 'request-1', error })
    expect((await record('request-1'))?.nextSearchAt).toBeNull()
    expect(await fulfilRequest(deps, env, 'request-1')).toMatchObject({ kind: 'started' })
    expect(picked()).toMatchObject({ magnet: expect.stringContaining(hashOf(broken)) })
  })
})

describe('indexer activity [spec: indexing/indexers/indexer-activity]', () => {
  it('keeps each probe and search, and marks a failing indexer since it started failing', async () => {
    const { deps, checks } = createDeps({ indexers: [indexer('knaben'), indexer('broken')] })
    await probeEnabledIndexers(deps, NOW)
    vi.setSystemTime(NOW + 1_800_000)
    await probeEnabledIndexers(deps, NOW + 1_800_000)
    expect(checks.filter((check) => check.kind === 'probe')).toHaveLength(4)
    expect(deps.indexerChecksRepo?.deleteBefore).toHaveBeenCalledWith(NOW + 1_800_000 - 8 * DAY)

    const activity = await listIndexerActivity(deps, NOW + 1_800_000)
    const healthy = activity.find((item) => item.indexerId === 'knaben')
    const failing = activity.find((item) => item.indexerId === 'broken')
    expect(healthy).toMatchObject({ failingSince: null, requestsFoundThisWeek: 3 })
    expect(healthy?.checks).toHaveLength(2)
    expect(failing).toMatchObject({ failingSince: new Date(NOW).toISOString(), averageLatencyMs: null })
    expect(failing?.checks.every((check) => !check.ok)).toBe(true)
  })

  it('reports no indexer for the kind', async () => {
    const { deps, put } = createDeps({ indexers: [indexer('music-only')] })
    await put(requestRecord({ id: 'film', mediaKey: 'tmdb:movie:603' }))
    expect(await fulfilRequest(deps, env, 'film')).toEqual({ kind: 'failed', message: 'no-indexer' })
    expect(new IndexerNotConfiguredError()).toBeInstanceOf(Error)
  })
})

describe('music requests fetched song by song [spec: music/get/albums/album-song-by-song]', () => {
  const ALBUM = 'airmeta:album:mb-b1392450-e666-3926-a536-22c65f834433'

  it('continues song by song when part of the album is still held', async () => {
    const { deps, put, searches } = createDeps()
    await put(requestRecord({ mediaKey: ALBUM, download: { id: 'past', status: 'completed' } }))
    const held = [{ songKey: 'airmeta:song:mb-11111111-1111-4111-8111-111111111111' }]
    vi.mocked(deps.musicLibraryRepo.listTracks).mockResolvedValue(held as never)
    await fulfilRequest(deps, env, 'request-1')
    expect(fulfilAlbumSongBySong).toHaveBeenCalledOnce()
    expect(searches).toEqual([])
  })

  it('completes the album when every song is held though an unnumbered track of an old edition has no file [spec: music/get/albums/album-song-held-by-any-id]', async () => {
    vi.mocked(fulfilAlbumSongBySong).mockImplementationOnce(async (run) => {
      expect(await run.completeIfHeld()).toBe(false)
      expect(await run.complete()).toBe(true)
      expect(await run.complete()).toBe(false)
      return { kind: 'skipped' }
    })
    const { deps, put, record } = createDeps({ releases: {} })
    await put(requestRecord({ mediaKey: ALBUM }))
    await fulfilRequest(deps, env, 'request-1')
    expect(await record('request-1')).toMatchObject({ status: 'completed', fulfilment: null, fulfilmentMessage: null })
  })

  it('fetches an album no indexer lists whole song by song, after searching for the album', async () => {
    vi.mocked(fulfilAlbumSongBySong).mockResolvedValueOnce({ kind: 'started', downloadIds: ['song-1'] })
    const { deps, put, searches } = createDeps({ releases: {} })
    await put(requestRecord({ mediaKey: ALBUM }))

    expect(await fulfilRequest(deps, env, 'request-1')).toEqual({ kind: 'started', downloadIds: ['song-1'] })
    expect(searches.map(({ query }) => query)).toContain('Joni Mitchell Blue')
  })

  it('tells an album request there is no music indexer instead of fetching it another way', async () => {
    const { deps, put } = createDeps({ indexers: [indexer('video-only')] })
    await put(requestRecord({ mediaKey: ALBUM }))
    expect(await fulfilRequest(deps, env, 'request-1')).toEqual({ kind: 'failed', message: 'no-indexer' })
    expect(fulfilAlbumSongBySong).not.toHaveBeenCalled()
  })
})

describe('an album never taken from one of its songs [spec: music/get/albums/album-not-taken-from-one-song]', () => {
  const ALBUM = 'airmeta:album:mb-b1392450-e666-3926-a536-22c65f834433'

  it('passes over the release of its title song and fetches the album song by song', async () => {
    vi.mocked(fulfilAlbumSongBySong).mockResolvedValueOnce({ kind: 'started', downloadIds: ['song-1'] })
    const titleSong = release('Joni Mitchell - Blue [FLAC]', {
      id: 'airindex-blue',
      protocol: 'http',
      downloadUrl: 'https://index.test/dl/blue',
      seeders: null,
      infoHash: null,
      track: 'Blue',
    })
    const { deps, put } = createDeps({ releases: { 'Joni Mitchell Blue': [titleSong] } })
    await put(requestRecord({ mediaKey: ALBUM }))

    expect(await fulfilRequest(deps, env, 'request-1')).toEqual({ kind: 'started', downloadIds: ['song-1'] })
    expect(startStreamingDownload).not.toHaveBeenCalled()
    expect(fulfilAlbumSongBySong).toHaveBeenCalled()
  })
})

describe('song requests through the indexers [spec: music/get/songs/song-from-indexers]', () => {
  it('starts the file release an indexer lists for the song, filed as its track on its AirMeta album', async () => {
    const SONG = 'airmeta:song:mb-11111111-1111-4111-8111-111111111111'
    const ALBUM = 'airmeta:album:mb-33333333-3333-4333-8333-333333333333'
    const song = release('Radiohead - Paranoid Android [FLAC]', {
      id: 'airindex-1',
      protocol: 'http',
      downloadUrl: 'https://index.test/dl/token',
      seeders: null,
      infoHash: null,
    })
    const { deps, put } = createDeps({ releases: { 'Radiohead Paranoid Android': [song] } })
    Object.assign(deps.musicDetail, {
      recording: vi.fn(async () => ({
        title: 'Paranoid Android',
        artists: [{ id: null, name: 'Radiohead', joinPhrase: '' }],
        durationMs: 383_500,
        album: { mediaKey: ALBUM, title: 'OK Computer' },
      })),
    })
    const actual = await vi.importActual<typeof import('./music-fulfilment')>('./music-fulfilment')
    vi.mocked(fulfilSongRequest).mockImplementationOnce(actual.fulfilSongRequest)
    await put(requestRecord({ mediaKey: SONG, title: 'Paranoid Android' }))

    expect(await fulfilRequest(deps, env, 'request-1')).toEqual({ kind: 'started', downloadIds: ['download-1'] })
    expect(vi.mocked(startStreamingDownload).mock.lastCall?.[4]).toEqual({
      http: { url: 'https://index.test/dl/token', releaseId: 'airindex-1' },
      title: 'Radiohead - Paranoid Android [FLAC]',
      mediaKey: ALBUM,
      songKey: SONG,
      requestId: 'request-1',
      forUserId: 'member',
      indexerId: 'knaben',
    })
  })
})

describe('a completed request whose files are gone [spec: requests/reopens-without-file]', () => {
  const BOOK = 'airmeta:book:ol-OL893415W'

  it('reopens a whole book when its only file was on the audiobook item', async () => {
    const { deps, put, record, libraryCatalog } = createDeps()
    await put(requestRecord({ mediaKey: BOOK, status: 'completed' }))
    const itemId = await libraryCatalog.put(bookKey(BOOK, 'audiobook')!)
    await reopenRequestOfRemovedFile(deps, { itemId })
    expect(await record('request-1')).toMatchObject({ status: 'approved', nextSearchAt: NOW })
  })

  it('keeps the ebook available and schedules its missing audiobook within the search window', async () => {
    const { deps, put, record, libraryCatalog } = createDeps({ heldBookFormats: ['ebook'] })
    await put(
      requestRecord({
        mediaKey: BOOK,
        status: 'completed',
        download: { id: 'old', status: 'completed', completedAt: new Date(NOW - DAY).toISOString() },
      }),
    )
    const itemId = await libraryCatalog.put(bookKey(BOOK, 'audiobook')!)
    await reopenRequestOfRemovedFile(deps, { itemId })
    expect(await record('request-1')).toMatchObject({ status: 'completed', nextSearchAt: NOW + DAY })
  })

  it('reopens the album for a removed track and searches for a full release when no tracks remain', async () => {
    const group = 'b1392450-e666-3926-a536-22c65f834433'
    const { deps, put, record, libraryCatalog } = createDeps({
      releases: { 'Joni Mitchell Blue': [release('Joni Mitchell - Blue [FLAC]')] },
    })
    await put(
      requestRecord({
        mediaKey: `airmeta:album:mb-${group}`,
        status: 'completed',
        download: { id: 'old', status: 'completed', completedAt: new Date(NOW - DAY).toISOString() },
      }),
    )
    const [, track] = await libraryCatalog.describe({
      collection: 'music',
      items: [
        { key: albumKey(`mb-${group}`), card: { title: 'Blue' } },
        {
          key: { type: 'Audio', provider: PROVIDERS.airmetaAlbumTrack, externalId: `mb-${group}/1/1` },
          card: { title: 'All I Want' },
        },
      ],
    })
    await reopenRequestOfRemovedFile(deps, { itemId: track as string })
    expect(await record('request-1')).toMatchObject({ status: 'approved', nextSearchAt: NOW })
    await fulfilDueRequests(deps, env, NOW)
    expect((await record('request-1'))?.release?.title).toBe('Joni Mitchell - Blue [FLAC]')
  })

  it('reopens it when nothing it was completed by is held any more', async () => {
    const { deps, put, record, requestsRepo } = createDeps()
    await put(requestRecord({ status: 'completed' }))
    const itemId = requestsRepo.store.rows.get('request-1')?.itemId as string

    await reopenRequestOfRemovedFile(deps, { itemId })
    expect(await record('request-1')).toMatchObject({
      status: 'approved',
      fulfilment: null,
      lastSearchedAt: null,
      nextSearchAt: NOW,
    })
  })

  it('leaves it completed while the library still holds it', async () => {
    const { deps, put, record, requestsRepo, libraryCatalog } = createDeps()
    await put(requestRecord({ id: 'request-2', status: 'completed' }))
    const itemId = requestsRepo.store.rows.get('request-2')?.itemId as string
    await libraryCatalog.hold({ type: 'Movie', provider: 'tmdb-movie', externalId: '467244' })

    await reopenRequestOfRemovedFile(deps, { itemId })
    expect(await record('request-2')).toMatchObject({ status: 'completed' })
  })

  it('keeps a completed book completed while its other format is still held', async () => {
    const { deps, put, record, requestsRepo } = createDeps({ heldBookFormats: ['audiobook'] })
    await put(requestRecord({ id: 'request-3', mediaKey: BOOK, title: 'The Three-Body Problem', status: 'completed' }))
    const itemId = requestsRepo.store.rows.get('request-3')?.itemId as string

    await reopenRequestOfRemovedFile(deps, { itemId })
    expect(await record('request-3')).toMatchObject({ status: 'completed' })
  })
})

describe('a request for a book catalogued only under a legacy external id', () => {
  const CANONICAL_ID = '01a27b62-2861-7b2e-8a1a-56b8e800b5bc'
  const CANONICAL_KEY = `airmeta:book:${CANONICAL_ID}`

  async function legacySetup(
    options: {
      key?: { type: 'Book' | 'AudioBook'; provider: string; externalId: string }
      releases?: Record<string, IndexerSearchItem[]>
      work?: ReturnType<typeof bookWork>
    } = {},
  ) {
    const ctx = createDeps({ releases: options.releases })
    const key = options.key ?? { type: 'Book' as const, provider: 'douban-book', externalId: '35947257' }
    const itemId = await ctx.libraryCatalog.put(key, { title: '乡村教师' })
    const row = await ctx.requestsRepo.store.create({
      id: 'legacy-req',
      requestedByUserId: 'member',
      itemId,
      createdAt: 10,
      status: 'approved',
      subscriptionId: null,
    })
    expect(row).not.toBeNull()
    ctx.deps.events = { publish: vi.fn(async () => undefined) } as never
    ctx.deps.composedBooks = {
      read: vi.fn(
        async () =>
          options.work ??
          bookWork({
            requestedId: 'douban:35947257',
            airmetaId: CANONICAL_ID,
            work: null,
            title: '乡村教师',
            authors: [{ airmetaId: '01a27b62-0000-7000-8000-000000000001', id: 'douban-1', name: '刘慈欣' }],
            firstPublishYear: 2012,
          }),
      ),
    } as never
    return { ...ctx, itemId }
  }

  it('upgrades a legacy ebook and audiobook item to its AirMeta id and starts fulfilment', async () => {
    const { deps, itemId, record, libraryCatalog } = await legacySetup({
      releases: { '乡村教师 刘慈欣': [release('乡村教师 - 刘慈欣 (2012).epub')] },
    })

    expect(await fulfilRequest(deps, env, 'legacy-req', NOW)).toEqual({
      kind: 'started',
      downloadIds: ['download-1'],
    })
    expect(await record('legacy-req')).toMatchObject({ id: 'legacy-req', itemId, mediaKey: CANONICAL_KEY })
    expect(libraryCatalog.items.get(itemId)?.ids).toEqual([
      { provider: 'douban-book', externalId: '35947257' },
      { provider: 'airmeta-book', externalId: CANONICAL_ID },
    ])
    expect(startStreamingDownload).toHaveBeenLastCalledWith(
      deps,
      env,
      expect.anything(),
      expect.any(String),
      expect.objectContaining({ mediaKey: CANONICAL_KEY, requestId: 'legacy-req' }),
    )

    const audio = await legacySetup({
      key: { type: 'AudioBook', provider: 'isbn-audiobook', externalId: '9787536692930' },
      releases: { '乡村教师 刘慈欣': [release('乡村教师 - 刘慈欣 [M4B]')] },
    })
    expect(await fulfilRequest(audio.deps, env, 'legacy-req', NOW)).toEqual({
      kind: 'started',
      downloadIds: ['download-1'],
    })
    expect(audio.libraryCatalog.items.get(audio.itemId)?.ids).toEqual([
      { provider: 'isbn-audiobook', externalId: '9787536692930' },
      { provider: 'airmeta-book-audiobook', externalId: CANONICAL_ID },
    ])
  })

  it('moves the request onto an existing AirMeta book item and completes if that item is already held', async () => {
    const { deps, record, libraryCatalog } = await legacySetup()
    const canonicalItemId = await libraryCatalog.hold(bookKey(CANONICAL_KEY, 'ebook') as never)

    expect(await fulfilRequest(deps, env, 'legacy-req', NOW)).toEqual({ kind: 'skipped' })
    expect(await record('legacy-req')).toMatchObject({
      id: 'legacy-req',
      itemId: canonicalItemId,
      mediaKey: CANONICAL_KEY,
      status: 'completed',
    })
  })

  it('withdraws the duplicate legacy request when the canonical AirMeta book already has an open request', async () => {
    const { deps, record, libraryCatalog, requestsRepo } = await legacySetup()
    const canonicalItemId = await libraryCatalog.put(bookKey(CANONICAL_KEY, 'ebook') as never, { title: '乡村教师' })
    await requestsRepo.store.create({
      id: 'canonical-req',
      requestedByUserId: 'other',
      itemId: canonicalItemId,
      createdAt: 20,
      status: 'approved',
      subscriptionId: null,
    })

    expect(await fulfilRequest(deps, env, 'legacy-req', NOW)).toEqual({ kind: 'skipped' })
    expect(await record('legacy-req')).toBeNull()
    expect(deps.events.publish).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'request.withdrawn', payload: { requestId: 'legacy-req' } }),
    )
  })

  it('defers and re-enqueues without marking failed when AirMeta is busy or pending', async () => {
    for (const error of [new MetadataBusyError(90), new MetadataPendingError(45)]) {
      const { deps, record } = await legacySetup()
      const enqueue = vi.fn(async () => undefined)
      deps.requestFulfilmentQueue = { enqueue }
      deps.composedBooks = {
        read: vi.fn(async () => {
          throw error
        }),
      } as never

      expect(await fulfilRequest(deps, env, 'legacy-req', NOW)).toEqual({ kind: 'skipped' })
      expect(await record('legacy-req')).toMatchObject({
        fulfilment: null,
        fulfilmentMessage: null,
        nextSearchAt: NOW + error.retryAfterSeconds * 1000,
      })
      expect(enqueue).toHaveBeenCalledExactlyOnceWith({ requestId: 'legacy-req' }, error.retryAfterSeconds)
    }
  })

  it('marks the request failed for later retry when AirMeta errors or returns an unusable book key', async () => {
    const { deps, record } = await legacySetup()
    deps.composedBooks = {
      read: vi.fn(async () => {
        throw new Error('upstream 502')
      }),
    } as never

    await expect(fulfilRequest(deps, env, 'legacy-req', NOW)).rejects.toThrow('upstream 502')
    expect(await record('legacy-req')).toMatchObject({
      status: 'approved',
      fulfilment: 'failed',
      fulfilmentMessage: 'start-failed',
      nextSearchAt: NOW + 3_600_000,
    })

    const movedFail = await legacySetup()
    await movedFail.libraryCatalog.put(bookKey(CANONICAL_KEY, 'ebook') as never, { title: '乡村教师' })
    vi.spyOn(movedFail.deps.mediaKinds.book.library, 'read')
      .mockResolvedValueOnce({
        mediaKey: CANONICAL_KEY,
        title: '乡村教师',
        authors: ['刘慈欣'],
        firstPublishYear: 2012,
        coverUrl: null,
        description: null,
        subjects: [],
        aliases: [],
        names: [],
      } as never)
      .mockRejectedValueOnce(new Error('search read failed'))

    await expect(fulfilRequest(movedFail.deps, env, 'legacy-req', NOW)).rejects.toThrow('search read failed')
    expect(await movedFail.record('legacy-req')).toMatchObject({
      fulfilment: 'failed',
      fulfilmentMessage: 'start-failed',
      nextSearchAt: NOW + 3_600_000,
    })

    const bad = await legacySetup()
    vi.spyOn(bad.deps.mediaKinds.book.library, 'read').mockResolvedValueOnce({
      mediaKey: 'doubanbook:book:35947257',
      title: '乡村教师',
      authors: [],
    } as never)
    await expect(fulfilRequest(bad.deps, env, 'legacy-req', NOW)).rejects.toThrow('Invalid AirMeta book')
    expect(await bad.record('legacy-req')).toMatchObject({
      fulfilment: 'failed',
      fulfilmentMessage: 'start-failed',
    })

    const completed = await legacySetup()
    await completed.requestsRepo.transition('legacy-req', 'approved', { status: 'completed' }, 15)
    completed.deps.composedBooks = {
      read: vi.fn(async () => {
        throw new Error('follow-up 502')
      }),
    } as never
    await expect(fulfilRequest(completed.deps, env, 'legacy-req', NOW)).rejects.toThrow('follow-up 502')
    expect(await completed.record('legacy-req')).toMatchObject({
      status: 'completed',
      fulfilment: null,
      fulfilmentMessage: null,
    })
  })
})

describe('a film request with a same-disk share', () => {
  it('transfers the share instead of starting a download, deferring the normal search [spec: requests/share-outranks-torrent]', async () => {
    vi.mocked(transferShareRelease).mockResolvedValue({ transferId: 'transfer-1' })
    const { deps, put, searches } = shareCapableDeps({
      releases: { 'The Zone of Interest 2023': [release('The.Zone.of.Interest.2023.2160p.WEB-DL.DV.HDR.H.265')] },
      shares: { 'The Zone of Interest 2023': [shareRelease('The.Zone.of.Interest.2023.1080p.WEB-DL')] },
    })
    await put(requestRecord({ status: 'approved' }))

    expect(await fulfilRequest(deps, env, 'request-1')).toEqual({
      kind: 'started',
      downloadIds: [],
      transferIds: ['transfer-1'],
    })
    expect(transferShareRelease).toHaveBeenCalledTimes(1)
    expect(startStreamingDownload).not.toHaveBeenCalled()
    expect(searches).toHaveLength(1)
  })

  it('brings in first the release a search by hand lists first [spec: requests/manual-ingest-order]', async () => {
    vi.mocked(transferShareRelease).mockResolvedValue({ transferId: 'transfer-1' })
    const ownDrive = shareRelease('The.Zone.of.Interest.2023.1080p.WEB-DL.H.264')
    const otherDrive = shareRelease('The.Zone.of.Interest.2023.1080p.BluRay.x264', { provider: 'uc' })
    const { deps, put } = shareCapableDeps({
      releases: {
        'The Zone of Interest 2023': [
          release('The.Zone.of.Interest.2023.2160p.WEB-DL.DV.HDR.H.265'),
          release('The.Zone.of.Interest.2023.720p.WEB-DL.H.264'),
        ],
      },
      shares: { 'The Zone of Interest 2023': [otherDrive, ownDrive] },
    })
    Object.assign(deps.storagesRepo ?? {}, {
      listEnabled: vi.fn(async () => [SHARE_STORAGE, CROSS_SOURCE_STORAGE]),
    })
    Object.assign(deps.storageGateways ?? {}, {
      s3: { listShareFiles: vi.fn(), transferShare: vi.fn(), digests: { algorithms: ['md5'] } },
      uc: { listShareFiles: vi.fn(), shareDigests: ['md5'] },
    })
    await put(requestRecord({ status: 'approved' }))

    expect(await fulfilRequest(deps, env, 'request-1')).toMatchObject({ transferIds: ['transfer-1'] })
    expect(transferShareRelease).toHaveBeenCalledTimes(1)
    expect(vi.mocked(transferShareRelease).mock.calls[0]?.[2].release.title).toBe(ownDrive.title)
    expect(copyShareByDigests).not.toHaveBeenCalled()
    expect(startStreamingDownload).not.toHaveBeenCalled()
  })

  it('falls back to a torrent when the share cannot be transferred [spec: requests/share-falls-back]', async () => {
    vi.mocked(transferShareRelease).mockRejectedValue(new ShareTransferError('dead share'))
    const { deps, put } = shareCapableDeps({
      releases: { 'The Zone of Interest 2023': [release('The.Zone.of.Interest.2023.2160p.WEB-DL.DV.HDR.H.265')] },
      shares: { 'The Zone of Interest 2023': [shareRelease('The.Zone.of.Interest.2023.1080p.WEB-DL')] },
    })
    await put(requestRecord({ status: 'approved' }))

    expect(await fulfilRequest(deps, env, 'request-1')).toEqual({ kind: 'started', downloadIds: ['download-1'] })
    expect(transferShareRelease).toHaveBeenCalledTimes(1)
    expect(startStreamingDownload).toHaveBeenCalledTimes(1)
  })

  it('upgrades a completed film from a same-disk share [spec: requests/upgrade]', async () => {
    vi.mocked(transferShareRelease).mockResolvedValue({ transferId: 'transfer-1' })
    const { deps, put, record } = shareCapableDeps({
      shares: { 'The Zone of Interest 2023': [shareRelease('The.Zone.of.Interest.2023.2160p.WEB-DL')] },
    })
    await saveFulfilmentRules(deps, {
      ...DEFAULT_FULFILMENT_RULES,
      automation: {
        ...DEFAULT_FULFILMENT_RULES.automation,
        upgrade: true,
        upgradeCeiling: { ...DEFAULT_FULFILMENT_RULES.automation.upgradeCeiling, video: '2160p' },
      },
    })
    await put(
      requestRecord({
        status: 'completed',
        download: {
          id: 'download-old',
          status: 'completed',
          title: 'The.Zone.of.Interest.2023.1080p',
          indexerId: 'airindex',
        },
      }),
    )
    await settleRequestForDownload(deps, { requestId: 'request-1', releaseTitle: null })

    await fulfilDueRequests(deps, env, NOW + DAY)
    expect(transferShareRelease).toHaveBeenCalledTimes(1)
    expect(startStreamingDownload).not.toHaveBeenCalled()
    expect(await record('request-1')).toMatchObject({ status: 'completed' })
  })

  it('completes a request once its transferred file is filed [spec: requests/share-transfer-resumes]', async () => {
    const { deps, put, record, libraryCatalog } = createDeps()
    await put(requestRecord({ status: 'approved' }))
    await libraryCatalog.hold({ type: 'Movie', provider: 'tmdb-movie', externalId: '467244' })
    Object.assign(deps, {
      shareTransfersRepo: {
        findById: vi.fn(async () => ({
          id: 'transfer-1',
          requestId: 'request-1',
          filedAt: NOW,
          status: 'completed',
        })),
      },
    })

    await completeRequestOfTransferredFile(deps, { downloadId: 'transfer-1' })
    expect(await record('request-1')).toMatchObject({ status: 'completed' })
  })
})

describe('a film request with a share no drive can take', () => {
  it('never downloads a share the target can neither transfer nor copy by digest [spec: requests/ingest-action-table]', async () => {
    const { deps, put, record } = shareCapableDeps({
      shares: { 'The Zone of Interest 2023': [shareRelease('The.Zone.of.Interest.2023.1080p.WEB-DL')] },
    })
    delete deps.storageGateways?.s3?.transferShare
    await put(requestRecord({ status: 'approved' }))

    await fulfilRequest(deps, env, 'request-1')
    expect(transferShareRelease).not.toHaveBeenCalled()
    expect(copyShareByDigests).not.toHaveBeenCalled()
    expect(startStreamingDownload).not.toHaveBeenCalled()
    expect(await record('request-1')).toMatchObject({ fulfilment: 'waiting', fulfilmentMessage: 'no-release' })
  })
})

const CROSS_TARGET_STORAGE = { ...SHARE_STORAGE, id: 'target-123pan', name: '123 Pan', kind: '123pan' }
const CROSS_SOURCE_STORAGE = { ...SHARE_STORAGE, id: 'source-uc', name: 'UC', kind: 'uc' }

function crossDiskCapableDeps(
  options: { releases?: Record<string, IndexerSearchItem[]>; shares?: Record<string, IndexerSearchItem[]> } = {},
) {
  const fixture = createDeps({
    indexers: [indexer('airindex', { kind: 'torznab' })],
    releases: options.releases,
    shares: options.shares,
  })
  fixture.deps.indexerGateways.torznab = {
    ...torznabIndexerGateway,
    capabilities: vi.fn(async () => capabilities(['movie'])),
    search: fixture.deps.indexerGateways.knaben.search,
  }
  Object.assign(fixture.deps, {
    storagesRepo: {
      getDefault: vi.fn(async () => CROSS_TARGET_STORAGE),
      listEnabled: vi.fn(async () => [CROSS_TARGET_STORAGE, CROSS_SOURCE_STORAGE]),
    },
    storageGateways: {
      '123pan': { digests: { algorithms: ['md5'] } },
      uc: { listShareFiles: vi.fn(), shareDigests: ['md5'] },
    },
  })
  return fixture
}

describe('a film request with a cross-disk share', () => {
  it('runs the table top down: a failed transfer, then a refused instant copy, then the next instant copy [spec: requests/ingest-action-table] [spec: requests/cross-disk-instant-refused]', async () => {
    vi.mocked(transferShareRelease).mockRejectedValue(new ShareTransferError('The share transfer failed.'))
    vi.mocked(copyShareByDigests)
      .mockRejectedValueOnce(new ShareTransferError('The target drive refused the copy.'))
      .mockResolvedValueOnce({ transferId: 'transfer-2' })
    const { deps, put } = crossDiskCapableDeps({
      releases: { 'The Zone of Interest 2023': [release('The.Zone.of.Interest.2023.2160p.WEB-DL.DV.HDR.H.265')] },
      shares: {
        'The Zone of Interest 2023': [
          shareRelease('The.Zone.of.Interest.2023.1080p.BluRay.x264', { id: 'instant-1080p', provider: 'uc' }),
          shareRelease('The.Zone.of.Interest.2023.720p.WEB-DL', { id: 'transfer-720p', provider: '123pan' }),
          shareRelease('The.Zone.of.Interest.2023.720p.BluRay.x264', { id: 'instant-720p', provider: 'uc' }),
        ],
      },
    })
    Object.assign(deps.storageGateways ?? {}, {
      '123pan': { listShareFiles: vi.fn(), transferShare: vi.fn(), digests: { algorithms: ['md5'] } },
    })
    await put(requestRecord({ status: 'approved' }))

    expect(await fulfilRequest(deps, env, 'request-1')).toEqual({
      kind: 'started',
      downloadIds: [],
      transferIds: ['transfer-2'],
    })
    expect(vi.mocked(transferShareRelease).mock.calls.map((call) => call[2].release.id)).toEqual(['transfer-720p'])
    expect(vi.mocked(copyShareByDigests).mock.calls.map((call) => call[2].release.id)).toEqual([
      'instant-1080p',
      'instant-720p',
    ])
    expect(vi.mocked(transferShareRelease).mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(copyShareByDigests).mock.invocationCallOrder[0] ?? 0,
    )
    expect(startStreamingDownload).not.toHaveBeenCalled()
  })

  it('reuses a cross-drive 1080p share before a 4K torrent is downloaded [spec: requests/cross-disk-instant]', async () => {
    vi.mocked(copyShareByDigests).mockResolvedValue({ transferId: 'transfer-1' })
    const { deps, put } = crossDiskCapableDeps({
      releases: { 'The Zone of Interest 2023': [release('The.Zone.of.Interest.2023.2160p.WEB-DL.DV.HDR.H.265')] },
      shares: {
        'The Zone of Interest 2023': [shareRelease('The.Zone.of.Interest.2023.1080p.WEB-DL', { provider: 'uc' })],
      },
    })
    await put(requestRecord({ status: 'approved' }))

    expect(await fulfilRequest(deps, env, 'request-1')).toEqual({
      kind: 'started',
      downloadIds: [],
      transferIds: ['transfer-1'],
    })
    expect(copyShareByDigests).toHaveBeenCalledTimes(1)
    expect(startStreamingDownload).not.toHaveBeenCalled()
  })

  it('falls through to the next cross-drive candidate before any download [spec: requests/cross-disk-instant]', async () => {
    vi.mocked(copyShareByDigests).mockResolvedValueOnce(null).mockResolvedValueOnce({ transferId: 'transfer-2' })
    const { deps, put } = crossDiskCapableDeps({
      releases: { 'The Zone of Interest 2023': [release('The.Zone.of.Interest.2023.2160p.WEB-DL.DV.HDR.H.265')] },
      shares: {
        'The Zone of Interest 2023': [
          shareRelease('The.Zone.of.Interest.2023.1080p.WEB-DL', { provider: 'uc' }),
          shareRelease('The.Zone.of.Interest.2023.720p.WEB-DL', { provider: 'uc' }),
        ],
      },
    })
    await put(requestRecord({ status: 'approved' }))

    expect(await fulfilRequest(deps, env, 'request-1')).toEqual({
      kind: 'started',
      downloadIds: [],
      transferIds: ['transfer-2'],
    })
    expect(copyShareByDigests).toHaveBeenCalledTimes(2)
    expect(startStreamingDownload).not.toHaveBeenCalled()
  })

  it('falls back to a download when every cross-drive share misses [spec: requests/cross-disk-instant]', async () => {
    vi.mocked(copyShareByDigests).mockResolvedValue(null)
    const { deps, put } = crossDiskCapableDeps({
      releases: { 'The Zone of Interest 2023': [release('The.Zone.of.Interest.2023.2160p.WEB-DL.DV.HDR.H.265')] },
      shares: {
        'The Zone of Interest 2023': [shareRelease('The.Zone.of.Interest.2023.1080p.WEB-DL', { provider: 'uc' })],
      },
    })
    await put(requestRecord({ status: 'approved' }))

    expect(await fulfilRequest(deps, env, 'request-1')).toEqual({ kind: 'started', downloadIds: ['download-1'] })
    expect(startStreamingDownload).toHaveBeenCalledTimes(1)
  })

  it('downloads the torrent when the cross-drive share cannot be transferred [spec: requests/share-falls-back]', async () => {
    vi.mocked(copyShareByDigests).mockRejectedValue(new ShareTransferError('The source drive refused the share.'))
    const { deps, put } = crossDiskCapableDeps({
      releases: { 'The Zone of Interest 2023': [release('The.Zone.of.Interest.2023.2160p.WEB-DL.DV.HDR.H.265')] },
      shares: {
        'The Zone of Interest 2023': [shareRelease('The.Zone.of.Interest.2023.1080p.WEB-DL', { provider: 'uc' })],
      },
    })
    await put(requestRecord({ status: 'approved' }))

    expect(await fulfilRequest(deps, env, 'request-1')).toEqual({ kind: 'started', downloadIds: ['download-1'] })
    expect(copyShareByDigests).toHaveBeenCalledTimes(1)
  })

  it('still downloads a torrent when the share search fails [spec: requests/share-falls-back]', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const { deps, put } = crossDiskCapableDeps({
      releases: { 'The Zone of Interest 2023': [release('The.Zone.of.Interest.2023.2160p.WEB-DL.DV.HDR.H.265')] },
    })
    const search = deps.indexerGateways.torznab!.search
    deps.indexerGateways.torznab!.search = vi.fn(async (...args: Parameters<typeof search>) => {
      if (args[1]?.protocol === 'cloudshare') throw new Error('share indexer unreachable')
      return search(...args)
    }) as typeof search
    await put(requestRecord({ status: 'approved' }))

    expect(await fulfilRequest(deps, env, 'request-1')).toEqual({ kind: 'started', downloadIds: ['download-1'] })
    expect(warn.mock.calls.some(([line]) => String(line).includes('request.fulfilment.share-search-failed'))).toBe(true)
    warn.mockRestore()
  })

  it('waits instead of downloading when a cross-drive share is partially transferred [spec: requests/cross-disk-instant-partial-miss]', async () => {
    vi.mocked(copyShareByDigests).mockRejectedValue(
      new ShareTransferPartialError('transfer-1', 'The target drive does not hold this content.'),
    )
    const { deps, put } = crossDiskCapableDeps({
      releases: { 'The Zone of Interest 2023': [release('The.Zone.of.Interest.2023.2160p.WEB-DL.DV.HDR.H.265')] },
      shares: {
        'The Zone of Interest 2023': [shareRelease('The.Zone.of.Interest.2023.1080p.WEB-DL', { provider: 'uc' })],
      },
    })
    await put(requestRecord({ status: 'approved' }))

    expect(await fulfilRequest(deps, env, 'request-1')).toEqual({ kind: 'waiting', message: 'share-incomplete' })
    expect(startStreamingDownload).not.toHaveBeenCalled()
  })
})

const SEVERANCE = 'tmdb:tv:95396'

function endedSeason(episodes: number, airDate = '2026-11-01') {
  return {
    seasonNumber: 3,
    episodeCount: episodes,
    episodes: Array.from({ length: episodes }, (_, index) => ({ episodeNumber: index + 1, airDate })),
  }
}

function seasonShareDeps(
  options: { releases?: Record<string, IndexerSearchItem[]>; shares?: Record<string, IndexerSearchItem[]> } = {},
) {
  const fixture = shareCapableDeps(options)
  fixture.deps.indexerGateways.torznab = {
    ...torznabIndexerGateway,
    capabilities: vi.fn(async () => capabilities(['movie', 'tv'])),
    search: fixture.deps.indexerGateways.knaben.search,
  }
  return fixture
}

const episodes = (...episodeNumbers: number[]) => ({ seasonNumber: 3, episodeNumbers })

describe('a season request with shares', () => {
  it('moves only the aired episodes that are neither held nor on their way [spec: requests/season-share-episodes]', async () => {
    vi.mocked(transferShareRelease).mockResolvedValue({ transferId: 'transfer-1', episodeNumbers: [3, 4] })
    const { deps, put, searches } = seasonShareDeps({
      releases: { 'Severance S03': [release('Severance.S03.1080p.WEB-DL.H.264', { size: 12 * GB })] },
      shares: {
        'Severance S03': [
          shareRelease('Severance.S03E01.1080p.WEB-DL', { id: 'held-share' }),
          shareRelease('Severance.S02.1080p.WEB-DL', { id: 'other-season' }),
          shareRelease('Severance.S03.1080p.WEB-DL', { id: 'season-share' }),
        ],
      },
    })
    vi.mocked(deps.mediaProvider.season).mockResolvedValue({
      ...endedSeason(5),
      episodes: [1, 2, 3, 4, 5].map((episodeNumber) => ({
        episodeNumber,
        airDate: episodeNumber < 5 ? '2026-11-01' : '2026-12-30',
      })),
    } as never)
    vi.mocked(deps.mediaFilesRepo.listByTitles).mockResolvedValue([{ episodeNumber: 1 }] as never)
    await put(
      requestRecord({
        mediaKey: SEVERANCE,
        seasonNumber: 3,
        download: { id: 'download-0', status: 'running', title: 'Severance.S03E02.1080p' },
      }),
    )

    expect(await fulfilRequest(deps, env, 'request-1')).toEqual({
      kind: 'started',
      downloadIds: [],
      transferIds: ['transfer-1'],
    })
    expect(transferShareRelease).toHaveBeenCalledTimes(1)
    expect(vi.mocked(transferShareRelease).mock.lastCall?.[2]).toMatchObject({
      release: expect.objectContaining({ id: 'season-share' }),
      episodes: episodes(3, 4),
    })
    expect(startStreamingDownload).not.toHaveBeenCalled()
    expect(searches.map((search) => search.query)).toEqual(['Severance S03'])
  })

  it('moves episode shares before a whole-season torrent that came first, and fetches only what they left [spec: requests/season-pack-waits]', async () => {
    vi.mocked(transferShareRelease).mockImplementation(async (_deps, _secret, input) => ({
      transferId: `transfer-${input.release.id}`,
      episodeNumbers: input.release.id === 'e1' ? [1] : input.release.id === 'e2' ? [2] : [],
    }))
    const { deps, put } = seasonShareDeps({
      releases: { 'Severance S03': [release('Severance.S03.1080p.WEB-DL.H.264', { size: 12 * GB, seeders: 900 })] },
      shares: {
        'Severance S03': [
          shareRelease('Severance.S03E01.1080p.WEB-DL', { id: 'e1' }),
          shareRelease('Severance.S03E02.1080p.WEB-DL', { id: 'e2' }),
        ],
      },
    })
    vi.mocked(deps.mediaProvider.season).mockResolvedValue(endedSeason(3) as never)
    await put(requestRecord({ mediaKey: SEVERANCE, seasonNumber: 3 }))

    expect(await fulfilRequest(deps, env, 'request-1')).toEqual({
      kind: 'started',
      downloadIds: [],
      transferIds: ['transfer-e1', 'transfer-e2'],
    })
    expect(startStreamingDownload).not.toHaveBeenCalled()
  })

  it('passes over a whole-season torrent for the episodes left once part of the season is here [spec: requests/season-pack-waits]', async () => {
    vi.mocked(transferShareRelease).mockResolvedValue({ transferId: 'transfer-1', episodeNumbers: [1, 2] })
    const { deps, put, record } = seasonShareDeps({
      releases: { 'Severance S03': [release('Severance.S03.1080p.WEB-DL.H.264', { size: 12 * GB, seeders: 900 })] },
      shares: { 'Severance S03': [shareRelease('Severance.S03.1080p.WEB-DL')] },
    })
    vi.mocked(deps.mediaProvider.season).mockResolvedValue(endedSeason(3) as never)
    await put(requestRecord({ mediaKey: SEVERANCE, seasonNumber: 3 }))

    expect(await fulfilRequest(deps, env, 'request-1')).toEqual({
      kind: 'started',
      downloadIds: [],
      transferIds: ['transfer-1'],
    })
    expect(startStreamingDownload).not.toHaveBeenCalled()
    expect(await record('request-1')).toMatchObject({ status: 'approved', nextSearchAt: NOW + DAY })

    vi.mocked(transferShareRelease).mockReset()
    vi.mocked(deps.mediaFilesRepo.listByTitles).mockResolvedValue([{ episodeNumber: 1 }, { episodeNumber: 2 }] as never)
    expect(await fulfilRequest(deps, env, 'request-1', NOW + DAY)).toEqual({ kind: 'skipped' })
    expect(vi.mocked(transferShareRelease).mock.lastCall?.[2]).toMatchObject({ episodes: episodes(3) })
    expect(startStreamingDownload).not.toHaveBeenCalled()
  })

  it('takes one whole-season release once for every episode it covers when nothing of the season is here', async () => {
    const { deps, put, searches } = createDeps({
      releases: { 'Severance S03': [release('Severance.S03.1080p.WEB-DL.H.264', { size: 12 * GB })] },
    })
    await put(requestRecord({ mediaKey: SEVERANCE, seasonNumber: 3 }))

    expect(await fulfilRequest(deps, env, 'request-1')).toEqual({ kind: 'started', downloadIds: ['download-1'] })
    expect(startStreamingDownload).toHaveBeenCalledTimes(1)
    expect(vi.mocked(startStreamingDownload).mock.lastCall?.[4]).toMatchObject({ episodes: episodes(1, 2) })
    expect(searches.map((search) => search.query)).toEqual(['Severance S03E01', 'Severance S03'])
  })
})

describe('a season search', () => {
  function pagedDeps(pages: Record<string, IndexerSearchItem[][]>) {
    const fixture = seasonShareDeps()
    const asked: string[] = []
    fixture.deps.indexerGateways.torznab = {
      ...torznabIndexerGateway,
      capabilities: vi.fn(async () =>
        capabilities(['movie', 'tv'], { routed: true, protocols: ['torrent', 'cloudshare'] }),
      ),
      searchPage: vi.fn(async (_config: unknown, input: { query: string; protocol?: string }, batch: number) => {
        const key = `${input.protocol ?? 'torrent'}:${input.query}`
        asked.push(`${key}#${batch}`)
        const list = pages[key] ?? []
        return { items: list[batch] ?? [], more: batch + 1 < list.length }
      }),
    } as never
    return { ...fixture, asked }
  }

  it('asks no torrent source and reads no further share page once shares fill the season [spec: requests/season-search-once]', async () => {
    vi.mocked(transferShareRelease).mockImplementation(async (_deps, _secret, input) => ({
      transferId: input.release.id,
      episodeNumbers: [Number(input.release.id.slice(1))],
    }))
    const { deps, put, asked } = pagedDeps({
      'cloudshare:Severance S03': [
        [1, 2, 3].map((n) => shareRelease(`Severance.S03E0${n}.1080p.WEB-DL`, { id: `e${n}` })),
        [shareRelease('Severance.S03.2160p.WEB-DL', { id: 'later' })],
      ],
      'torrent:Severance S03': [[release('Severance.S03.1080p.WEB-DL.H.264', { size: 12 * GB })]],
    })
    vi.mocked(deps.mediaProvider.season).mockResolvedValue(endedSeason(3) as never)
    await put(requestRecord({ mediaKey: SEVERANCE, seasonNumber: 3 }))

    expect(await fulfilRequest(deps, env, 'request-1')).toEqual({
      kind: 'started',
      downloadIds: [],
      transferIds: ['e1', 'e2', 'e3'],
    })
    expect(asked).toEqual(['cloudshare:Severance S03#0'])
    expect(startStreamingDownload).not.toHaveBeenCalled()
  })

  it('never asks for the same page twice while episodes are searched one by one [spec: requests/season-search-once]', async () => {
    vi.mocked(transferShareRelease).mockResolvedValue({ transferId: 'transfer-1', episodeNumbers: [1] })
    const { deps, put, asked } = pagedDeps({
      'cloudshare:Severance S03': [[shareRelease('Severance.S03E01.1080p.WEB-DL', { id: 'e1' })]],
      'torrent:Severance S03E02': [[release('Severance.S03E02.1080p.WEB-DL.H.264')]],
      'torrent:Severance S03': [[release('Severance.S03.1080p.WEB-DL.H.264', { size: 12 * GB })], []],
    })
    vi.mocked(deps.mediaProvider.season).mockResolvedValue(endedSeason(4) as never)
    await put(requestRecord({ mediaKey: SEVERANCE, seasonNumber: 3 }))

    const outcome = await fulfilRequest(deps, env, 'request-1')
    expect(outcome).toMatchObject({ kind: 'started', downloadIds: ['download-1'], transferIds: ['transfer-1'] })
    expect(vi.mocked(startStreamingDownload).mock.lastCall?.[4]).toMatchObject({ episodes: episodes(2) })
    expect(new Set(asked).size).toBe(asked.length)
    expect(asked.filter((page) => page.startsWith('torrent:Severance S03#'))).toEqual([
      'torrent:Severance S03#0',
      'torrent:Severance S03#1',
    ])
  })
})

describe('a film share search', () => {
  it('asks only for the drives a share could be brought in from, and not at all when there are none [spec: requests/share-search-scope]', async () => {
    vi.mocked(transferShareRelease).mockResolvedValue({ transferId: 'transfer-1' })
    const asked: Array<{ protocol?: string; providers?: string[] }> = []
    const { deps, put } = shareCapableDeps({
      shares: { 'The Zone of Interest 2023': [shareRelease('The.Zone.of.Interest.2023.1080p.WEB-DL')] },
    })
    const search = deps.indexerGateways.torznab.search
    deps.indexerGateways.torznab = {
      ...deps.indexerGateways.torznab,
      search: ((config: never, input: { protocol?: string; providers?: string[] }, ...rest: never[]) => {
        asked.push(input)
        return (search as (...args: unknown[]) => unknown)(config, input, ...rest)
      }) as never,
    }
    await put(requestRecord({ status: 'approved' }))
    await fulfilRequest(deps, env, 'request-1')
    expect(asked.filter((input) => input.protocol === 'cloudshare').map((input) => input.providers)).toEqual([['s3']])
    expect(asked.filter((input) => input.protocol !== 'cloudshare').every((input) => !input.providers)).toBe(true)

    asked.length = 0
    Object.assign(deps.storageGateways ?? {}, { s3: {} })
    await put(requestRecord({ id: 'request-2', status: 'approved' }))
    await fulfilRequest(deps, env, 'request-2')
    expect(asked.some((input) => input.protocol === 'cloudshare')).toBe(false)
  })

  it('reads no further batch once a batch holds a share it can transfer [spec: requests/movie-share-search-stops]', async () => {
    vi.mocked(transferShareRelease).mockResolvedValue({ transferId: 'transfer-1' })
    const { deps, put } = shareCapableDeps()
    const asked: string[] = []
    const pages = [
      [shareRelease('The.Zone.of.Interest.2023.1080p.WEB-DL', { id: 'first' })],
      [shareRelease('The.Zone.of.Interest.2023.2160p.WEB-DL', { id: 'later' })],
    ]
    deps.indexerGateways.torznab = {
      ...torznabIndexerGateway,
      capabilities: vi.fn(async () => capabilities(['movie'], { routed: true, protocols: ['torrent', 'cloudshare'] })),
      searchPage: vi.fn(async (_config: unknown, input: { protocol?: string }, batch: number) => {
        asked.push(`${input.protocol ?? 'torrent'}#${batch}`)
        return input.protocol === 'cloudshare'
          ? { items: pages[batch] ?? [], more: batch + 1 < pages.length }
          : { items: [], more: false }
      }),
    } as never
    await put(requestRecord({ status: 'approved' }))

    expect(await fulfilRequest(deps, env, 'request-1')).toMatchObject({ transferIds: ['transfer-1'] })
    expect(asked.filter((entry) => entry.startsWith('cloudshare'))).toEqual(['cloudshare#0'])
  })
})

describe('a film request with shares that need a look-up', () => {
  function lookingUpDeps(batches: IndexerSearchItem[][]) {
    const fixture = shareCapableDeps()
    const { deps } = fixture
    const uc = { ...SHARE_STORAGE, id: 'storage-uc', name: 'UC', kind: 'uc' as const, isDefault: false }
    Object.assign(deps, {
      siteSettings: createMemorySiteSettings(hashCacheSettings()),
      storagesRepo: { ...deps.storagesRepo, listEnabled: vi.fn(async () => [SHARE_STORAGE, uc]) },
      storageGateways: {
        s3: {
          ...deps.storageGateways?.s3,
          digests: { algorithms: ['sha256'] },
          lookedUpHashes: () => ['sha256'],
        },
        uc: { listShareFiles: vi.fn(), shareDigests: ['md5'] },
      },
    })
    const asked: string[] = []
    deps.indexerGateways.torznab = {
      ...torznabIndexerGateway,
      capabilities: vi.fn(async () => capabilities(['movie'], { routed: true, protocols: ['torrent', 'cloudshare'] })),
      searchPage: vi.fn(async (_config: unknown, input: { protocol?: string }, batch: number) => {
        if (input.protocol !== 'cloudshare')
          return { items: [release('The.Zone.of.Interest.2023.1080p.WEB-DL.H.264')], more: false }
        asked.push(`#${batch}`)
        return { items: batches[batch] ?? [], more: batch + 1 < batches.length }
      }),
    } as never
    return { ...fixture, asked }
  }
  const onUc = (id: string) => shareRelease('The.Zone.of.Interest.2023.1080p.WEB-DL', { id, provider: 'uc' })

  it('still finds the share on its own drive on a later page [spec: downloads/hash-cache/shares/look-up-is-a-chance]', async () => {
    vi.mocked(transferShareRelease).mockResolvedValue({ transferId: 'transfer-1' })
    const { deps, put, asked } = lookingUpDeps([
      [onUc('looked-up')],
      [shareRelease('The.Zone.of.Interest.2023.1080p.WEB-DL', { id: 'own-drive' })],
    ])
    await put(requestRecord({ status: 'approved' }))
    expect(await fulfilRequest(deps, env, 'request-1')).toMatchObject({ transferIds: ['transfer-1'] })
    expect(asked).toEqual(['#0', '#1'])
    expect(copyShareByDigests).not.toHaveBeenCalled()
  })

  it('tries three of them, then downloads [spec: downloads/hash-cache/shares/look-up-is-a-chance] [spec: downloads/hash-cache/look-ups/look-up-never-stops-ingest]', async () => {
    vi.mocked(copyShareByDigests).mockResolvedValue(null)
    const { deps, put } = lookingUpDeps([['a', 'b', 'c', 'd', 'e'].map(onUc)])
    await put(requestRecord({ status: 'approved' }))
    expect(await fulfilRequest(deps, env, 'request-1')).toMatchObject({ kind: 'started', downloadIds: ['download-1'] })
    expect(copyShareByDigests).toHaveBeenCalledTimes(3)
  })

  async function mobileLookingUpDeps(credentials: unknown) {
    const fixture = shareCapableDeps()
    const { deps } = fixture
    const sealer = createSecretSealer(() => '0123456789abcdef0123456789abcdef')
    const mobile = {
      ...SHARE_STORAGE,
      id: 'storage-mobile',
      name: 'Mobile',
      kind: 'mobile' as const,
      isDefault: true,
      credentialsEncrypted: await sealer.seal(credentials),
    }
    const uc = { ...SHARE_STORAGE, id: 'storage-uc', name: 'UC', kind: 'uc' as const, isDefault: false }
    Object.assign(deps, {
      siteSettings: createMemorySiteSettings(hashCacheSettings()),
      secretSealer: sealer,
      storagesRepo: {
        ...deps.storagesRepo,
        getDefault: vi.fn(async () => mobile),
        listEnabled: vi.fn(async () => [mobile, uc]),
      },
      storageGateways: {
        mobile: mobileStorageGateway,
        uc: { listShareFiles: vi.fn(), shareDigests: ['md5'] },
      },
    })
    deps.indexerGateways.torznab = {
      ...torznabIndexerGateway,
      capabilities: vi.fn(async () => capabilities(['movie'], { routed: true, protocols: ['torrent', 'cloudshare'] })),
      searchPage: vi.fn(async (_config: unknown, input: { protocol?: string }, batch: number) => {
        if (input.protocol !== 'cloudshare')
          return { items: [release('The.Zone.of.Interest.2023.1080p.WEB-DL.H.264')], more: false }
        return { items: batch === 0 ? [onUc('looked-up')] : [], more: false }
      }),
    } as never
    return fixture
  }

  it('starts the download without a looked-up copy on an application-signed mobile storage [spec: downloads/hash-cache/shares/sign-in-without-look-ups]', async () => {
    const { deps, put } = await mobileLookingUpDeps({
      clientId: 'app',
      clientSecret: 'secret',
      refreshToken: '{"deviceId":"d","token":"t","expiresAt":1}',
    })
    await put(requestRecord({ status: 'approved' }))
    expect(await fulfilRequest(deps, env, 'request-1')).toMatchObject({
      kind: 'started',
      downloadIds: ['download-1'],
    })
    expect(copyShareByDigests).not.toHaveBeenCalled()
  })

  it('tries the looked-up copy on a web-signed mobile storage [spec: downloads/hash-cache/shares/sign-in-without-look-ups]', async () => {
    vi.mocked(copyShareByDigests).mockResolvedValue({ transferId: 'transfer-1' })
    const { deps, put } = await mobileLookingUpDeps({ cookieCloud: true })
    await put(requestRecord({ status: 'approved' }))
    expect(await fulfilRequest(deps, env, 'request-1')).toMatchObject({
      kind: 'started',
      transferIds: ['transfer-1'],
    })
    expect(vi.mocked(copyShareByDigests).mock.calls[0]?.[2].release.id).toBe('looked-up')
  })
})

describe('automatic fulfilment when the target storage is full', () => {
  const STORAGE_GB = 1024 ** 3

  function storageOf(capacityBytes: number | null) {
    return {
      ...SHARE_STORAGE,
      id: 'storage-full',
      name: 'Quark',
      kind: 's3' as const,
      capacityBytes,
      isDefault: true,
    }
  }

  function withStorage(
    deps: Deps,
    options: { capacityBytes: number | null; usedBytes?: number; usageThrows?: boolean },
  ) {
    const storage = storageOf(options.capacityBytes)
    Object.assign(deps, {
      storagesRepo: {
        getDefault: vi.fn(async () => storage),
        getEnabled: vi.fn(async () => storage),
        listEnabled: vi.fn(async () => [storage]),
      },
      libraryVideoItems: {
        usage: vi.fn(async () => {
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
        }),
      },
    })
  }

  it('[spec: downloads/tasks/routing/refused-when-storage-full] refuses to start a request download and settles it when the storage has no room', async () => {
    const notifications = await import('./notifications')
    const told = vi.spyOn(notifications, 'notifyRequest').mockResolvedValue()
    const { deps, put, record } = createDeps({
      releases: {
        'The Zone of Interest 2023': [release('The.Zone.of.Interest.2023.1080p.WEB-DL.AAC.H.264')],
      },
    })
    withStorage(deps, { capacityBytes: 10 * STORAGE_GB, usedBytes: 8 * STORAGE_GB })
    await put(requestRecord())

    expect(await fulfilRequest(deps, env, 'request-1')).toEqual({ kind: 'failed', message: 'storage-full' })
    expect(startStreamingDownload).not.toHaveBeenCalled()
    const settled = await record('request-1')
    expect(settled).toMatchObject({ fulfilment: 'failed', fulfilmentMessage: 'storage-full' })
    expect(settled?.nextSearchAt).toBeGreaterThan(NOW)
    expect(told).toHaveBeenCalledTimes(1)

    expect(await fulfilRequest(deps, env, 'request-1')).toEqual({ kind: 'failed', message: 'storage-full' })
    expect(startStreamingDownload).not.toHaveBeenCalled()
    expect(told).toHaveBeenCalledTimes(1)
    told.mockRestore()
  })

  it('[spec: downloads/tasks/routing/refused-when-storage-full] refuses an unknown-size release only while the storage is already full', async () => {
    const full = createDeps({
      releases: {
        'The Zone of Interest 2023': [release('The.Zone.of.Interest.2023.1080p.WEB-DL.AAC.H.264', { size: null })],
      },
    })
    withStorage(full.deps, { capacityBytes: 10 * STORAGE_GB, usedBytes: 10 * STORAGE_GB })
    await full.put(requestRecord())
    expect(await fulfilRequest(full.deps, env, 'request-1')).toEqual({ kind: 'failed', message: 'storage-full' })
    expect(startStreamingDownload).not.toHaveBeenCalled()

    const roomy = createDeps({
      releases: {
        'The Zone of Interest 2023': [release('The.Zone.of.Interest.2023.1080p.WEB-DL.AAC.H.264', { size: null })],
      },
    })
    withStorage(roomy.deps, { capacityBytes: 10 * STORAGE_GB, usedBytes: 9 * STORAGE_GB })
    await roomy.put(requestRecord())
    expect(await fulfilRequest(roomy.deps, env, 'request-1')).toEqual({ kind: 'started', downloadIds: ['download-1'] })
    expect(startStreamingDownload).toHaveBeenCalledOnce()
  })

  it('[spec: downloads/tasks/routing/refused-when-storage-full] settles a storage-full refusal raised while starting the download', async () => {
    const { deps, put, record } = createDeps({
      releases: {
        'The Zone of Interest 2023': [release('The.Zone.of.Interest.2023.1080p.WEB-DL.AAC.H.264')],
      },
    })
    await put(requestRecord())
    vi.mocked(startStreamingDownload).mockRejectedValueOnce(
      new StorageFullError({ storageName: 'Quark', usedBytes: 10, totalBytes: 10, releaseBytes: null }),
    )
    expect(await fulfilRequest(deps, env, 'request-1')).toEqual({ kind: 'failed', message: 'storage-full' })
    expect(await record('request-1')).toMatchObject({ fulfilment: 'failed', fulfilmentMessage: 'storage-full' })
  })

  it('[spec: downloads/tasks/routing/refused-when-storage-full] starts a request download when the storage has room or its usage is unreadable', async () => {
    const roomy = createDeps({
      releases: {
        'The Zone of Interest 2023': [release('The.Zone.of.Interest.2023.1080p.WEB-DL.AAC.H.264')],
      },
    })
    withStorage(roomy.deps, { capacityBytes: 10 * STORAGE_GB, usedBytes: 2 * STORAGE_GB })
    await roomy.put(requestRecord())
    expect(await fulfilRequest(roomy.deps, env, 'request-1')).toEqual({ kind: 'started', downloadIds: ['download-1'] })

    for (const options of [
      { capacityBytes: null, usedBytes: 20 * STORAGE_GB },
      { capacityBytes: 10 * STORAGE_GB, usedBytes: 20 * STORAGE_GB, usageThrows: true },
    ]) {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      const unreadable = createDeps({
        releases: {
          'The Zone of Interest 2023': [release('The.Zone.of.Interest.2023.1080p.WEB-DL.AAC.H.264')],
        },
      })
      withStorage(unreadable.deps, options)
      await unreadable.put(requestRecord())
      expect(await fulfilRequest(unreadable.deps, env, 'request-1')).toEqual({
        kind: 'started',
        downloadIds: ['download-1'],
      })
      warn.mockRestore()
    }
  })
})

describe('books catalogued under a romanized title [spec: requests/romanized-book-titles]', () => {
  const HLM_ID = '01a27d5f-3afe-7a2c-bd26-801342ebf47a'
  const HLM = `airmeta:book:${HLM_ID}`
  const hlmWork = () =>
    bookWork({
      requestedId: HLM_ID,
      airmetaId: HLM_ID,
      title: 'Hong lou meng',
      originalTitle: 'Hong lou meng',
      authors: [
        {
          airmetaId: 'ol-OL333A',
          id: 'OL333A',
          name: 'Tsʻao, Hsüeh-chʻin.',
          names: [{ value: 'Cao Xueqin', locale: null, primary: true }],
        },
      ],
      firstPublishYear: 1900,
      editions: [
        ...Array.from({ length: 5 }, (_, index) => ({
          key: `hlm-zh-${index}`,
          title: '紅樓夢',
          year: null,
          isbn13: null,
          language: 'chi',
        })),
        ...Array.from({ length: 40 }, (_, index) => ({
          key: `hlm-main-${index}`,
          title: 'Hong lou meng',
          year: null,
          isbn13: null,
          language: 'chi',
        })),
        ...Array.from({ length: 2 }, (_, index) => ({
          key: `hlm-en-${index}`,
          title: 'Dream of the red chamber',
          year: null,
          isbn13: null,
          language: 'eng',
        })),
        ...Array.from({ length: 2 }, (_, index) => ({
          key: `hlm-en-the-${index}`,
          title: 'The dream of the red chamber',
          year: null,
          isbn13: null,
          language: 'eng',
        })),
        { key: 'hlm-monkey', title: 'Monkey', year: null, isbn13: null, language: 'eng' },
        ...Array.from({ length: 2 }, (_, index) => ({
          key: `hlm-vol-${index}`,
          title: '紅樓夢 第16冊',
          year: null,
          isbn13: null,
          language: 'chi',
        })),
      ],
    })

  it('finds and starts a release named by the real titles of a book catalogued under a romanized title', async () => {
    const { deps, put, record, searches } = createDeps({
      releases: {
        'Dream of the red chamber': [
          release('Hung lou Meng - The Dream of the Red Chamber [eBook] PDF'),
          release('Cao Xueqin - Dream of the Red Chamber / Story of Stone (9 books) ...'),
          release('Cao Xueqin - The Dream of the Red Chamber.epub'),
        ],
      },
    })
    deps.composedBooks = { read: async () => hlmWork() } as never
    await put(requestRecord({ id: 'book', mediaKey: HLM }))

    expect(await fulfilRequest(deps, env, 'book')).toEqual({ kind: 'started', downloadIds: ['download-1'] })
    expect(searches.map(({ query }) => query)).toEqual([
      'Hong lou meng Tsʻao, Hsüeh-chʻin.',
      '红楼梦',
      'Dream of the red chamber',
    ])
    expect(vi.mocked(startStreamingDownload).mock.calls.at(-1)?.[4]).toMatchObject({
      title: 'Cao Xueqin - The Dream of the Red Chamber.epub',
    })
    expect((await record('book'))?.release?.title).toBe('Cao Xueqin - The Dream of the Red Chamber.epub')
  })

  it('asks only the real titles and waits when nothing matches, refusing another book or author', async () => {
    const main = 'Hong lou meng Tsʻao, Hsüeh-chʻin.'
    const { deps, put, record, searches } = createDeps()
    deps.composedBooks = { read: async () => hlmWork() } as never
    await put(requestRecord({ id: 'book', mediaKey: HLM }))

    expect(await fulfilRequest(deps, env, 'book')).toEqual({ kind: 'waiting', message: 'no-release' })
    const queries = searches.map(({ query }) => query)
    expect([...new Set(queries)]).toEqual([main, '红楼梦', 'Dream of the red chamber', '紅樓夢', `${main} audiobook`])
    expect([...new Set(queries.filter((query) => query !== `${main} audiobook`))]).toEqual([
      main,
      '红楼梦',
      'Dream of the red chamber',
      '紅樓夢',
    ])
    expect((await record('book'))?.fulfilmentMessage).toBe('no-release')

    const refused = createDeps({
      releases: {
        红楼梦: [release('Cao Xueqin - Monkey.epub')],
        'Dream of the red chamber': [release('Dream of the Red Chamber - Other Author.epub')],
      },
    })
    refused.deps.composedBooks = { read: async () => hlmWork() } as never
    await refused.put(requestRecord({ id: 'book', mediaKey: HLM }))
    expect(await fulfilRequest(refused.deps, env, 'book')).toEqual({ kind: 'waiting', message: 'no-release' })
    expect(vi.mocked(startStreamingDownload)).not.toHaveBeenCalled()
  })

  it('asks a book with a Chinese original title by its native title first, then the Latin names it knows', async () => {
    const BAIYE_ID = '01a27d5f-3afe-7a2c-bd26-801342ebf47b'
    const BAIYE = `airmeta:book:${BAIYE_ID}`
    const baiyeWork = () =>
      bookWork({
        requestedId: BAIYE_ID,
        airmetaId: BAIYE_ID,
        title: 'Bai ye xing',
        originalTitle: '白夜行',
        authors: [
          {
            airmetaId: 'ol-OL444A',
            id: 'OL444A',
            name: '東野圭吾',
            names: [{ value: 'Keigo Higashino', locale: 'en', primary: true }],
          },
        ],
        firstPublishYear: 1999,
        editions: Array.from({ length: 2 }, (_, index) => ({
          key: `baiye-${index}`,
          title: 'Bai ye xing',
          year: null,
          isbn13: null,
          language: 'chi',
        })),
      })
    const planFixture = createDeps()
    planFixture.deps.composedBooks = { read: async () => baiyeWork() } as never
    const plan = await planFixture.deps.mediaKinds.book.acquisition.searchPlan(
      planFixture.deps,
      { mediaKey: BAIYE, seasonNumber: null },
      { bookFormat: 'ebook' },
    )
    const extras = plan.inputs
      .filter((input) => !input.broadFallback)
      .slice(1)
      .map(({ query }) => query)
    expect(extras).toHaveLength(3)
    expect(extras[0]).toBe('白夜行')
    expect(extras).toEqual(['白夜行', 'Bai ye xing Keigo Higashino', 'Bai ye xing 东野圭吾'])

    const { deps, put, record } = createDeps({
      releases: { 白夜行: [release('东野圭吾 - 白夜行.epub')] },
    })
    deps.composedBooks = { read: async () => baiyeWork() } as never
    await put(requestRecord({ id: 'book', mediaKey: BAIYE }))
    expect(await fulfilRequest(deps, env, 'book')).toEqual({ kind: 'started', downloadIds: ['download-1'] })
    expect((await record('book'))?.release?.title).toBe('东野圭吾 - 白夜行.epub')
  })
})
