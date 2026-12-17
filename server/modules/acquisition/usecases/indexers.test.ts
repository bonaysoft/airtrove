import { knabenIndexerGateway } from '@server/modules/acquisition/gateways/knaben'
import { prowlarrIndexerGateway } from '@server/modules/acquisition/gateways/prowlarr'
import { DEFAULT_KNABEN_ENDPOINT } from '@shared/types/acquisition'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { torznabIndexerGateway } from '../gateways/torznab'
import type { IndexerRecord } from '../ports'
import type { Deps } from './deps'
import {
  checkIndexerHealth,
  deleteIndexer,
  getIndexer,
  getIndexerHealth,
  listIndexers,
  searchIndexers,
  searchIndexersInPriority,
  updateIndexer,
} from './indexers'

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
  mediaKinds: ['video', 'music', 'book'],
  createdAt: '2026-06-04T00:00:00.000Z',
  updatedAt: '2026-06-04T00:00:00.000Z',
}

describe('searchIndexers', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('stops at the first accepted group without recording a skipped retry as a success [spec: indexing/batches]', async () => {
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
      if (url.searchParams.get('t') === 'caps') return new Response('<caps><routing version="1"/></caps>')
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
      { query: 'song', intent: { kind: 'song' as const, title: 'song' } },
      { query: 'song', broadFallback: true },
    ]
    const result = await searchIndexersInPriority(
      deps,
      'music',
      inputs,
      (items) => items.find((item) => item.indexer === 'Files' && item.title === 'Release 1') ?? null,
    )
    expect(result.choice?.title).toBe('Release 1')
    expect(batches).toEqual(['0', '1'])
    vi.stubGlobal('fetch', async () => new Response('', { status: 502 }))
    await expect(searchIndexersInPriority(deps, 'music', inputs, () => null)).rejects.toThrow('Torznab search failed')
  })

  it('runs one atomic search against enabled indexers', async () => {
    const fetch = vi.fn().mockImplementation(() =>
      Promise.resolve(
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

    const results = await searchIndexers(createDepsWithIndexers([indexer]), 'video', {
      query: 'Dune 2021',
      searchType: 'search',
      categories: [2000, 2040],
    })

    expect(results.map((item) => item.id)).toEqual(['release-1'])
    expect(fetch).toHaveBeenCalledTimes(1)

    const url = new URL(fetch.mock.calls[0][0].toString())
    expect(url.searchParams.get('query')).toBe('Dune 2021')
    expect(url.searchParams.get('type')).toBe('search')
    expect(url.searchParams.getAll('categories')).toEqual(['2000', '2040'])
  })

  it('asks only the indexers used for the kind searched [spec: indexing/search-by-use]', async () => {
    const musicOnly: IndexerRecord = {
      ...indexer,
      id: 'music-index',
      config: { ...indexer.config, endpoint: 'http://music-index.local' },
      mediaKinds: ['music'],
    }
    const videoOnly: IndexerRecord = {
      ...indexer,
      id: 'video-index',
      config: { ...indexer.config, endpoint: 'http://video-index.local' },
      mediaKinds: ['video'],
    }
    const fetch = vi.fn(async (input: string | URL) =>
      Response.json([{ guid: new URL(input.toString()).host, title: 'Dune 2021 1080p' }]),
    )
    vi.stubGlobal('fetch', fetch)
    const deps = createDepsWithIndexers([musicOnly, videoOnly])

    const films = await searchIndexers(deps, 'video', { query: 'Dune 2021' })
    const songs = await searchIndexers(deps, 'music', { query: 'Artist Song', searchType: 'audiosearch' })

    expect(films.map((item) => item.id)).toEqual(['video-index.local'])
    expect(songs.map((item) => item.id)).toEqual(['music-index.local'])
    expect(fetch).toHaveBeenCalledTimes(2)
  })

  it('names a release by its indexer when the indexer does not name where it found it', async () => {
    const named: IndexerRecord = { ...indexer, description: 'My index' }
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        Response.json([
          { guid: 'unnamed', title: 'Song [FLAC]' },
          { guid: 'named', title: 'Dune 2021 1080p', indexer: 'Tracker' },
        ]),
      ),
    )

    const results = await searchIndexers(createDepsWithIndexers([named]), 'video', { query: 'Dune 2021' })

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
      mediaKinds: ['video', 'music', 'book'],
      createdAt: '2026-06-04T00:00:00.000Z',
      updatedAt: '2026-06-04T00:00:00.000Z',
    }
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const fetch = vi.fn(async (input: string | URL) => {
      if (input.toString().includes('knaben')) {
        return new Response(null, { status: 429 })
      }
      return Response.json([{ guid: 'prowlarr-1', title: 'Dune 2021 1080p' }])
    })
    vi.stubGlobal('fetch', fetch)

    const results = await searchIndexers(createDepsWithIndexers([knaben, indexer]), 'video', { query: 'Dune 2021' })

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
      mediaKinds: ['video', 'music', 'book'],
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
  const deps = { indexersRepo: { get: async () => indexer, update, delete: remove } } as never as Deps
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
    { ...input, description: indexer.description ?? undefined, priority: 1, mediaKinds: ['video', 'music', 'book'] },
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
    indexerGateways: {
      prowlarr: prowlarrIndexerGateway,
      knaben: knabenIndexerGateway,
      torznab: torznabIndexerGateway,
    },
  } as unknown as Deps
}
