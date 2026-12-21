import { indexerGateways } from '@server/modules/acquisition/gateways/indexers'
import { prowlarrIndexerGateway } from '@server/modules/acquisition/gateways/prowlarr'
import { answerAnynab, fileRelease, shareRelease, torrentRelease } from '@server/test-support/anynab-addon'
import { DEFAULT_KNABEN_ENDPOINT, type IndexerInput, type IndexerSearchItem } from '@shared/types/acquisition'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  type IndexerCapabilities,
  type IndexerRecord,
  IndexerSearchError,
  type IndexerSearchInput,
  type IndexerSearchPage,
  ShareIndexersNotConfiguredError,
} from '../ports'
import type { Deps } from './deps'
import {
  checkIndexerHealth,
  deleteIndexer,
  getIndexer,
  getIndexerHealth,
  listIndexers,
  type ManualSearchPage,
  moveNabMuxIndexers,
  probeEnabledIndexers,
  searchIndexers,
  searchIndexersAtOnce,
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
        kind: 'anynab',
        description: 'Files',
        config: { ...indexer.config, endpoint: 'https://groups.test/anynab' },
      },
    ])
    const batches: string[] = []
    vi.stubGlobal('fetch', async (request: URL | string) =>
      answerAnynab(new URL(request), {
        kinds: ['song'],
        releases: () => {
          const batch = new URL(request).searchParams.get('cursor') ?? '0'
          batches.push(batch)
          return {
            items: [fileRelease(`r${batch}`, `Release ${batch}`, 'https://groups.test/file')],
            nextCursor: String(Number(batch) + 1),
          }
        },
      }),
    )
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
    await expect(searchIndexersInPriority(deps, inputs, () => null)).rejects.toThrow(
      'The addon failed with status 502.',
    )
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

  it('names every release by its indexer, and where the indexer found it when it says [spec: indexing/anynab/searched-manually]', async () => {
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

    expect(results.map((item) => [item.indexer, item.origin?.name ?? null])).toEqual([
      ['My index', null],
      ['My index', 'Tracker'],
    ])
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
      indexerGateways: { prowlarr: prowlarrIndexerGateway, knaben: indexerGateways.knaben },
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
  let suite = 0
  beforeEach(() => {
    suite++
  })
  const row = (id: string, kind: IndexerRecord['kind'] = 'anynab'): IndexerRecord => ({
    ...indexer,
    id,
    kind,
    priority: 99,
    config: {
      endpoint: kind === 'anynab' ? `https://${id}.s${suite}.test/anynab` : `https://${id}.test`,
      options: {},
      credentials: {},
    },
  })
  const hostOf = (url: URL) => url.hostname.split('.')[0]!
  const input = { query: 'Airbag', intent: { kind: 'song' as const, title: 'Airbag' } }
  const songs = (title: string) => [fileRelease(title, title, 'https://files.test/song')]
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
    vi.stubGlobal('fetch', async (request: URL | string) => {
      const url = new URL(request)
      const listed = prowlarrIndexers(url)
      if (listed) return listed
      if (url.pathname === '/anynab/manifest') return answerAnynab(url, { kinds: ['song'] })!
      const host = hostOf(url)
      seen.push(host)
      if (host === 'one') await started
      if (host === 'two') release()
      if (host === 'bad') return new Response('', { status: 503 })
      return answerAnynab(url, { releases: () => ({ items: songs(`Airbag ${host}`), nextCursor: '1' }) })!
    })
    const result = await searchIndexersInPriority(
      deps,
      [input],
      (items) => items.find((i) => i.title === 'Airbag two') ?? null,
      (item) => item,
    )
    expect(result.indexerId).toBe('two')
    expect(seen.sort()).toEqual(['bad', 'one', 'two'])
    expect(result.releases.map((i) => i.title)).toEqual(['Airbag one', 'Airbag two'])
  })
  it('returns an unused recovery lease when the direct catalogue satisfies a song', async () => {
    const expired = Date.now() - 1
    const tracker = { ...row('waiting', 'torznab'), recovery: { failures: 2, retryAt: expired } }
    const deps = createDepsWithIndexers([tracker, row('catalogue')])
    deps.indexersRepo.claimRetry = vi.fn().mockResolvedValue(true)
    deps.indexersRepo.recordResult = vi.fn()
    const seen: string[] = []
    vi.stubGlobal('fetch', async (request: URL | string) => {
      const url = new URL(request)
      if (url.searchParams.get('t') === 'caps')
        return new Response('<caps><searching><music-search available="yes"/></searching></caps>')
      if (url.pathname === '/anynab/manifest') return answerAnynab(url, { kinds: ['song'] })!
      seen.push(hostOf(url))
      return answerAnynab(url, { releases: () => songs('Airbag') }) ?? new Response('<rss/>')
    })
    await searchIndexersInPriority(deps, [input], (items) => items[0])
    expect(seen).toEqual(['catalogue'])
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
      const host = hostOf(url)
      if (url.pathname === '/anynab/manifest')
        return answerAnynab(url, { kinds: host === 'files' ? ['song'] : ['movie', 'tv'] })!
      seen.push(host)
      if (host === 'legacy') return Response.json({ hits: [] })
      return answerAnynab(url, { releases: () => songs('Airbag') })!
    })
    const manual = await searchIndexers(deps, input)
    expect(manual.map((i) => i.title)).toEqual(['Airbag'])
    expect(seen.sort()).toEqual(['files', 'legacy'])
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
    const searchAll = async (config: { endpoint: string }) => {
      calls.push(config.endpoint)
      return { items: [], more: false }
    }
    Object.assign(deps.indexerGateways, {
      knaben: { ...indexerGateways.knaben, searchAll },
      yts: { ...indexerGateways.yts, searchAll },
      subsplease: { ...indexerGateways.subsplease, searchAll },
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
      at('routed', 'anynab', 'https://routed.serve.test/anynab'),
      at('standard', 'torznab', 'https://standard.serve.test/api'),
      at('prowlarr', 'prowlarr', 'https://prowlarr.serve.test'),
      at('yts', 'yts', 'https://yts.serve.test'),
    ])
    const searched: string[] = []
    vi.stubGlobal('fetch', async (request: URL | string) => {
      const url = new URL(request)
      const host = url.hostname.split('.')[0]!
      if (url.searchParams.get('t') === 'caps')
        return new Response('<caps><categories><category id="7000"/></categories></caps>')
      if (url.pathname === '/anynab/manifest') return answerAnynab(url, { kinds: ['song'] })!
      const listed = prowlarrIndexers(url, [5000])
      if (listed) return listed
      searched.push(host)
      if (host === 'routed') return answerAnynab(url)!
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

describe('a share search with no share indexer', () => {
  const shareSearch: IndexerSearchInput = { query: 'Dune', intent: film, protocol: 'cloudshare' }

  it('says no indexer serves shares when a torrent indexer is cooling down', async () => {
    const cooling = {
      ...indexer,
      id: 'cooling-torrent',
      kind: 'knaben' as const,
      recovery: { failures: 2, retryAt: Date.now() + 60_000 },
    }
    await expect(searchIndexers(createDepsWithIndexers([cooling]), shareSearch)).rejects.toBeInstanceOf(
      ShareIndexersNotConfiguredError,
    )
  })

  it('says no indexer serves shares when no indexer is cooling down', async () => {
    const torrentOnly = { ...indexer, id: 'torrent-only', kind: 'knaben' as const }
    await expect(searchIndexers(createDepsWithIndexers([torrentOnly]), shareSearch)).rejects.toBeInstanceOf(
      ShareIndexersNotConfiguredError,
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
      kind: 'anynab' as const,
      config: { ...indexer.config, endpoint: 'https://recovery.test/anynab' },
      recovery: { failures: 2, retryAt: Date.now() - 1 },
    }
    const deps = createDepsWithIndexers([row])
    deps.indexersRepo.claimRetry = vi.fn().mockResolvedValueOnce(false).mockResolvedValue(true)
    deps.indexersRepo.recordResult = vi.fn(async () => ({ failures: 0, retryAt: 0 }))
    const fetch = vi.fn(async (request: URL | string) => answerAnynab(new URL(request), { kinds: ['movie'] })!)
    vi.stubGlobal('fetch', fetch)
    await deps.indexerGateways.anynab.probe(row.config)
    const run = () => searchIndexers(deps, { query: 'Film', intent: { kind: 'movie', title: 'Film' } })
    await expect(run()).rejects.toThrow('cooling down')
    expect(fetch).toHaveBeenCalledTimes(1)
    await expect(run()).resolves.toEqual([])
    expect(fetch.mock.calls.map(([url]) => new URL(url).pathname)).toEqual([
      '/anynab/manifest',
      '/anynab/manifest',
      '/anynab/releases',
    ])
    expect(row.recovery).toEqual({ failures: 0, retryAt: 0 })
  })
  it('keeps the recovery lease through a failed search and releases unused probes', async () => {
    const expired = Date.now() - 1
    const recovering = {
      ...indexer,
      kind: 'anynab' as const,
      config: { ...indexer.config, endpoint: 'https://lease.test/anynab' },
      recovery: { failures: 2, retryAt: expired },
    }
    const deps = createDepsWithIndexers([recovering])
    const claim = vi.fn().mockResolvedValue(true)
    deps.indexersRepo.claimRetry = claim
    deps.indexersRepo.recordResult = vi.fn(async () => ({ failures: 3, retryAt: Date.now() + 60000 }))
    vi.stubGlobal('fetch', async (request: URL | string) =>
      new URL(request).pathname === '/anynab/manifest'
        ? answerAnynab(new URL(request), { kinds: ['movie'] })!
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

describe('NabMux added as Torznab [spec: indexing/anynab/nabmux-moved]', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  function repoOf(rows: IndexerRecord[]) {
    return {
      list: async () => rows,
      listEnabled: async () => rows.filter((row) => row.enabled),
      update: vi.fn(async (id: string, input: IndexerInput, expectedUpdatedAt: string) => {
        const index = rows.findIndex((row) => row.id === id && row.updatedAt === expectedUpdatedAt)
        if (index < 0) return null
        const current = rows[index]!
        rows[index] = {
          ...current,
          kind: input.kind,
          description: input.description ?? null,
          config: { endpoint: input.endpoint, credentials: input.credentials, options: input.options },
          enabled: input.enabled,
          priority: input.priority ?? current.priority,
          updatedAt: new Date(Date.parse(current.updatedAt) + 1).toISOString(),
        }
        return rows[index]
      }),
      setHealth: async () => null,
    }
  }

  it('moves to Anynab with its key, order and switch, once, and its shares and files reach a search', async () => {
    vi.spyOn(console, 'info').mockImplementation(() => undefined)
    const nabmux: IndexerRecord = {
      ...indexer,
      id: 'nabmux',
      kind: 'torznab',
      description: 'NabMux',
      config: { endpoint: 'https://nabmux.move.test/api', credentials: { apiKey: 'nab-key' }, options: {} },
      enabled: false,
      priority: 3,
    }
    const jackett: IndexerRecord = {
      ...indexer,
      id: 'jackett',
      kind: 'torznab',
      config: {
        endpoint: 'https://jackett.move.test/api/v2.0/indexers/all/results/torznab',
        credentials: {},
        options: {},
      },
    }
    const rows = [nabmux, jackett]
    const deps = { ...createDepsWithIndexers(rows), indexersRepo: repoOf(rows) } as unknown as Deps
    const asked: { url: URL; key: string | null }[] = []
    vi.stubGlobal('fetch', async (request: URL | string, init?: RequestInit) => {
      const url = new URL(request)
      if (url.hostname !== 'nabmux.move.test') return new Response('not found', { status: 404 })
      asked.push({ url, key: new Headers(init?.headers).get('Authorization') })
      return answerAnynab(url, {
        releases: () => [
          torrentRelease('t1', 'Dune 2021 1080p'),
          fileRelease('f1', 'Dune 2021 1080p WEB-DL.mkv', 'https://cdn.test/dune.mkv'),
          shareRelease('s1', 'Dune 2021 1080p', { provider: 'quark', url: 'https://pan.quark.cn/s/1' }),
          shareRelease('s2', 'Dune 2021 2160p', { provider: 'baidu', url: 'https://pan.baidu.com/s/2' }),
        ],
      })
    })

    await moveNabMuxIndexers(deps)
    await moveNabMuxIndexers(deps)

    expect(deps.indexersRepo.update).toHaveBeenCalledTimes(1)
    expect(rows[0]).toMatchObject({
      id: 'nabmux',
      kind: 'anynab',
      description: 'NabMux',
      config: { endpoint: 'https://nabmux.move.test/anynab', credentials: { apiKey: 'nab-key' } },
      enabled: false,
      priority: 3,
    })
    expect(rows[1]).toBe(jackett)

    rows[0] = { ...rows[0]!, enabled: true }
    const search = (input: Partial<IndexerSearchInput>) =>
      searchIndexersInPriority(
        deps,
        [{ query: 'Dune 2021', title: 'Dune', year: '2021', intent: { kind: 'movie', title: 'Dune' }, ...input }],
        () => null,
      )
    const found = await search({})
    expect(found.releases.map((item) => [item.id, item.protocol])).toEqual([
      ['t1', 'torrent'],
      ['f1', 'http'],
    ])
    const shares = await search({ protocol: 'cloudshare' })
    expect(shares.releases.map((item) => [item.id, item.provider])).toEqual([
      ['s1', 'quark'],
      ['s2', 'baidu'],
    ])
    const searches = asked.filter(({ url }) => url.pathname === '/anynab/releases')
    expect(Object.fromEntries(searches[0]!.url.searchParams)).toEqual({
      protocol: 'torrent,http',
      kind: 'movie',
      q: 'Dune 2021',
      title: 'Dune',
      year: '2021',
    })
    expect(searches.every(({ key }) => key === 'Bearer nab-key')).toBe(true)
  })

  it('leaves a Torznab indexer alone when its address serves no Anynab addon', async () => {
    const other: IndexerRecord = {
      ...indexer,
      id: 'other',
      kind: 'torznab',
      config: { endpoint: 'https://other.move.test/api', credentials: {}, options: {} },
    }
    const broken: IndexerRecord = { ...other, id: 'broken', config: { ...other.config, endpoint: 'not a url' } }
    const rows = [other, broken]
    const deps = { ...createDepsWithIndexers(rows), indexersRepo: repoOf(rows) } as unknown as Deps
    vi.stubGlobal('fetch', async () => new Response('not found', { status: 404 }))
    await moveNabMuxIndexers(deps)
    expect(deps.indexersRepo.update).not.toHaveBeenCalled()
  })
})

describe('a search by hand [spec: indexing/search/manual-all-at-once]', () => {
  afterEach(() => vi.restoreAllMocks())

  const item = (title: string): IndexerSearchItem => ({
    id: title,
    downloadTarget: null,
    title,
    fileName: null,
    indexer: '',
    size: null,
    seeders: 1,
    leechers: 0,
    files: null,
    protocol: 'torrent',
    publishDate: null,
    downloadUrl: null,
    magnetUrl: `magnet:?xt=urn:btih:${title}`,
    infoUrl: null,
    infoHash: null,
    categories: [],
    categoryIds: [],
    indexerFlags: [],
    imdbId: null,
    tmdbId: null,
    tvdbId: null,
  })
  const at = (id: string, kind: IndexerRecord['kind']): IndexerRecord => ({
    ...indexer,
    id,
    kind,
    description: id,
    config: { endpoint: `https://${id}.test`, credentials: {}, options: {} },
  })
  const names: IndexerSearchInput[] = [
    { query: 'Dune', intent: film },
    { query: '沙丘', intent: film },
  ]

  function heldIndexers() {
    const asked: string[] = []
    const held = new Map<string, (page: IndexerSearchPage) => void>()
    const hold = (key: string) =>
      new Promise<IndexerSearchPage>((resolve) => {
        asked.push(key)
        held.set(key, resolve)
      })
    const deps = createDepsWithIndexers([at('general', 'knaben'), at('specialist', 'anynab')])
    Object.assign(deps.indexerGateways, {
      anynab: {
        ...indexerGateways.anynab,
        capabilities: async () => ({ ...EVERY, reach: 'specialist', routed: true }),
        searchPage: (_config: unknown, input: IndexerSearchInput, batch: number, cursor?: string) =>
          hold(`specialist ${input.query} ${batch} ${cursor ?? '-'}`),
      },
      knaben: {
        ...indexerGateways.knaben,
        capabilities: async () => EVERY,
        searchAll: (_config: unknown, input: IndexerSearchInput) => hold(`general ${input.query}`),
      },
    })
    const answer = (key: string, page: IndexerSearchPage) => {
      const resolve = held.get(key)
      if (!resolve) throw new Error(`${key} was not asked`)
      resolve(page)
    }
    return { deps, asked, answer }
  }

  it('asks every group under every name at once, and reads each indexer pages in turn', async () => {
    const { deps, asked, answer } = heldIndexers()
    const pages: ManualSearchPage[] = []
    const totals: number[] = []
    const logged = vi.spyOn(console, 'info').mockImplementation(() => undefined)
    const searching = searchIndexersAtOnce(deps, names, {
      start: (total) => totals.push(total),
      page: (page) => pages.push(page),
    })

    await vi.waitFor(() => expect(asked).toHaveLength(4))
    expect(asked.sort()).toEqual(['general Dune', 'general 沙丘', 'specialist Dune 0 -', 'specialist 沙丘 0 -'])
    expect(totals).toEqual([2])

    answer('specialist Dune 0 -', { items: [item('Dune 2021 1080p')], more: true, cursor: 'c1' })
    await vi.waitFor(() => expect(pages).toHaveLength(1))
    expect(pages[0]).toMatchObject({ indexerId: 'specialist', completed: 0, total: 2 })
    expect(pages[0].items.map(({ title }) => title)).toEqual(['Dune 2021 1080p'])
    await vi.waitFor(() => expect(asked).toContain('specialist Dune 1 c1'))
    expect(asked.filter((key) => key.startsWith('specialist 沙丘'))).toEqual(['specialist 沙丘 0 -'])

    answer('general 沙丘', { items: [item('沙丘 2021')], more: false, failedSources: ['Mirror'] })
    answer('general Dune', { items: [], more: false })
    await vi.waitFor(() => expect(pages).toHaveLength(3))
    expect(pages.at(-1)).toMatchObject({ indexerId: 'general', completed: 1, total: 2 })
    expect(pages.flatMap((page) => page.failedSources)).toEqual(['Mirror'])

    answer('specialist Dune 1 c1', { items: [], more: false })
    answer('specialist 沙丘 0 -', { items: [], more: false })
    await searching
    expect(pages.at(-1)).toMatchObject({ completed: 2, total: 2 })

    const lines = logged.mock.calls.map(([line]) => JSON.parse(String(line)))
    expect(lines).toContainEqual(
      expect.objectContaining({
        event: 'indexer.search.page',
        indexerId: 'specialist',
        batch: 1,
        resultCount: 0,
        latencyMs: expect.any(Number),
      }),
    )
    expect(lines.filter((line) => line.event === 'indexer.search.page')).toHaveLength(5)
  })

  it('names an indexer that fails as it fails, while the others still answer', async () => {
    const { deps, asked, answer } = heldIndexers()
    Object.assign(deps.indexerGateways.knaben, { searchAll: async () => Promise.reject(new Error('down')) })
    vi.spyOn(console, 'info').mockImplementation(() => undefined)
    const pages: ManualSearchPage[] = []
    const searching = searchIndexersAtOnce(deps, names, { start: () => undefined, page: (page) => pages.push(page) })
    await vi.waitFor(() => expect(pages.filter((page) => page.indexerId === 'general')).toHaveLength(2))
    expect(pages.flatMap((page) => page.failedSources)).toEqual(['general'])
    expect(pages.at(-1)).toMatchObject({ completed: 1, total: 2 })
    await vi.waitFor(() => expect(asked).toHaveLength(2))
    for (const key of [...asked]) answer(key, { items: [], more: false })
    await searching
  })

  it('does not name a recovering indexer as failed when it answers one name and refuses another', async () => {
    const recovering = {
      ...at('recovering', 'anynab'),
      recovery: { failures: 2, retryAt: Date.now() - 1 },
    }
    const deps = createDepsWithIndexers([recovering])
    deps.indexersRepo.claimRetry = vi.fn().mockResolvedValue(true)
    deps.indexersRepo.recordResult = vi.fn(async () => ({ failures: 0, retryAt: 0 }))
    Object.assign(deps.indexerGateways, {
      anynab: {
        ...indexerGateways.anynab,
        capabilities: async () => ({ ...EVERY, reach: 'specialist', routed: true }),
        searchPage: async (_config: unknown, input: IndexerSearchInput) => ({
          items: input.query === 'Dune' ? [item('Dune 2021 1080p')] : [],
          more: false,
        }),
      },
    })
    vi.spyOn(console, 'info').mockImplementation(() => undefined)
    const pages: ManualSearchPage[] = []
    await searchIndexersAtOnce(deps, names, { start: () => undefined, page: (page) => pages.push(page) })
    expect(pages.flatMap((page) => page.items).map(({ title }) => title)).toEqual(['Dune 2021 1080p'])
    expect(pages.flatMap((page) => page.failedSources)).toEqual([])
    expect(pages.at(-1)).toMatchObject({ completed: 1, total: 1 })
  })

  it('reports a cooling indexer that answers no name as it does today', async () => {
    const cooling = {
      ...at('cooling', 'anynab'),
      recovery: { failures: 2, retryAt: Date.now() + 60_000 },
    }
    const deps = createDepsWithIndexers([cooling])
    const pages: ManualSearchPage[] = []
    const searching = searchIndexersAtOnce(deps, names, {
      start: () => undefined,
      page: (page) => pages.push(page),
    })
    await expect(searching).rejects.toBeInstanceOf(IndexerSearchError)
    await expect(searching).rejects.toThrow('Indexers unavailable or cooling down')
    expect(pages).toEqual([])
  })

  it('still names an indexer that errors under one name while answering another', async () => {
    const deps = createDepsWithIndexers([at('flaky', 'anynab')])
    Object.assign(deps.indexerGateways, {
      anynab: {
        ...indexerGateways.anynab,
        capabilities: async () => ({ ...EVERY, reach: 'specialist', routed: true }),
        searchPage: async (_config: unknown, input: IndexerSearchInput) => {
          if (input.query === 'Dune') return { items: [item('Dune 2021 1080p')], more: false }
          throw new Error('indexer broke')
        },
      },
    })
    vi.spyOn(console, 'info').mockImplementation(() => undefined)
    const pages: ManualSearchPage[] = []
    await searchIndexersAtOnce(deps, names, { start: () => undefined, page: (page) => pages.push(page) })
    expect(pages.flatMap((page) => page.items).map(({ title }) => title)).toEqual(['Dune 2021 1080p'])
    expect(pages.flatMap((page) => page.failedSources)).toEqual(['flaky'])
  })

  it('leaves the automatic search its priority order and its stop at an accepted release', async () => {
    const { deps, asked, answer } = heldIndexers()
    vi.spyOn(console, 'info').mockImplementation(() => undefined)
    const automatic = searchIndexersInPriority(deps, names, (found) => found[0] ?? null)

    await vi.waitFor(() => expect(asked).toEqual(['specialist Dune 0 -']))
    answer('specialist Dune 0 -', { items: [item('Dune 2021 1080p')], more: true, cursor: 'c1' })
    expect((await automatic).choice?.title).toBe('Dune 2021 1080p')
    expect(asked).toEqual(['specialist Dune 0 -'])
  })
})
