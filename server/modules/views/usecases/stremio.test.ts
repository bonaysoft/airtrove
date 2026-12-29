import type { Env } from '@server/env'
import type { DownloadRecord, DownloadStatus } from '@server/modules/acquisition'
import type { StreamLayout } from '@server/modules/acquisition/domain/download-stream'
import type { AppTokenRecord } from '@server/modules/identity'
import type { MediaFileRecord } from '@server/modules/library'
import { type LiveTicket, verifyStremioTicket } from '@server/modules/library/usecases/stremio-ticket'
import { createMemorySiteSettings } from '@server/modules/platform'
import { encryptConnectorPayload } from '@server/modules/platform/domain/connector-credentials'
import { memoryItemCards } from '@server/test-support/item-cards'
import { testMediaKinds } from '@server/test-support/media-kinds'
import { registrationWith } from '@server/test-support/site-settings'
import { DEFAULT_FULFILMENT_RULES, type FulfilmentRules } from '@shared/fulfilment-rules'
import type { IndexerSearchItem, IndexerServedKind } from '@shared/types/acquisition'
import { describe, expect, it, vi } from 'vitest'
import type { Deps } from './deps'
import {
  authenticateStremioToken,
  getStremioToken,
  LIVE_CANDIDATE_LIMIT,
  LiveStreamLimitError,
  listStremioStreams,
  openCachedFile,
  openLiveStream,
  readStremioToken,
  resetStremioToken,
  StreamQueuedError,
  StremioFileNotFoundError,
} from './stremio'

const secret = '0123456789abcdef0123456789abcdef'
const links = { play: 'https://app.test/stremio/t/play', live: 'https://app.test/stremio/t/live' }
const env = {
  PUBLIC_APP_ORIGIN: 'https://app.test',
  authSecret: 'unit-test-better-auth-secret-0123456789abcdef',
  downloadResourceRefSecret: secret,
  settings: { downloaderOrder: [], pauseLimitMinutes: 30 } as unknown as Env['settings'],
} as Env
const HASH_A = 'a'.repeat(40)
const HASH_B = 'b'.repeat(40)
const PAUSED_AT = '2026-12-01T00:00:00.000Z'
const layout: StreamLayout = {
  pieceLength: 16,
  pieceCount: 5,
  totalLength: 70,
  files: [
    { fileIdx: 0, path: 'Sintel/poster.jpg', offset: 0, length: 10 },
    { fileIdx: 1, path: 'Sintel/Sintel.mp4', offset: 10, length: 60 },
  ],
}

function tokensRepo() {
  const rows = new Map<string, AppTokenRecord>()
  return {
    rows,
    getToken: async (_kind: string, userId: string) => rows.get(userId) ?? null,
    findTokenUser: async (_kind: string, hash: string) =>
      [...rows.values()].find((row) => row.secretHash === hash)?.userId ?? null,
    replaceToken: async (_kind: string, record: AppTokenRecord) => void rows.set(record.userId, record),
    ensureToken: async (_kind: string, record: AppTokenRecord) => {
      if (!rows.has(record.userId)) rows.set(record.userId, record)
      return rows.get(record.userId) as AppTokenRecord
    },
    rehashToken: async (id: string, secretHash: string) => {
      for (const row of rows.values()) if (row.id === id) row.secretHash = secretHash
    },
  }
}

function fixture(
  input: {
    files?: MediaFileRecord[]
    archivedHashes?: string[]
    releases?: Partial<IndexerSearchItem>[]
    indexers?: Array<{
      id: string
      kind: 'knaben'
      serves: IndexerServedKind[]
      releases: Partial<IndexerSearchItem>[]
    }>
    rules?: Partial<FulfilmentRules['video']>
    found?: { kind: 'movie' | 'tv'; tmdbId: number; title: string; originalTitle: null; year: string | null } | null
    downloads?: DownloadRecord[]
    layout?: StreamLayout | null
  } = {},
) {
  const downloads: DownloadRecord[] = [...(input.downloads ?? [])]
  const found =
    input.found === undefined
      ? { kind: 'movie' as const, tmdbId: 45745, title: 'Sintel', originalTitle: null, year: '2010' }
      : input.found
  const indexerRows = input.indexers ?? [
    {
      id: 'knaben',
      kind: 'knaben' as const,
      serves: ['movie', 'tv'] as IndexerServedKind[],
      releases: input.releases ?? [],
    },
  ]
  const search = vi.fn(async (config: { id?: string }) => {
    const row = indexerRows.find((candidate) => candidate.id === config.id) ?? indexerRows[0]
    return (row?.releases ?? []).map(release)
  })
  const assignTask = vi.fn(async () => ({ delivered: true, queued: false }))
  const pauseTask = vi.fn(async () => ({ delivered: true }))
  const selfHosted = { id: 'downloader-1', kind: 'agent', enabled: true, node: { id: 'node-1' }, nodes: [] }
  const deps = {
    appPasswordsRepo: tokensRepo(),
    siteSettings: createMemorySiteSettings(
      input.rules
        ? {
            fulfilment_rules: {
              ...DEFAULT_FULFILMENT_RULES,
              video: { ...DEFAULT_FULFILMENT_RULES.video, ...input.rules },
            },
          }
        : {},
    ),
    mediaFilesRepo: { list: vi.fn(async () => ({ items: input.files ?? [], total: input.files?.length ?? 0 })) },
    itemCards: memoryItemCards(
      found
        ? [
            {
              kind: found.kind,
              id: found.tmdbId,
              title: found.title,
              originalTitle: found.title,
              ...(found.year ? { releaseYear: found.year } : {}),
            },
          ]
        : [],
    ),
    libraryCatalog: { knows: vi.fn(async () => true), describe: vi.fn(async () => ['title-item']) },
    mediaSourcesRepo: { findEnabled: async () => null },
    metadataCloud: { baseUrl: () => 'https://tmdb.app.test', providers: async () => ['tmdb'] },
    mediaProvider: {
      findByImdbId: vi.fn(async () => found),
      summary: vi.fn(async (_source: unknown, kind: 'movie' | 'tv', id: number) => ({
        id,
        kind,
        title: found?.title ?? '',
        originalTitle: found?.title ?? '',
        releaseYear: found?.year ?? null,
        posterUrl: null,
      })),
      imdbId: vi.fn(async () => null),
      season: vi.fn(async () => ({ episodeCount: 10, episodes: [] })),
    },
    indexersRepo: {
      listEnabled: async () => indexerRows.map((row) => ({ id: row.id, kind: row.kind, config: { id: row.id } })),
    },
    indexerGateways: {
      knaben: {
        capabilities: async (config: { id?: string }) => ({
          kinds: indexerRows.find((row) => row.id === config.id)?.serves ?? [],
          reach: 'public',
          routed: false,
        }),
        search,
      },
    },
    downloadsRepo: {
      get: async (userId: string, id: string) => downloads.find((d) => d.userId === userId && d.id === id) ?? null,
      findById: async (id: string) => downloads.find((d) => d.id === id) ?? null,
      listForMedia: async (mediaKeys: readonly string[], statuses: readonly DownloadStatus[]) =>
        downloads.filter((d) => mediaKeys.includes(d.resourceKey) && statuses.includes(d.status)),
      findByIdempotency: async (userId: string, key: string) =>
        downloads.find((d) => d.userId === userId && d.idempotencyKey === key) ?? null,
      listByIdempotencyPrefix: async (userId: string, prefix: string, statuses?: readonly DownloadStatus[]) =>
        downloads.filter(
          (d) =>
            d.userId === userId && d.idempotencyKey.startsWith(prefix) && (!statuses || statuses.includes(d.status)),
        ),
      create: async (record: DownloadRecord) => {
        downloads.push(record)
        return true
      },
      update: async (_userId: string, id: string, _at: string, patch: Partial<DownloadRecord>) => {
        const index = downloads.findIndex((d) => d.id === id)
        downloads[index] = { ...(downloads[index] as DownloadRecord), ...patch }
        return downloads[index]
      },
    },
    requestsRepo: { listByDownloads: async () => [] },
    membersRepo: { get: async () => null },
    downloadUploadsRepo: { listByDownload: async () => [], infoHashesOf: async () => input.archivedHashes ?? [] },
    downloadersRepo: {
      listEnabled: async () => [selfHosted],
      get: async () => selfHosted,
      getEnabled: async () => selfHosted,
    },
    storagesRepo: { getDefault: async () => ({ id: 'storage-1' }) },
    downloaderHub: {
      getStatus: async () => ({ online: true }),
      assignTask,
      pauseTask,
      getStreamLayout: vi.fn(async () => (input.layout === undefined ? layout : input.layout)),
      waitForPiece: vi.fn(async () => 'timeout'),
    },
    streamBuffer: { hasPiece: async () => false, readPiece: async () => null },
    mediaKinds: testMediaKinds,
  } as unknown as Deps
  return { deps, downloads, search, assignTask, pauseTask }
}

describe('the Stremio addon token', () => {
  it('is created once, shown again, and replaced by a reset', async () => {
    const { deps } = fixture()
    const token = await getStremioToken(deps, secret, 'user-1')
    expect(await getStremioToken(deps, secret, 'user-1')).toBe(token)
    expect(await authenticateStremioToken(deps, token)).toBe('user-1')

    const { id, token: reset } = await resetStremioToken(deps, secret, 'user-1')
    expect(reset).not.toBe(token)
    expect(await readStremioToken(deps, secret, 'user-1', id)).toBe(reset)
    expect(await readStremioToken(deps, secret, 'user-2', id)).toBeNull()
    expect(await authenticateStremioToken(deps, token)).toBeNull()
    expect(await authenticateStremioToken(deps, reset)).toBe('user-1')
    expect(await authenticateStremioToken(deps, 'short')).toBeNull()
    const stored = (deps.appPasswordsRepo as unknown as ReturnType<typeof tokensRepo>).rows.get('user-1')
    expect(JSON.stringify(stored)).not.toContain(reset)
  })

  it('rehashes the stored token when the signing secret changes', async () => {
    const { deps } = fixture()
    const oldSecret = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
    const oldToken = await getStremioToken(deps, oldSecret, 'user-1')
    expect(await authenticateStremioToken(deps, oldToken)).toBe('user-1')

    const newToken = await getStremioToken(deps, secret, 'user-1')
    expect(newToken).not.toBe(oldToken)
    expect(await authenticateStremioToken(deps, newToken)).toBe('user-1')
    expect(await authenticateStremioToken(deps, oldToken)).toBeNull()
  })
})

describe('the streams of a title', () => {
  it('offers what the media index holds as cached, played through a signed link', async () => {
    const { deps, search } = fixture({ files: [mediaFile()] })
    const streams = await listStremioStreams(deps, secret, { userId: 'user-1', type: 'movie', id: 'tt1727587', links })
    expect(streams).toEqual([
      {
        name: 'Airtrove\n⚡ 已缓存',
        description: '⚡ 已缓存 · 1080p WEB-DL\nSintel (2010).mkv',
        url: expect.stringMatching(/^https:\/\/app\.test\/stremio\/t\/play\//),
        behaviorHints: {
          bingeGroup: 'cached-1080p',
          notWebReady: true,
          filename: 'Sintel (2010).mkv',
          videoSize: 60,
        },
      },
    ])
    const ticket = await verifyStremioTicket(secret, streams[0]?.url.split('/').pop() as string)
    expect(ticket).toMatchObject({ kind: 'play', userId: 'user-1', storageId: 'storage-1', objectKey: 'library/a.mkv' })
    expect(search).toHaveBeenCalled()
    expect(deps.mediaFilesRepo.list).toHaveBeenCalledWith({ imdbId: 'tt1727587', page: 1, pageSize: 20 })
  })

  it('offers the other releases after the cached one, never the cached release again [spec: stremio/cached-with-alternatives]', async () => {
    const { deps } = fixture({
      files: [mediaFile()],
      archivedHashes: [HASH_A],
      releases: [
        { title: 'Sintel 2010 1080p WEB-DL x264', infoHash: HASH_A, seeders: 90 },
        { title: 'Sintel 2010 720p WEB-DL x264', infoHash: HASH_B, seeders: 20 },
      ],
    })
    const streams = await listStremioStreams(deps, secret, { userId: 'user-1', type: 'movie', id: 'tt1727587', links })
    expect(streams.map((stream) => stream.name)).toEqual(['Airtrove\n⚡ 已缓存', 'Airtrove\n▶ 边下边播'])
    expect(await verifyStremioTicket(secret, streams[1]?.url.split('/').pop() as string)).toMatchObject({
      kind: 'live',
      infoHash: HASH_B,
    })
  })

  it('offers only what the drive holds, searching nothing, while no downloader is set up [spec: stremio/no-downloader]', async () => {
    const { deps, search } = fixture({ files: [mediaFile()], releases: [{ title: 'Sintel.2010.1080p.WEB-DL.H.264' }] })
    const unjoined = { id: 'downloader-1', kind: 'agent', enabled: true, node: null, nodes: [] }
    Object.assign(deps.downloadersRepo, { listEnabled: async () => [unjoined] })

    const streams = await listStremioStreams(deps, secret, { userId: 'user-1', type: 'movie', id: 'tt1727587', links })

    expect(streams.map((stream) => stream.url.startsWith(links.play))).toEqual([true])
    expect(search).not.toHaveBeenCalled()
  })

  it('keeps the cached stream when the indexers cannot be searched', async () => {
    const { deps, search } = fixture({ files: [mediaFile()] })
    search.mockRejectedValue(new Error('indexer down'))
    const streams = await listStremioStreams(deps, secret, { userId: 'user-1', type: 'movie', id: 'tt1727587', links })
    expect(streams.map((stream) => stream.name)).toEqual(['Airtrove\n⚡ 已缓存'])
  })

  it('looks an episode up by its season and episode, and skips films under the same id', async () => {
    const { deps } = fixture({
      files: [mediaFile({ mediaType: 'movie' }), mediaFile({ mediaType: 'series', fileName: 'GoT.S01E02.mp4' })],
    })
    const streams = await listStremioStreams(deps, secret, {
      userId: 'user-1',
      type: 'series',
      id: 'tt0944947:1:2',
      links,
    })
    expect(streams).toHaveLength(1)
    expect(streams[0]?.behaviorHints).not.toHaveProperty('notWebReady')
    expect(deps.mediaFilesRepo.list).toHaveBeenCalledWith({
      imdbId: 'tt0944947',
      seasonNumber: 1,
      episodeNumber: 2,
      page: 1,
      pageSize: 20,
    })
  })

  it('otherwise offers the best releases allowed by the fulfilment rules, to stream while they download', async () => {
    const releases = [
      { title: 'Sintel 2010 720p WEBRip', infoHash: HASH_A, seeders: 20 },
      { title: 'Sintel 2010 1080p BluRay', magnetUrl: `magnet:?xt=urn:btih:${HASH_B.toUpperCase()}&dn=x`, seeders: 9 },
      { title: 'Sintel 2010 1080p duplicate', infoHash: HASH_B, seeders: 6 },
      { title: 'Sintel 2010 1080p no hash', downloadUrl: 'https://indexer.test/x.torrent', seeders: 99 },
      ...Array.from({ length: 6 }, (_, i) => ({
        title: `Sintel 2010 720p extra ${i}`,
        infoHash: `${i}`.repeat(40),
        seeders: 10 + i,
      })),
    ]
    const { deps, search } = fixture({ releases })
    const streams = await listStremioStreams(deps, secret, { userId: 'user-1', type: 'movie', id: 'tt1727587', links })
    expect(search).toHaveBeenCalledWith(
      { id: 'knaben' },
      expect.objectContaining({ query: 'Sintel 2010', imdbId: 'tt1727587', tmdbId: 45745, kind: 'movie' }),
    )
    expect(streams).toHaveLength(LIVE_CANDIDATE_LIMIT)
    expect(streams[0]).toMatchObject({
      name: 'Airtrove\n▶ 边下边播',
      description: '▶ 边下边播 · 1080p BluRay · 👤 9\nSintel 2010 1080p BluRay',
      url: expect.stringMatching(/^https:\/\/app\.test\/stremio\/t\/live\//),
      behaviorHints: { notWebReady: true },
    })
    expect(await verifyStremioTicket(secret, streams[0]?.url.split('/').pop() as string)).toMatchObject({
      kind: 'live',
      userId: 'user-1',
      infoHash: HASH_B,
      mediaKey: 'tmdb:movie:45745',
      season: null,
      episode: null,
    })
    expect(await verifyStremioTicket(secret, streams[1]?.url.split('/').pop() as string)).toMatchObject({
      magnet: `magnet:?xt=urn:btih:${HASH_A}`,
    })
  })

  it('follows the fulfilment rules and indexer priority, in the order automatic fulfilment picks [spec: stremio/release-rules]', async () => {
    const HASH_C = 'c'.repeat(40)
    const HASH_D = 'd'.repeat(40)
    const { deps, search } = fixture({
      rules: {
        tiers: ['2160p-hdr', '1080p', null],
        preferBrowserPlayable: true,
        minSeeders: 5,
        excludedWords: ['CAM'],
      },
      indexers: [
        {
          id: 'music-only',
          kind: 'knaben',
          serves: ['album', 'song'],
          releases: [{ title: 'Sintel 2010 2160p HDR WEB-DL', infoHash: '9'.repeat(40), seeders: 999 }],
        },
        {
          id: 'primary',
          kind: 'knaben',
          serves: ['movie', 'tv'],
          releases: [
            { title: 'Sintel 2010 1080p CAM', infoHash: '1'.repeat(40), seeders: 500 },
            { title: 'Sintel 2010 720p WEB-DL', infoHash: '2'.repeat(40), seeders: 400 },
            { title: 'Sintel 2010 1080p WEB-DL', infoHash: '3'.repeat(40), seeders: 2 },
            { title: 'Sintel Returns 2024 2160p HDR WEB-DL', infoHash: 'e'.repeat(40), seeders: 900 },
            { title: 'Sintel 2010 1080p WEB-DL x264 AAC', infoHash: HASH_A, seeders: 10 },
            { title: 'Sintel 2010 1080p WEB-DL x265', infoHash: HASH_B, seeders: 30 },
            { title: 'Sintel 2010 2160p HDR WEB-DL x265', infoHash: HASH_C, seeders: 8 },
          ],
        },
        {
          id: 'secondary',
          kind: 'knaben',
          serves: ['movie', 'tv'],
          releases: [{ title: 'Sintel 2010 2160p HDR WEB-DL', infoHash: HASH_D, seeders: 999 }],
        },
      ],
    })
    const streams = await listStremioStreams(deps, secret, { userId: 'user-1', type: 'movie', id: 'tt1727587', links })
    const hashes = await Promise.all(
      streams.map(
        async (s) => ((await verifyStremioTicket(secret, s.url.split('/').pop() as string)) as LiveTicket).infoHash,
      ),
    )
    expect(hashes).toEqual([HASH_D, HASH_C, HASH_A, HASH_B])
    expect(search).toHaveBeenCalledTimes(2)
    expect(search).toHaveBeenCalledWith({ id: 'secondary' }, expect.anything())
    expect(search).toHaveBeenCalledWith({ id: 'primary' }, expect.anything())
  })

  it('offers an active download first and reuses it without starting a duplicate [spec: stremio/active-download]', async () => {
    const active = download({
      id: 'dl-active',
      userId: 'user-1',
      idempotencyKey: 'request:req-1',
      resourceKey: 'tmdb:movie:45745',
      infoHash: HASH_A,
      spec: { sourceType: 'magnet', uri: `magnet:?xt=urn:btih:${HASH_A}`, title: 'Sintel 2010 1080p BluRay' },
      status: 'running',
    })
    const f = fixture({
      downloads: [active],
      releases: [
        { title: 'Sintel 2010 1080p BluRay', infoHash: HASH_A, seeders: 50 },
        { title: 'Sintel 2010 1080p WEB-DL', infoHash: HASH_B, seeders: 20 },
      ],
    })
    const streams = await listStremioStreams(f.deps, secret, {
      userId: 'user-1',
      type: 'movie',
      id: 'tt1727587',
      links,
    })
    expect(streams).toHaveLength(2)
    expect(streams[0]).toMatchObject({
      name: 'Airtrove\n▶ 正在下载',
      description: '▶ 正在下载 · 1080p BluRay\nSintel 2010 1080p BluRay',
    })
    expect(streams[1]?.name).toBe('Airtrove\n▶ 边下边播')

    const ticket = (await verifyStremioTicket(secret, streams[0]?.url.split('/').pop() as string)) as LiveTicket
    expect(ticket.downloadId).toBe('dl-active')
    const timing = { filesWaitMs: 0, filesPollMs: 0, pieceWaitMs: 1, layoutWaitMs: 0, layoutPollMs: 0 }
    await expect(openLiveStream(f.deps, env, secret, { ticket, limit: 2 }, timing)).rejects.toMatchObject({
      reason: 'piece-timeout',
    })
    expect(f.downloads).toHaveLength(1)
    expect(f.assignTask).not.toHaveBeenCalled()
  })

  it('offers only what the drive holds, and starts no download, on an instance without the stream buffer [spec: downloads/streaming/off-without-buffer]', async () => {
    const active = download({
      id: 'dl-active',
      userId: 'user-1',
      resourceKey: 'tmdb:movie:45745',
      infoHash: HASH_A,
      spec: { sourceType: 'magnet', uri: `magnet:?xt=urn:btih:${HASH_A}`, title: 'Sintel 2010 1080p BluRay' },
      status: 'running',
    })
    const f = fixture({ downloads: [active], releases: [{ title: 'Sintel 2010 1080p WEB-DL', infoHash: HASH_B }] })
    const deps = { ...f.deps, streamBuffer: undefined }
    expect(await listStremioStreams(deps, secret, { userId: 'user-1', type: 'movie', id: 'tt1727587', links })).toEqual(
      [],
    )
    expect(f.search).not.toHaveBeenCalled()

    const ticket: LiveTicket = {
      kind: 'live',
      userId: 'user-1',
      magnet: `magnet:?xt=urn:btih:${HASH_B}`,
      infoHash: HASH_B,
      mediaKey: 'tmdb:movie:45745',
      title: 'Sintel 2010',
      season: null,
      episode: null,
      exp: 0,
    }
    await expect(openLiveStream(deps, env, secret, { ticket, limit: 2 })).rejects.toMatchObject({
      reason: 'not-streamable',
    })
    expect(f.assignTask).not.toHaveBeenCalled()
    expect(f.downloads).toHaveLength(1)
  })

  it('offers nothing it cannot place', async () => {
    const read = (deps: Deps, type: string, id: string) =>
      listStremioStreams(deps, secret, { userId: 'user-1', type, id, links })
    expect(await read(fixture().deps, 'movie', 'not-an-id')).toEqual([])
    expect(await read(fixture({ found: null }).deps, 'movie', 'tt1')).toEqual([])
    const show = { kind: 'tv' as const, tmdbId: 1399, title: 'Game of Thrones', originalTitle: null, year: '2011' }
    expect(await read(fixture({ found: show }).deps, 'movie', 'tt1')).toEqual([])
    const wrongEpisode = fixture({
      found: show,
      releases: [{ title: 'Game of Thrones S01E03 1080p WEB-DL', infoHash: HASH_A, seeders: 10 }],
    })
    expect(await read(wrongEpisode.deps, 'series', 'tt0944947:1:2')).toEqual([])
    expect(wrongEpisode.search).toHaveBeenCalledWith(
      { id: 'knaben' },
      expect.objectContaining({ query: 'Game of Thrones S01E02' }),
    )
    expect(wrongEpisode.search).toHaveBeenCalledWith(
      { id: 'knaben' },
      expect.objectContaining({ query: 'Game of Thrones S01' }),
    )
    const failing = fixture()
    failing.search.mockRejectedValue(new Error('down'))
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    expect(await read(failing.deps, 'movie', 'tt1')).toEqual([])
  })
})

describe('playing a cached file', () => {
  const ticket = {
    kind: 'play' as const,
    userId: 'user-1',
    storageId: 'storage-1',
    objectKey: 'library/a.mkv',
    exp: 0,
  }

  it('redirects to a fresh link from a storage that has links', async () => {
    const createDownloadLink = vi.fn(async () => 'https://s3.example.test/library/a.mkv?signed')
    const locateUpload = vi.fn(async (_config: unknown, key: string) => key)
    const deps = await storageDeps({ s3: { createDownloadLink, locateUpload } })
    expect(await openCachedFile(deps, secret, ticket, { method: 'GET' })).toEqual({
      kind: 'redirect',
      location: 'https://s3.example.test/library/a.mkv?signed',
    })
    expect(createDownloadLink).toHaveBeenCalledWith(expect.anything(), {
      objectKey: 'library/a.mkv',
      expiresInSeconds: 3600,
    })
  })

  it('plays through the Worker from a storage without links, and says when the file is gone', async () => {
    const request = { url: 'https://drive.example.test/files/1?alt=media', headers: { Authorization: 'Bearer x' } }
    const proxied = new Response('bytes', { status: 206 })
    const fetch = vi.fn(async () => proxied)
    const gateway = {
      createDownloadRequest: vi.fn(async () => request),
      locateUpload: vi.fn(async () => 'files/1'),
    }
    const deps = { ...(await storageDeps({ s3: gateway })), storedFileProxy: { fetch } } as unknown as Deps
    expect(await openCachedFile(deps, secret, ticket, { method: 'GET', range: 'bytes=0-4' })).toEqual({
      kind: 'proxied',
      response: proxied,
    })
    expect(fetch).toHaveBeenCalledWith(request, { method: 'GET', range: 'bytes=0-4' })

    gateway.locateUpload.mockResolvedValue(null as unknown as string)
    await expect(openCachedFile(deps, secret, ticket, { method: 'GET' })).rejects.toMatchObject({
      reason: 'file-not-found',
    })
  })

  it('serves a Quark film offered only as HLS as a rewritten playlist read through the Worker', async () => {
    const link = (path: readonly number[]): string => `/stremio/t/play/ticket/hls/${path.join('.')}`
    const offer = {
      url: 'https://video.pds.quark.cn/film/master.m3u8?sign=SIGN',
      headers: { Cookie: '__pus=account-secret' },
      getOnly: true,
      hls: { domains: ['quark.cn'] },
    }
    const fetch = vi.fn(
      async (request: { url: string }, _init?: { method?: string; range?: string }): Promise<Response> => {
        if (request.url.endsWith('/film/master.m3u8?sign=SIGN')) {
          return new Response('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=800000\nlow/index.m3u8?sign=SIGN\n')
        }
        if (request.url.endsWith('/film/low/index.m3u8?sign=SIGN')) {
          return new Response(
            [
              '#EXTM3U',
              '#EXT-X-KEY:METHOD=AES-128,URI="https://keys.example.test/key?sign=SIGN"',
              '#EXTINF:6.0,',
              'seg-0.ts?sign=SIGN',
              '#EXT-X-ENDLIST',
            ].join('\n'),
          )
        }
        return new Response('segment bytes')
      },
    )
    const gateway = {
      createDownloadRequest: vi.fn(async () => offer),
      locateUpload: vi.fn(async () => 'film'),
    }
    const deps = { ...(await storageDeps({ s3: gateway })), storedFileProxy: { fetch } } as unknown as Deps

    const top = await openCachedFile(deps, secret, ticket, { method: 'GET', hls: link })
    expect(top).toEqual({
      kind: 'playlist',
      body: '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=800000\n/stremio/t/play/ticket/hls/0\n',
    })

    const variant = await openCachedFile(deps, secret, ticket, { method: 'GET', hls: link, path: [0] })
    expect(variant.kind).toBe('playlist')
    const body = variant.kind === 'playlist' ? variant.body : ''
    expect(body.split('\n').filter((line) => line.includes('/stremio/'))).toEqual([
      '#EXT-X-KEY:METHOD=AES-128,URI="/stremio/t/play/ticket/hls/0.0"',
      '/stremio/t/play/ticket/hls/0.1',
    ])
    expect(body).not.toMatch(/quark|sign=/)

    const segment = await openCachedFile(deps, secret, ticket, { method: 'GET', hls: link, path: [0, 1] })
    expect(segment.kind).toBe('proxied')
    const response = segment.kind === 'proxied' ? segment.response : new Response()
    expect(await response.text()).toBe('segment bytes')
  })
})

describe('streaming while downloading', () => {
  const ticket: LiveTicket = {
    kind: 'live',
    userId: 'user-1',
    magnet: `magnet:?xt=urn:btih:${HASH_A}`,
    infoHash: HASH_A,
    mediaKey: 'tmdb:movie:45745',
    title: 'Sintel 2010',
    season: null,
    episode: null,
    exp: 0,
  }
  const timing = { filesWaitMs: 0, filesPollMs: 0, pieceWaitMs: 1, layoutWaitMs: 0, layoutPollMs: 0 }

  it('starts a download indexed under the title and plays its largest video', async () => {
    const f = fixture()
    await expect(openLiveStream(f.deps, env, secret, { ticket, limit: 2 }, timing)).rejects.toMatchObject({
      reason: 'piece-timeout',
    })
    expect(f.downloads).toHaveLength(1)
    expect(f.downloads[0]).toMatchObject({
      idempotencyKey: `stremio:${HASH_A}:1`,
      resourceKey: 'tmdb:movie:45745',
      spec: { title: 'Sintel 2010' },
    })
    expect(f.deps.downloaderHub?.waitForPiece).toHaveBeenCalledWith(
      'downloader-1',
      expect.objectContaining({ fileIdx: 1 }),
    )

    await expect(openLiveStream(f.deps, env, secret, { ticket, limit: 2 }, timing)).rejects.toMatchObject({
      reason: 'piece-timeout',
    })
    expect(f.downloads).toHaveLength(1)
  })

  it('refuses a new stream once the user has the limit downloading', async () => {
    const running = [
      download({ id: 'd1', idempotencyKey: `stremio:${HASH_B}:1` }),
      download({ id: 'd2', idempotencyKey: `stremio:${'c'.repeat(40)}:1` }),
      download({ id: 'd3', idempotencyKey: 'other-download' }),
    ]
    const f = fixture({ downloads: running })
    const refused = openLiveStream(f.deps, env, secret, { ticket, limit: 2 }, timing)
    await expect(refused).rejects.toBeInstanceOf(LiveStreamLimitError)
    await expect(refused).rejects.toThrow('You already have 2 streams downloading')
    expect(f.downloads).toHaveLength(3)
    await expect(
      openLiveStream(f.deps, env, secret, { ticket: { ...ticket, infoHash: HASH_B }, limit: 2 }, timing),
    ).rejects.toMatchObject({ reason: 'piece-timeout' })
  })

  it('tries a release again after its last attempt failed', async () => {
    const f = fixture({ downloads: [download({ id: 'd1', idempotencyKey: `stremio:${HASH_A}:1`, status: 'failed' })] })
    await expect(openLiveStream(f.deps, env, secret, { ticket, limit: 2 }, timing)).rejects.toMatchObject({
      reason: 'piece-timeout',
    })
    expect(f.downloads.map((d) => d.idempotencyKey)).toEqual([`stremio:${HASH_A}:1`, `stremio:${HASH_A}:2`])
  })

  it("surfaces a running task's quota_exceeded abort, and a later play tries again", async () => {
    const aborting = fixture({
      layout: null,
      downloads: [download({ id: 'd-live', idempotencyKey: `stremio:${HASH_A}:1` })],
    })
    const abortRepo = aborting.deps.downloadsRepo as unknown as { get: () => Promise<DownloadRecord> }
    abortRepo.get = async () => download({ id: 'd-live', status: 'canceled', error: 'quota_exceeded' })
    await expect(openLiveStream(aborting.deps, env, secret, { ticket, limit: 2 }, timing)).rejects.toMatchObject({
      reason: 'quota-exceeded',
    })

    const aborted = download({
      id: 'd1',
      idempotencyKey: `stremio:${HASH_A}:1`,
      status: 'canceled',
      error: 'quota_exceeded',
    })
    const f = fixture({ downloads: [aborted] })
    await expect(openLiveStream(f.deps, env, secret, { ticket, limit: 2 }, timing)).rejects.toMatchObject({
      reason: 'piece-timeout',
    })
    expect(f.downloads.map((d) => d.idempotencyKey)).toEqual([`stremio:${HASH_A}:1`, `stremio:${HASH_A}:2`])
  })

  it('submits a hosted stream to the cloud queue rather than guessing its capacity, and a retry reuses it [spec: stremio/queued-stream]', async () => {
    const running = download({
      id: 'd1',
      downloaderId: 'hosted-1',
      idempotencyKey: `stremio:${HASH_B}:1`,
      status: 'running',
    })
    const f = fixture({ downloads: [running], layout: null })
    const hosted = {
      id: 'hosted-1',
      kind: 'hosted',
      enabled: true,
      nodes: [],
      attachment: { attachmentId: 'att_1', status: 'joined' },
    }
    const submitTask = vi.fn(async (_key: unknown, task: { downloadId: string }) => ({
      downloadId: task.downloadId,
      status: 'queued' as const,
      reason: 'account-limit' as const,
    }))
    Object.assign(f.deps as unknown as Record<string, unknown>, {
      downloadersRepo: { listEnabled: async () => [hosted], get: async () => hosted },
      siteSettings: createMemorySiteSettings({
        cloud_registration: {
          ...registrationWith(null),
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
      licensing: { cloud: { submitTask } },
    })
    const hostedEnv = { ...env, connectorCredentialsSecret: secret } as Env
    Object.assign(f.deps.downloadsRepo, {
      listAutoRoutedInQueue: async () => f.downloads.filter((d) => d.status === 'queued' && d.isAutoRouted),
    })

    await expect(openLiveStream(f.deps, hostedEnv, secret, { ticket, limit: 2 }, timing)).rejects.toBeInstanceOf(
      StreamQueuedError,
    )
    expect(f.assignTask).not.toHaveBeenCalled()
    expect(submitTask).toHaveBeenCalledOnce()
    expect(submitTask.mock.calls[0]?.[1]).toMatchObject({
      serviceEndpoint: 'https://cloud.test/v1/hosted-download',
      attachmentId: 'att_1',
    })
    const queued = f.downloads.find((d) => d.idempotencyKey === `stremio:${HASH_A}:1`)
    expect(queued).toMatchObject({ status: 'queued', queueReason: 'account-limit' })

    await expect(openLiveStream(f.deps, hostedEnv, secret, { ticket, limit: 2 }, timing)).rejects.toBeInstanceOf(
      StreamQueuedError,
    )
    expect(f.downloads.filter((d) => d.idempotencyKey.startsWith(`stremio:${HASH_A}:`))).toHaveLength(1)
    expect(submitTask).toHaveBeenCalledOnce()
  })

  it("pauses the user's other running streams, never another user's, and resumes a paused release picked again [spec: stremio/switch-release]", async () => {
    const earlier = download({ id: 'd-a', idempotencyKey: `stremio:${HASH_A}:1`, infoHash: HASH_A })
    const othersStream = download({ id: 'd-other', userId: 'user-2', idempotencyKey: `stremio:${HASH_B}:1` })
    const f = fixture({ downloads: [earlier, othersStream], layout: null })
    const second = { ...ticket, magnet: `magnet:?xt=urn:btih:${HASH_B}`, infoHash: HASH_B }

    await expect(openLiveStream(f.deps, env, secret, { ticket: second, limit: 2 }, timing)).rejects.toMatchObject({
      reason: 'piece-timeout',
    })
    const started = f.downloads.find((d) => d.idempotencyKey === `stremio:${HASH_B}:1` && d.userId === 'user-1')
    expect(started).toBeDefined()
    expect(f.downloads.find((d) => d.id === 'd-a')).toMatchObject({ status: 'pausing' })
    expect(f.pauseTask).toHaveBeenCalledExactlyOnceWith('downloader-1', 'd-a')
    expect(f.downloads.find((d) => d.id === 'd-other')).toMatchObject({ status: 'running' })

    Object.assign(f.downloads.find((d) => d.id === 'd-a') as DownloadRecord, { status: 'paused' })
    f.assignTask.mockClear()
    await expect(openLiveStream(f.deps, env, secret, { ticket, limit: 2 }, timing)).rejects.toMatchObject({
      reason: 'piece-timeout',
    })
    expect(f.downloads.filter((d) => d.idempotencyKey.startsWith(`stremio:${HASH_A}:`))).toHaveLength(1)
    expect(f.downloads.find((d) => d.id === 'd-a')).toMatchObject({ status: 'resuming', suspensionCreatedAt: null })
    expect(f.assignTask).toHaveBeenCalledExactlyOnceWith(
      'downloader-1',
      expect.objectContaining({ type: 'task.assign', downloadId: 'd-a' }),
    )
    expect(f.pauseTask).toHaveBeenLastCalledWith('downloader-1', started?.id)
    expect(f.downloads.find((d) => d.id === 'd-other')).toMatchObject({ status: 'running' })
  })

  it("pauses the user's earlier stream waiting in the hosted queue, never another user's or a plain download, and resumes it when picked again", async () => {
    const hosted = {
      id: 'hosted-1',
      kind: 'hosted',
      enabled: true,
      nodes: [],
      attachment: { attachmentId: 'att_1', status: 'joined' },
    }
    const earlier = download({
      id: 'd-queued',
      idempotencyKey: `stremio:${HASH_A}:1`,
      infoHash: HASH_A,
      downloaderId: 'hosted-1',
      status: 'queued',
      queueReason: 'account-limit',
    })
    const othersStream = download({
      id: 'd-other',
      userId: 'user-2',
      idempotencyKey: `stremio:${HASH_B}:1`,
      downloaderId: 'hosted-1',
      status: 'queued',
      queueReason: 'account-limit',
    })
    const plain = download({
      id: 'd-plain',
      idempotencyKey: 'request-1',
      downloaderId: 'hosted-1',
      status: 'queued',
      queueReason: 'account-limit',
    })
    const f = fixture({ downloads: [earlier, othersStream, plain], layout: null })
    const submitTask = vi.fn(async (_key: unknown, task: { downloadId: string }) => ({
      downloadId: task.downloadId,
      status: 'queued' as const,
      reason: 'account-limit' as const,
    }))
    const withdrawTask = vi.fn(async (_key: unknown, _task: unknown) => undefined)
    Object.assign(f.deps as unknown as Record<string, unknown>, {
      downloadersRepo: { listEnabled: async () => [hosted], get: async () => hosted, getEnabled: async () => hosted },
      siteSettings: createMemorySiteSettings({
        cloud_registration: {
          ...registrationWith(null),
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
      licensing: { cloud: { submitTask, withdrawTask } },
    })
    Object.assign(f.deps.downloadsRepo, {
      listAutoRoutedInQueue: async () => f.downloads.filter((d) => d.status === 'queued' && d.isAutoRouted),
    })
    const hostedEnv = { ...env, connectorCredentialsSecret: secret } as Env
    const second = { ...ticket, magnet: `magnet:?xt=urn:btih:${HASH_B}`, infoHash: HASH_B }
    await expect(
      openLiveStream(f.deps, hostedEnv, secret, { ticket: second, limit: 2 }, timing),
    ).rejects.toBeInstanceOf(StreamQueuedError)
    expect(f.downloads.find((d) => d.id === 'd-queued')).toMatchObject({
      status: 'paused',
      queueReason: null,
      suspensionCreatedAt: expect.any(String),
    })
    expect(withdrawTask).toHaveBeenCalledOnce()
    expect(withdrawTask.mock.calls[0]?.[1]).toMatchObject({ downloadId: 'd-queued' })
    expect(f.downloads.find((d) => d.id === 'd-other')).toMatchObject({ status: 'queued' })
    expect(f.downloads.find((d) => d.id === 'd-plain')).toMatchObject({ status: 'queued' })
    expect(f.pauseTask).not.toHaveBeenCalled()
    const started = f.downloads.find((d) => d.userId === 'user-1' && d.idempotencyKey === `stremio:${HASH_B}:1`)
    expect(started).toMatchObject({ status: 'queued' })

    await expect(openLiveStream(f.deps, hostedEnv, secret, { ticket, limit: 2 }, timing)).rejects.toBeInstanceOf(
      StreamQueuedError,
    )
    expect(f.downloads.filter((d) => d.idempotencyKey.startsWith(`stremio:${HASH_A}:`))).toHaveLength(1)
    expect(f.downloads.find((d) => d.id === 'd-queued')).toMatchObject({
      status: 'queued',
      suspensionCreatedAt: null,
    })
    expect(submitTask).toHaveBeenCalledTimes(2)
    expect(withdrawTask).toHaveBeenCalledTimes(2)
    expect(f.downloads.find((d) => d.id === 'd-other')).toMatchObject({ status: 'queued' })
    expect(f.downloads.find((d) => d.id === 'd-plain')).toMatchObject({ status: 'queued' })
  })

  it('resumes a paused release once its pause is confirmed, and leaves a concurrent resume to the request that won', async () => {
    const pausing = download({
      id: 'd-a',
      idempotencyKey: `stremio:${HASH_A}:1`,
      status: 'pausing',
      suspensionCreatedAt: PAUSED_AT,
    })
    const f = fixture({ downloads: [pausing], layout: null })
    const repo = f.deps.downloadsRepo as unknown as { get: (u: string, id: string) => Promise<DownloadRecord | null> }
    const read = repo.get
    let reads = 0
    repo.get = async (userId, id) => {
      reads += 1
      if (reads === 2) Object.assign(f.downloads[0] as DownloadRecord, { status: 'paused' })
      return read(userId, id)
    }
    await expect(
      openLiveStream(f.deps, env, secret, { ticket, limit: 2 }, { ...timing, filesWaitMs: 1_000 }),
    ).rejects.toMatchObject({ reason: 'piece-timeout' })
    expect(f.downloads[0]).toMatchObject({ status: 'resuming' })
    expect(f.assignTask).toHaveBeenCalledOnce()

    const raced = fixture({
      downloads: [
        download({
          id: 'd-a',
          idempotencyKey: `stremio:${HASH_A}:1`,
          status: 'paused',
          suspensionCreatedAt: PAUSED_AT,
        }),
      ],
      layout: null,
    })
    const racedRepo = raced.deps.downloadsRepo as unknown as { update: (...args: unknown[]) => Promise<unknown> }
    racedRepo.update = async () => {
      Object.assign(raced.downloads[0] as DownloadRecord, { status: 'resuming' })
      return null
    }
    await expect(openLiveStream(raced.deps, env, secret, { ticket, limit: 2 }, timing)).rejects.toMatchObject({
      reason: 'piece-timeout',
    })
    expect(raced.assignTask).not.toHaveBeenCalled()

    const gone = fixture({
      downloads: [
        download({
          id: 'd-a',
          idempotencyKey: `stremio:${HASH_A}:1`,
          status: 'paused',
          suspensionCreatedAt: PAUSED_AT,
        }),
      ],
      layout: null,
    })
    Object.assign(gone.deps.downloadersRepo, { getEnabled: async () => null })
    await expect(openLiveStream(gone.deps, env, secret, { ticket, limit: 2 }, timing)).rejects.toThrow(
      'no longer available',
    )
  })

  it("reuses the user's own paused download from its stream link, but not another user's", async () => {
    const own = download({
      id: 'd-a',
      idempotencyKey: `stremio:${HASH_A}:1`,
      status: 'paused',
      suspensionCreatedAt: PAUSED_AT,
    })
    const f = fixture({ downloads: [own], layout: null })
    await expect(
      openLiveStream(f.deps, env, secret, { ticket: { ...ticket, downloadId: 'd-a' }, limit: 2 }, timing),
    ).rejects.toMatchObject({ reason: 'piece-timeout' })
    expect(f.downloads).toHaveLength(1)
    expect(f.downloads[0]).toMatchObject({ status: 'resuming' })

    const others = download({
      id: 'd-b',
      userId: 'user-2',
      idempotencyKey: `stremio:${HASH_A}:1`,
      status: 'paused',
      suspensionCreatedAt: PAUSED_AT,
    })
    const g = fixture({ downloads: [others], layout: null })
    await expect(
      openLiveStream(g.deps, env, secret, { ticket: { ...ticket, downloadId: 'd-b' }, limit: 2 }, timing),
    ).rejects.toMatchObject({ reason: 'piece-timeout' })
    expect(g.downloads.find((d) => d.id === 'd-b')).toMatchObject({ status: 'paused' })
    expect(g.downloads.filter((d) => d.userId === 'user-1')).toHaveLength(1)
  })

  it('does not count paused streams toward the limit', async () => {
    const paused = [
      download({ id: 'd1', idempotencyKey: `stremio:${HASH_B}:1`, status: 'paused', suspensionCreatedAt: PAUSED_AT }),
      download({
        id: 'd2',
        idempotencyKey: `stremio:${'c'.repeat(40)}:1`,
        status: 'pausing',
        suspensionCreatedAt: PAUSED_AT,
      }),
    ]
    const f = fixture({ downloads: paused })
    await expect(openLiveStream(f.deps, env, secret, { ticket, limit: 1 }, timing)).rejects.toMatchObject({
      reason: 'piece-timeout',
    })
    expect(f.downloads.filter((d) => d.idempotencyKey.startsWith(`stremio:${HASH_A}:`))).toHaveLength(1)
  })

  it('tells the player to retry while no node has taken the download, and the retry reuses it [spec: stremio/queued-stream]', async () => {
    const hosted = { id: 'hosted-1', kind: 'hosted', enabled: true, nodes: [] }
    for (const waiting of [
      download({ id: 'd1', idempotencyKey: `stremio:${HASH_A}:1`, status: 'queued', downloaderId: 'hosted-1' }),
      download({ id: 'd1', idempotencyKey: `stremio:${HASH_A}:1`, status: 'submitted', downloaderId: 'hosted-1' }),
      download({ id: 'd1', idempotencyKey: `stremio:${HASH_A}:1`, status: 'pausing', suspensionCreatedAt: PAUSED_AT }),
    ]) {
      const f = fixture({ downloads: [waiting], layout: null })
      Object.assign(f.deps.downloadersRepo, { get: async () => hosted })
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const queued = openLiveStream(f.deps, env, secret, { ticket, limit: 1 }, timing)
        await expect(queued, waiting.status).rejects.toBeInstanceOf(StreamQueuedError)
        await expect(queued).rejects.toMatchObject({ retryAfterSeconds: 10 })
      }
      expect(f.downloads).toHaveLength(1)
    }

    const claimed = fixture({
      layout: null,
      downloads: [
        download({
          id: 'd1',
          idempotencyKey: `stremio:${HASH_A}:1`,
          status: 'submitted',
          downloaderId: 'hosted-1',
          downloaderNodeId: 'node-a',
        }),
      ],
    })
    await expect(openLiveStream(claimed.deps, env, secret, { ticket, limit: 1 }, timing)).rejects.toMatchObject({
      reason: 'piece-timeout',
    })
  })

  it('says when the release has no file for the title, or stopped, or has no metadata yet', async () => {
    const noVideo = fixture({ layout: { ...layout, files: [layout.files[0] as StreamLayout['files'][number]] } })
    await expect(openLiveStream(noVideo.deps, env, secret, { ticket, limit: 2 }, timing)).rejects.toBeInstanceOf(
      StremioFileNotFoundError,
    )

    const waiting = fixture({ layout: null })
    await expect(openLiveStream(waiting.deps, env, secret, { ticket, limit: 2 }, timing)).rejects.toMatchObject({
      reason: 'piece-timeout',
    })

    const completed = fixture({
      layout: null,
      downloads: [download({ id: 'd1', idempotencyKey: `stremio:${HASH_A}:1`, status: 'completed' })],
    })
    await expect(openLiveStream(completed.deps, env, secret, { ticket, limit: 2 }, timing)).rejects.toBeInstanceOf(
      StremioFileNotFoundError,
    )

    const stopping = fixture({
      layout: null,
      downloads: [download({ id: 'd1', idempotencyKey: `stremio:${HASH_A}:1` })],
    })
    const repo = stopping.deps.downloadsRepo as unknown as { get: () => Promise<DownloadRecord> }
    repo.get = async () => download({ id: 'd1', status: 'canceled' })
    await expect(openLiveStream(stopping.deps, env, secret, { ticket, limit: 2 }, timing)).rejects.toMatchObject({
      reason: 'not-streamable',
    })
  })

  it('polls until the torrent metadata arrives', async () => {
    const f = fixture()
    const hub = f.deps.downloaderHub as unknown as { getStreamLayout: ReturnType<typeof vi.fn> }
    hub.getStreamLayout.mockResolvedValueOnce(null)
    await expect(
      openLiveStream(f.deps, env, secret, { ticket, limit: 2 }, { ...timing, filesWaitMs: 1_000 }),
    ).rejects.toMatchObject({ reason: 'piece-timeout' })
    expect(hub.getStreamLayout.mock.calls.length).toBeGreaterThan(2)
  })

  it("switches the user's only stream at a limit of one, and leaves other downloads alone [spec: stremio/switch-release]", async () => {
    for (const status of ['running', 'submitted'] as const) {
      const earlier = download({
        id: 'd-b',
        idempotencyKey: `stremio:${HASH_B}:1`,
        infoHash: HASH_B,
        status,
      })
      const plain = download({ id: 'd-plain', idempotencyKey: 'request-1' })
      const others = download({
        id: 'd-other',
        userId: 'user-2',
        idempotencyKey: `stremio:${'c'.repeat(40)}:1`,
        infoHash: 'c'.repeat(40),
      })
      const f = fixture({ downloads: [earlier, plain, others], layout: null })
      await expect(openLiveStream(f.deps, env, secret, { ticket, limit: 1 }, timing)).rejects.toMatchObject({
        reason: 'piece-timeout',
      })
      expect(f.downloads.find((d) => d.userId === 'user-1' && d.idempotencyKey === `stremio:${HASH_A}:1`)).toBeDefined()
      expect(f.downloads.find((d) => d.id === 'd-b')).toMatchObject({ status: 'pausing' })
      expect(f.pauseTask).toHaveBeenCalledExactlyOnceWith('downloader-1', 'd-b')
      expect(f.downloads.find((d) => d.id === 'd-plain')).toMatchObject({ status: 'running' })
      expect(f.downloads.find((d) => d.id === 'd-other')).toMatchObject({ status: 'running' })
    }
  })

  it('refuses another release at a limit of one while the only stream cannot be paused yet', async () => {
    for (const status of ['submitting', 'submissionUnknown'] as const) {
      const waiting = download({
        id: 'd-b',
        idempotencyKey: `stremio:${HASH_B}:1`,
        infoHash: HASH_B,
        status,
      })
      const f = fixture({ downloads: [waiting] })
      const refused = openLiveStream(f.deps, env, secret, { ticket, limit: 1 }, timing)
      await expect(refused).rejects.toBeInstanceOf(LiveStreamLimitError)
      await expect(refused).rejects.toMatchObject({
        message:
          'You already have 1 stream downloading, and the limit is 1. Wait for one to finish, or cancel one in Downloads.',
      })
      expect(f.downloads).toHaveLength(1)
      expect(f.downloads[0]).toMatchObject({ status })
      expect(f.pauseTask).not.toHaveBeenCalled()
      expect(f.assignTask).not.toHaveBeenCalled()
    }
  })

  it('refuses another release when more streams run at once than a lowered limit allows, and pauses none', async () => {
    const running = [
      download({ id: 'd-b', idempotencyKey: `stremio:${HASH_B}:1`, infoHash: HASH_B }),
      download({ id: 'd-c', idempotencyKey: `stremio:${'c'.repeat(40)}:1`, infoHash: 'c'.repeat(40) }),
    ]
    const f = fixture({ downloads: running })
    const refused = openLiveStream(f.deps, env, secret, { ticket, limit: 1 }, timing)
    await expect(refused).rejects.toBeInstanceOf(LiveStreamLimitError)
    await expect(refused).rejects.toThrow('You already have 2 streams downloading, and the limit is 1.')
    expect(f.downloads).toHaveLength(2)
    expect(f.downloads.find((d) => d.id === 'd-b')).toMatchObject({ status: 'running' })
    expect(f.downloads.find((d) => d.id === 'd-c')).toMatchObject({ status: 'running' })
    expect(f.pauseTask).not.toHaveBeenCalled()
  })

  it('pauses every running stream of the user when the pick is under the limit', async () => {
    const running = [
      download({ id: 'd-b', idempotencyKey: `stremio:${HASH_B}:1`, infoHash: HASH_B }),
      download({ id: 'd-c', idempotencyKey: `stremio:${'c'.repeat(40)}:1`, infoHash: 'c'.repeat(40) }),
    ]
    const f = fixture({ downloads: running, layout: null })
    await expect(openLiveStream(f.deps, env, secret, { ticket, limit: 3 }, timing)).rejects.toMatchObject({
      reason: 'piece-timeout',
    })
    expect(f.downloads.find((d) => d.id === 'd-b')).toMatchObject({ status: 'pausing' })
    expect(f.downloads.find((d) => d.id === 'd-c')).toMatchObject({ status: 'pausing' })
    expect(f.downloads.find((d) => d.userId === 'user-1' && d.idempotencyKey === `stremio:${HASH_A}:1`)).toBeDefined()
  })

  it('does not treat a stored stream of the same torrent under another title as one to switch from', async () => {
    const stored = download({
      id: 'd-b',
      idempotencyKey: `stremio:${HASH_B}:1`,
      infoHash: HASH_A,
      resourceKey: 'tmdb:movie:1',
    })
    const f = fixture({ downloads: [stored] })
    await expect(openLiveStream(f.deps, env, secret, { ticket, limit: 1 }, timing)).rejects.toBeInstanceOf(
      LiveStreamLimitError,
    )
    expect(f.downloads).toHaveLength(1)
    expect(f.downloads[0]).toMatchObject({ status: 'running' })
  })

  it('switches from a stream whose downloader no longer exists', async () => {
    const gone = download({
      id: 'd-b',
      idempotencyKey: `stremio:${HASH_B}:1`,
      infoHash: HASH_B,
      downloaderId: 'gone-1',
    })
    const f = fixture({ downloads: [gone], layout: null })
    const repo = f.deps.downloadersRepo as unknown as { get: (id: string) => Promise<unknown> }
    const usual = repo.get
    repo.get = async (id: string) => (id === 'gone-1' ? null : usual(id))
    await expect(openLiveStream(f.deps, env, secret, { ticket, limit: 1 }, timing)).rejects.toMatchObject({
      reason: 'piece-timeout',
    })
    expect(f.downloads.find((d) => d.userId === 'user-1' && d.idempotencyKey === `stremio:${HASH_A}:1`)).toBeDefined()
    expect(f.pauseTask).not.toHaveBeenCalled()
  })
})

async function storageDeps(storageGateways: Record<string, unknown>) {
  const storage = {
    id: 'storage-1',
    kind: 's3',
    endpoint: 'https://s3.example.test',
    bucket: 'media',
    region: 'auto',
    prefix: 'library',
    credentialsEncrypted: await encryptConnectorPayload(secret, { accessKeyId: 'AKIA', secretAccessKey: 'SECRET' }),
    options: {},
  }
  return { storagesRepo: { getEnabled: async () => storage }, storageGateways } as unknown as Deps
}

function release(input: Partial<IndexerSearchItem>): IndexerSearchItem {
  return {
    id: crypto.randomUUID(),
    downloadTarget: null,
    title: 'Sintel',
    fileName: null,
    indexer: 'Knaben',
    size: 100,
    seeders: null,
    leechers: null,
    files: null,
    protocol: 'torrent',
    publishDate: null,
    downloadUrl: null,
    magnetUrl: null,
    infoUrl: null,
    infoHash: null,
    categories: [],
    categoryIds: [],
    indexerFlags: [],
    imdbId: null,
    tmdbId: null,
    tvdbId: null,
    ...input,
  }
}

function mediaFile(input: Partial<MediaFileRecord> = {}): MediaFileRecord {
  return {
    id: 'file-1',
    tmdbId: 45745,
    imdbId: 'tt1727587',
    mediaType: 'movie',
    seasonNumber: null,
    episodeNumber: null,
    storageId: 'storage-1',
    objectKey: 'library/a.mkv',
    fileName: 'Sintel (2010).mkv',
    sizeBytes: 60,
    quality: { resolution: '1080p', source: 'webdl' },
    itemId: 'item-1',
    key: 'library/a.mkv',
    createdAt: 0,
    updatedAt: 0,
    ...input,
  }
}

function download(input: Partial<DownloadRecord>): DownloadRecord {
  return {
    id: 'download-1',
    userId: 'user-1',
    idempotencyKey: 'key',
    requestHash: 'hash',
    resourceRef: 'magnet:?xt=urn:btih:x',
    resourceKey: 'tmdb:movie:45745',
    downloaderId: 'downloader-1',
    storageId: 'storage-1',
    infoHash: null,
    spec: { sourceType: 'magnet', uri: 'magnet:?xt=urn:btih:x' },
    status: 'running',
    stage: 'downloading',
    downloadedBytes: 0,
    storageUploadedBytes: 0,
    checkedBytes: null,
    totalBytes: null,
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
    ...input,
  }
}
