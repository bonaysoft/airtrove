import { indexerGateways } from '@server/modules/acquisition/gateways/indexers'
import { knabenIndexerGateway } from '@server/modules/acquisition/gateways/knaben'
import { prowlarrIndexerGateway } from '@server/modules/acquisition/gateways/prowlarr'
import { subsPleaseIndexerGateway } from '@server/modules/acquisition/gateways/subsplease'
import { ytsIndexerGateway } from '@server/modules/acquisition/gateways/yts'
import { DEFAULT_KNABEN_ENDPOINT } from '@shared/types/acquisition'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { torznabIndexerGateway } from '../gateways/torznab'
import type { IndexerCapabilities, IndexerRecord, IndexerSearchInput } from '../ports'
import type { Deps } from './deps'
import {
  checkIndexerHealth,
  deleteIndexer,
  getIndexer,
  getIndexerHealth,
  listIndexers,
  probeEnabledIndexers,
  searchIndexers,
  searchIndexersInPriority,
  updateIndexer,
} from './indexers'

const EVERY: IndexerCapabilities = {
  kinds: ['movie', 'tv', 'album', 'song', 'ebook', 'audiobook'],
  reach: 'aggregator',
  routed: false,
}
const film = { kind: 'movie' as const, title: 'Dune' }

function prowlarrIndexers(url: URL, categories = [2000, 3000, 5000, 7000]) {
  if (url.pathname !== '/api/v1/indexer') return null
  return Response.json([
    { enable: true, protocol: 'torrent', capabilities: { categories: categories.map((id) => ({ id })) } },
    { enable: false, protocol: 'torrent', capabilities: { categories: [{ id: 8000 }] } },
  ])
}

const indexer: IndexerRecord = {
  id: 'indexer-1',
  description: 'Prowlarr',
  kind: 'prowlarr',
  config: {
    endpoint: 'http://prowlarr.local',
    credentials: { apiKey: 'secret' },
    options: {},
  },
  enabled: true,
  healthStatus: 'online',
  healthMessage: null,
  healthCheckedAt: null,
  priority: 1,
  createdAt: '2026-06-04T00:00:00.000Z',
  updatedAt: '2026-06-04T00:00:00.000Z',
}

describe('searchIndexers', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('stops at the first accepted group without recording a skipped retry as a success [spec: indexing/search/batches]', async () => {
    const deps = createDepsWithIndexers([
      {
        ...indexer,
        kind: 'torznab',
        description: 'Files',
        config: { ...indexer.config, endpoint: 'https://groups.test/api' },
      },
    ])
    const batches: string[] = []
    vi.stubGlobal('fetch', async (url: URL) => {
      if (url.searchParams.get('t') === 'caps') return new Response('<caps><routing version="1" kinds="song"/></caps>')
      const batch = url.searchParams.get('batch')!
      batches.push(batch)
      return new Response(
        '<rss><item><title>Release ' +
          batch +
          '</title><guid>r' +
          batch +
          '</guid><link>https://groups.test/file</link></item></rss>',
        { headers: { 'X-Next-Batch': String(Number(batch) + 1) } },
      )
    })
    const inputs = [
      { query: 'Release', intent: { kind: 'song' as const, title: 'Release' } },
      { query: 'Release', broadFallback: true },
    ]
    const result = await searchIndexersInPriority(
      deps,
      inputs,
      (items) => items.find((item) => item.indexer === 'Files' && item.title === 'Release 1') ?? null,
    )
    expect(result.choice?.title).toBe('Release 1')
    expect(batches).toEqual(['0', '1'])
    vi.stubGlobal('fetch', async () => new Response('', { status: 502 }))
    await expect(searchIndexersInPriority(deps, inputs, () => null)).rejects.toThrow('Torznab search failed')
  })

  it('runs one atomic search against enabled indexers', async () => {
    const fetch = vi.fn().mockImplementation((request: URL) =>
      Promise.resolve(
        prowlarrIndexers(new URL(request)) ??
          new Response(
            JSON.stringify([
              {
                guid: 'release-1',
                title: 'Dune 2021 1080p',
                categories: [{ id: 2040, name: 'Movies/HD' }],
              },
            ]),
            { status: 200 },
          ),
      ),
    )
    vi.stubGlobal('fetch', fetch)

    const results = await searchIndexers(createDepsWithIndexers([indexer]), {
      query: 'Dune 2021',
      searchType: 'search',
      categories: [2000, 2040],
      intent: film,
    })

    expect(results.map((item) => item.id)).toEqual(['release-1'])
    const searches = fetch.mock.calls.filter(([request]) => new URL(request).pathname === '/api/v1/search')
    expect(searches).toHaveLength(1)

    const url = new URL(searches[0][0].toString())
    expect(url.searchParams.get('query')).toBe('Dune 2021')
    expect(url.searchParams.get('type')).toBe('search')
    expect(url.searchParams.getAll('categories')).toEqual(['2000', '2040'])
  })

  it('asks only the indexers used for the kind searched [spec: indexing/search/search-by-use]', async () => {
    const musicOnly: IndexerRecord = {
      ...indexer,
      id: 'music-index',
      config: { ...indexer.config, endpoint: 'http://music-index.local' },
    }
    const videoOnly: IndexerRecord = {
      ...indexer,
      id: 'video-index',
      config: { ...indexer.config, endpoint: 'http://video-index.local' },
    }
    const searched: string[] = []
    vi.stubGlobal('fetch', async (input: string | URL) => {
      const url = new URL(input.toString())
      const listed = prowlarrIndexers(url, url.host === 'music-index.local' ? [3000] : [2000, 5000])
      if (listed) return listed
      searched.push(url.host)
      return Response.json([{ guid: url.host, title: `${url.searchParams.get('query')} 1080p` }])
    })
    const deps = createDepsWithIndexers([musicOnly, videoOnly])

    const films = await searchIndexers(deps, { query: 'Dune 2021', intent: film })
    const songs = await searchIndexers(deps, {
      query: 'Artist Song',
      searchType: 'audiosearch',
      intent: { kind: 'song', artist: 'Artist', title: 'Song' },
    })
    const albums = await searchIndexers(deps, {
      query: 'Artist Album',
      searchType: 'audiosearch',
      intent: { kind: 'album', artist: 'Artist', title: 'Album' },
    })

    expect(films.map((item) => item.id)).toEqual(['video-index.local'])
    expect(songs.map((item) => item.id)).toEqual(['music-index.local'])
    expect(albums.map((item) => item.id)).toEqual(['music-index.local'])
    expect(searched).toEqual(['video-index.local', 'music-index.local', 'music-index.local'])
  })

  it('drops what a source answered without naming the query [spec: indexing/search/ignored-query-dropped]', async () => {
    const feed = [
      { guid: 'n1', title: '[Erai-raws] Dragon Ball Daima - 20 [1080p]', indexer: 'AnimeFeed' },
      { guid: 'n2', title: 'Weekly Shonen Jump 2026-52', indexer: 'AnimeFeed' },
      { guid: 'n3', title: 'This Witch Is Not Wicked v01', indexer: 'AnimeFeed' },
      { guid: 'b1', title: '余华 - 活著 (epub)', indexer: 'Books' },
      { guid: 'b2', title: 'Some unrelated novel.epub', indexer: 'Books' },
    ]
    vi.stubGlobal('fetch', async (input: string | URL) => prowlarrIndexers(new URL(input)) ?? Response.json(feed))
    const deps = createDepsWithIndexers([indexer])
    const book = { query: '活着 余华', searchType: 'booksearch' as const, intent: { kind: 'ebook' as const } }

    const manual = await searchIndexers(deps, book)
    const automatic = await searchIndexersInPriority(deps, [book, { ...book, broadFallback: true }], () => null)

    expect(manual.map((item) => item.id)).toEqual(['b1', 'b2'])
    expect(automatic.releases.map((item) => item.id)).toEqual(['b1', 'b2', 'b1', 'b2'])
  })

  it('names a release by its indexer when the indexer does not name where it found it', async () => {
    const named: IndexerRecord = { ...indexer, description: 'My index' }
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async (request: URL) =>
          prowlarrIndexers(new URL(request)) ??
          Response.json([
            { guid: 'unnamed', title: 'Dune [FLAC]' },
            { guid: 'named', title: 'Dune 2021 1080p', indexer: 'Tracker' },
          ]),
      ),
    )

    const results = await searchIndexers(createDepsWithIndexers([named]), { query: 'Dune 2021', intent: film })

    expect(results.map((item) => item.indexer)).toEqual(['My index', 'Tracker'])
  })

  it('degrades Knaben rate limit errors with a boundary log without blocking Prowlarr', async () => {
    const knaben: IndexerRecord = {
      id: 'knaben-1',
      description: 'Knaben',
      kind: 'knaben',
      config: { endpoint: DEFAULT_KNABEN_ENDPOINT, credentials: {}, options: {} },
      enabled: true,
      healthStatus: 'unknown',
      healthMessage: null,
      healthCheckedAt: null,
      priority: 1,
      createdAt: '2026-06-04T00:00:00.000Z',
      updatedAt: '2026-06-04T00:00:00.000Z',
    }
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const fetch = vi.fn(async (input: string | URL) => {
      if (input.toString().includes('knaben')) {
        return new Response(null, { status: 429 })
      }
      return prowlarrIndexers(new URL(input)) ?? Response.json([{ guid: 'prowlarr-1', title: 'Dune 2021 1080p' }])
    })
    vi.stubGlobal('fetch', fetch)

    const results = await searchIndexers(createDepsWithIndexers([knaben, indexer]), {
      query: 'Dune 2021',
      intent: film,
    })

    expect(results.map((item) => item.id)).toEqual(['prowlarr-1'])
    expect(warn).toHaveBeenCalledTimes(1)
    expect(JSON.parse(String(warn.mock.calls[0][0]))).toMatchObject({
      event: 'indexer.search.failed',
      indexerId: 'knaben-1',
      indexerKind: 'knaben',
      degraded: true,
    })
    warn.mockRestore()
  })

  it('lists and checks an explicitly configured Knaben indexer', async () => {
    const knaben: IndexerRecord = {
      id: 'knaben-1',
      description: 'Knaben',
      kind: 'knaben',
      config: { endpoint: DEFAULT_KNABEN_ENDPOINT, credentials: {}, options: {} },
      enabled: true,
      healthStatus: 'unknown',
      healthMessage: null,
      healthCheckedAt: null,
      priority: 1,
      createdAt: '2026-06-04T00:00:00.000Z',
      updatedAt: '2026-06-04T00:00:00.000Z',
    }
    const setHealth = vi.fn(
      async (_id: string, patch: { status: 'online' | 'offline'; message: string; checkedAt: string }) => ({
        ...knaben,
        healthStatus: patch.status,
        healthMessage: patch.message,
        healthCheckedAt: patch.checkedAt,
      }),
    )
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json({ hits: [] })),
    )
    const deps = {
      indexersRepo: {
        list: async () => [knaben],
        get: async (id: string) => (id === 'knaben-1' ? knaben : null),
        setHealth,
      },
      indexerGateways: { prowlarr: prowlarrIndexerGateway, knaben: knabenIndexerGateway },
    } as unknown as Deps

    const listed = await listIndexers(deps)
    expect(listed).toEqual([expect.objectContaining({ id: 'knaben-1', builtIn: false })])
    await expect(getIndexer(deps, 'knaben-1')).resolves.toMatchObject({
      id: 'knaben-1',
      builtIn: false,
    })
    await expect(checkIndexerHealth(deps, 'knaben-1')).resolves.toMatchObject({ status: 'online' })
  })
})

it('applies indexer mutations against the latest record', async () => {
  const update = vi.fn(async () => indexer)
  const remove = vi.fn(async () => true)
  const deps = {
    indexersRepo: { get: async () => indexer, update, delete: remove },
    indexerGateways: { prowlarr: { capabilities: async () => EVERY } },
  } as never as Deps
  const input = {
    kind: 'prowlarr' as const,
    endpoint: 'https://prowlarr.test',
    credentials: { apiKey: 'key' },
    options: {},
    enabled: true,
  }

  await expect(updateIndexer(deps, 'indexer-1', input)).resolves.toMatchObject({ id: 'indexer-1' })
  await expect(deleteIndexer(deps, 'indexer-1')).resolves.toBe(true)
  expect(update).toHaveBeenCalledWith(
    'indexer-1',
    { ...input, description: indexer.description ?? undefined, priority: 1 },
    indexer.updatedAt,
  )
  expect(remove).toHaveBeenCalledWith('indexer-1', indexer.updatedAt)
})

it('reports a failed Prowlarr health response', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(null, { status: 503 })),
  )
  await expect(prowlarrIndexerGateway.probe(indexer.config)).rejects.toThrow('Prowlarr request failed with status 503.')
  vi.unstubAllGlobals()
})

it('reads the latest cached indexer health without probing', async () => {
  await expect(
    getIndexerHealth(
      { indexersRepo: { get: async () => ({ ...indexer, healthStatus: 'unknown' }) } } as never,
      'indexer-1',
    ),
  ).resolves.toEqual({ status: 'unknown', message: null, checkedAt: null })
  await expect(getIndexerHealth({ indexersRepo: { get: async () => null } } as never, 'missing')).resolves.toBeNull()
})

function createDepsWithIndexers(indexers: IndexerRecord[]): Deps {
  return {
    indexersRepo: {
      list: async () => indexers,
      get: async () => null,
      listEnabled: async () => indexers,
      create: async () => indexers[0],
      update: async () => null,
      delete: async () => false,
      setHealth: async () => null,
    },
    indexerGateways: { ...indexerGateways },
  } as unknown as Deps
}

describe('automatic source selection', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.useRealTimers()
  })
  const row = (id: string, kind: IndexerRecord['kind'] = 'torznab'): IndexerRecord => ({
    ...indexer,
    id,
    kind,
    priority: 99,
    config: { endpoint: `https://${id}.test`, options: {}, credentials: {} },
  })
  const input = { query: 'Airbag', intent: { kind: 'song' as const, title: 'Airbag' } }
  const feed = (title: string) =>
    `<rss><item><title>${title}</title><guid>${title}</guid><link>https://files.test/song</link></item></rss>`
  it('waits for peers and selects across a batch before contacting other groups [spec: indexing/search/automatic-order]', async () => {
    const deps = createDepsWithIndexers([
      { ...row('general', 'knaben'), priority: 1 },
      row('legacy', 'prowlarr'),
      row('one'),
      row('two'),
      row('bad'),
    ])
    const seen: string[] = []
    let release!: () => void
    const started = new Promise<void>((resolve) => {
      release = resolve
    })
    vi.stubGlobal('fetch', async (url: URL) => {
      if (url.searchParams.get('t') === 'caps')
        return new Response('<caps><routing version="1" kinds="song" direct="yes"/></caps>')
      const listed = prowlarrIndexers(url)
      if (listed) return listed
      seen.push(url.hostname)
      if (url.hostname === 'one.test') await started
      if (url.hostname === 'two.test') release()
      if (url.hostname === 'bad.test') return new Response('', { status: 503 })
      return new Response(feed(`Airbag ${url.hostname}`), { headers: { 'X-Next-Batch': '1' } })
    })
    const result = await searchIndexersInPriority(
      deps,
      [input],
      (items) => items.find((i) => i.title === 'Airbag two.test') ?? null,
      (item) => item,
    )
    expect(result.indexerId).toBe('two')
    expect(seen.sort()).toEqual(['bad.test', 'one.test', 'two.test'])
    expect(result.releases.map((i) => i.title)).toEqual(['Airbag one.test', 'Airbag two.test'])
  })
  it('returns an unused recovery lease when the direct catalogue satisfies a song', async () => {
    const expired = Date.now() - 1
    const tracker = { ...row('waiting'), recovery: { failures: 2, retryAt: expired } }
    const deps = createDepsWithIndexers([tracker, row('catalogue')])
    deps.indexersRepo.claimRetry = vi.fn().mockResolvedValue(true)
    deps.indexersRepo.recordResult = vi.fn()
    const seen: string[] = []
    vi.stubGlobal('fetch', async (url: URL) => {
      if (url.searchParams.get('t') === 'caps')
        return new Response(
          url.hostname === 'waiting.test'
            ? '<caps><searching><music-search available="yes"/></searching></caps>'
            : '<caps><routing version="1" kinds="song" direct="yes"/></caps>',
        )
      seen.push(url.hostname)
      return new Response(feed('Airbag'))
    })
    await searchIndexersInPriority(deps, [input], (items) => items[0])
    expect(seen).toEqual(['catalogue.test'])
    expect(deps.indexersRepo.recordResult).not.toHaveBeenCalled()
    expect(deps.indexersRepo.claimRetry).toHaveBeenLastCalledWith(tracker, expired)
  })
  it('uses current kinds and keeps manual searches exhaustive [spec: indexing/search/automatic-capabilities]', async () => {
    const deps = createDepsWithIndexers([
      row('files'),
      row('films'),
      row('legacy', 'knaben'),
      row('film', 'yts'),
      row('series', 'subsplease'),
    ])
    const seen: string[] = []
    vi.stubGlobal('fetch', async (request: URL | string) => {
      const url = new URL(request)
      if (url.searchParams.get('t') === 'caps')
        return new Response(
          `<caps><routing version="1" kinds="${url.hostname === 'files.test' ? 'song' : 'movie,tv'}" direct="yes"/></caps>`,
        )
      seen.push(url.hostname)
      if (url.hostname === 'legacy.test') return Response.json({ hits: [] })
      return new Response(feed('Airbag'))
    })
    const manual = await searchIndexers(deps, input)
    expect(manual.map((i) => i.title)).toEqual(['Airbag'])
    expect(seen.sort()).toEqual(['files.test', 'legacy.test'])
    const files = createDepsWithIndexers([row('files')])
    const album = await searchIndexersInPriority(
      files,
      [{ query: 'Album', intent: { kind: 'album', title: 'Album' } }],
      () => null,
    )
    expect(album).toMatchObject({ answered: true, choice: null, releases: [] })
    expect(seen).toHaveLength(2)
    await expect(searchIndexers(files, { query: 'Film', intent: { kind: 'video' } })).rejects.toThrow(
      'No enabled indexers',
    )
    expect(await searchIndexers(files, { query: 'Airbag', intent: { kind: 'music' } })).toHaveLength(1)
  })
  it('checks suitable specialists before public services and continues on an empty result [spec: indexing/search/automatic-order]', async () => {
    const deps = createDepsWithIndexers([row('public', 'knaben'), row('yts', 'yts'), row('anime', 'subsplease')])
    const calls: string[] = []
    const search = async (config: { endpoint: string }) => {
      calls.push(config.endpoint)
      return []
    }
    Object.assign(deps.indexerGateways, {
      knaben: { ...knabenIndexerGateway, search },
      yts: { ...ytsIndexerGateway, search },
      subsplease: { ...subsPleaseIndexerGateway, search },
    })
    for (const kind of ['movie', 'tv'] as const)
      await searchIndexersInPriority(deps, [{ query: 'Film', intent: { kind, title: 'Film' } }], () => null)
    expect(calls).toEqual(['https://yts.test', 'https://public.test', 'https://anime.test', 'https://public.test'])
  })
})

describe('routing by capabilities alone [spec: indexing/indexers/capabilities-every-indexer]', () => {
  afterEach(() => vi.unstubAllGlobals())
  const at = (id: string, kind: IndexerRecord['kind'], endpoint: string): IndexerRecord => ({
    ...indexer,
    id,
    kind,
    config: { endpoint, credentials: { apiKey: 'key' }, options: {} },
  })

  it('sends automatic and manual searches only to the indexers that serve the wanted kind', async () => {
    const deps = createDepsWithIndexers([
      at('routed', 'torznab', 'https://routed.serve.test/api'),
      at('standard', 'torznab', 'https://standard.serve.test/api'),
      at('prowlarr', 'prowlarr', 'https://prowlarr.serve.test'),
      at('yts', 'yts', 'https://yts.serve.test'),
    ])
    const searched: string[] = []
    vi.stubGlobal('fetch', async (request: URL | string) => {
      const url = new URL(request)
      const host = url.hostname.split('.')[0]!
      if (url.searchParams.get('t') === 'caps')
        return new Response(
          host === 'routed'
            ? '<caps><routing version="1" kinds="song"/></caps>'
            : '<caps><categories><category id="7000"/></categories></caps>',
        )
      const listed = prowlarrIndexers(url, [5000])
      if (listed) return listed
      searched.push(host)
      return host === 'yts' ? Response.json({ status: 'ok', data: { movies: [] } }) : Response.json([])
    })
    const search = async (intent: NonNullable<IndexerSearchInput['intent']>) => {
      searched.length = 0
      await searchIndexers(deps, { query: 'q', intent })
      const manual = [...searched].sort()
      searched.length = 0
      await searchIndexersInPriority(deps, [{ query: 'q', intent }], () => null)
      return { manual, automatic: [...searched].sort() }
    }

    expect(await search({ kind: 'song', title: 'q' })).toEqual({ manual: ['routed'], automatic: ['routed'] })
    expect(await search({ kind: 'ebook' })).toEqual({ manual: ['standard'], automatic: ['standard'] })
    expect(await search({ kind: 'tv', title: 'q' })).toEqual({ manual: ['prowlarr'], automatic: ['prowlarr'] })
    expect(await search({ kind: 'movie', title: 'q' })).toEqual({ manual: ['yts'], automatic: ['yts'] })
    await expect(searchIndexers(deps, { query: 'q', intent: { kind: 'audiobook' } })).rejects.toThrow(
      'No enabled indexers',
    )
  })
})

describe('indexer recovery [spec: indexing/indexers/recovery]', () => {
  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    vi.useRealTimers()
  })
  it('skips cooling searches and probes, lets healthy peers work and restores an empty responder', async () => {
    vi.useFakeTimers()
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    let now = 1_800_000_000_000
    vi.setSystemTime(now)
    const broken = { ...indexer, id: 'broken', recovery: { failures: 0, retryAt: 0 } }
    const healthy = { ...indexer, id: 'healthy', config: { ...indexer.config, endpoint: 'https://healthy.test' } }
    const deps = createDepsWithIndexers([broken, healthy])
    const calls: string[] = []
    let offline = true
    const search = vi.fn(async (config: { endpoint: string }) => {
      calls.push(new URL(config.endpoint).hostname)
      if (offline && config.endpoint === broken.config.endpoint) throw new Error('down')
      return []
    })
    deps.indexerGateways = {
      ...deps.indexerGateways,
      prowlarr: {
        ...prowlarrIndexerGateway,
        capabilities: async () => EVERY,
        search,
        probe: async (config) => {
          await search(config)
        },
      },
    }
    deps.indexersRepo.claimRetry = vi.fn(async () => true)
    deps.indexersRepo.recordResult = vi.fn(async (row, ok, time) => {
      const failures = ok ? 0 : row.recovery!.failures + 1
      return { failures, retryAt: failures < 2 ? 0 : time + 30_000 * 2 ** (failures - 2) }
    })
    const run = () => searchIndexers(deps, { query: 'Film', intent: film })
    await run()
    await run()
    expect(broken.recovery).toEqual({ failures: 2, retryAt: now + 30000 })
    calls.length = 0
    await run()
    await probeEnabledIndexers(deps, now)
    expect(calls).toEqual(['healthy.test', 'healthy.test'])
    now += 30000
    vi.setSystemTime(now)
    await probeEnabledIndexers(deps, now)
    expect(broken.recovery).toEqual({ failures: 3, retryAt: now + 60000 })
    now += 60000
    vi.setSystemTime(now)
    offline = false
    await run()
    expect(broken.recovery).toEqual({ failures: 0, retryAt: 0 })
    expect(deps.indexersRepo.claimRetry).toHaveBeenCalledTimes(2)
    calls.length = 0
    await run()
    expect(calls.sort()).toEqual(['healthy.test', 'prowlarr.local'])
  })
  it('requires a real recovery probe for a cached routing service and skips a lost lease', async () => {
    const row = {
      ...indexer,
      kind: 'torznab' as const,
      config: { ...indexer.config, endpoint: 'https://recovery.test' },
      recovery: { failures: 2, retryAt: Date.now() - 1 },
    }
    const deps = createDepsWithIndexers([row])
    deps.indexersRepo.claimRetry = vi.fn().mockResolvedValueOnce(false).mockResolvedValue(true)
    deps.indexersRepo.recordResult = vi.fn(async () => ({ failures: 0, retryAt: 0 }))
    const fetch = vi.fn(
      async (url: URL) =>
        new Response(
          url.searchParams.get('t') === 'caps' ? '<caps><routing version="1" kinds="movie"/></caps>' : '<rss/>',
        ),
    )
    vi.stubGlobal('fetch', fetch)
    await torznabIndexerGateway.probe(row.config)
    const run = () => searchIndexers(deps, { query: 'Film', intent: { kind: 'movie', title: 'Film' } })
    await expect(run()).rejects.toThrow('cooling down')
    expect(fetch).toHaveBeenCalledTimes(1)
    await expect(run()).resolves.toEqual([])
    expect(fetch.mock.calls.map(([url]) => url.searchParams.get('t'))).toEqual(['caps', 'caps', 'movie'])
    expect(row.recovery).toEqual({ failures: 0, retryAt: 0 })
  })
  it('keeps the recovery lease through a failed search and releases unused probes', async () => {
    const expired = Date.now() - 1
    const recovering = {
      ...indexer,
      kind: 'torznab' as const,
      config: { ...indexer.config, endpoint: 'https://lease.test' },
      recovery: { failures: 2, retryAt: expired },
    }
    const deps = createDepsWithIndexers([recovering])
    const claim = vi.fn().mockResolvedValue(true)
    deps.indexersRepo.claimRetry = claim
    deps.indexersRepo.recordResult = vi.fn(async () => ({ failures: 3, retryAt: Date.now() + 60000 }))
    vi.stubGlobal('fetch', async (url: URL) =>
      url.searchParams.get('t') === 'caps'
        ? new Response('<caps><routing version="1" kinds="movie"/></caps>')
        : new Response('', { status: 503 }),
    )
    await expect(searchIndexers(deps, { query: 'TV', intent: { kind: 'tv', title: 'TV' } })).rejects.toThrow()
    expect(claim).toHaveBeenLastCalledWith(recovering, expired)
    expect(recovering.recovery.retryAt).toBe(expired)
    claim.mockClear()
    await expect(searchIndexers(deps, { query: 'Film', intent: { kind: 'movie', title: 'Film' } })).rejects.toThrow()
    expect(claim).toHaveBeenCalledTimes(1)
    expect(deps.indexersRepo.recordResult).toHaveBeenCalledExactlyOnceWith(recovering, false, expect.any(Number))
    expect(recovering.recovery.failures).toBe(3)
  })
  it('does not let unavailable capabilities block a healthy public source', async () => {
    const deps = createDepsWithIndexers([
      { ...indexer, kind: 'torznab', config: { ...indexer.config, endpoint: 'https://unavailable.test' } },
      indexer,
    ])
    const fetch = vi.fn(async (url: URL) =>
      url.hostname === 'unavailable.test'
        ? new Response('', { status: 503 })
        : (prowlarrIndexers(url) ?? Response.json([{ guid: 'healthy', title: 'Film' }])),
    )
    vi.stubGlobal('fetch', fetch)
    const results = await searchIndexers(deps, { query: 'Film', intent: { kind: 'movie', title: 'Film' } })
    expect(results.map((item) => item.id)).toEqual(['healthy'])
  })
})
