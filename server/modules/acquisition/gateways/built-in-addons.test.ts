import { afterEach, describe, expect, it, vi } from 'vitest'
import type { IndexerSearchInput } from '../ports'
import { knabenAddon } from './addons/knaben'
import { subsPleaseAddon } from './addons/subsplease'
import { torrentsCsvAddon } from './addons/torrentscsv'
import { ytsAddon } from './addons/yts'
import { ANYNAB_API_VERSION, manifestSchema } from './anynab-mapping'
import { type BuiltInAddon, builtInAddonGateway } from './built-in-addon'
import { indexerGateways } from './indexers'

const config = { endpoint: 'https://indexer.test', credentials: {}, options: {} }
const hash = 'a'.repeat(40)
const movie = (title: string, extra: Partial<IndexerSearchInput> = {}): IndexerSearchInput => ({
  query: title,
  intent: { kind: 'movie', title },
  ...extra,
})

afterEach(() => vi.unstubAllGlobals())

describe('the public sites are built-in Anynab addons [spec: indexing/anynab/built-in-addons]', () => {
  it('each describes itself in a valid Anynab manifest and is routed by it as before', async () => {
    const fetch = vi.fn()
    vi.stubGlobal('fetch', fetch)
    const every = ['movie', 'tv', 'album', 'song', 'ebook', 'audiobook']
    const addons: [BuiltInAddon, string[], string][] = [
      [ytsAddon, ['movie'], 'specialist'],
      [subsPleaseAddon, ['tv'], 'specialist'],
      [torrentsCsvAddon, every, 'public'],
      [knabenAddon, every, 'public'],
    ]
    for (const [addon, kinds, reach] of addons) {
      const manifest = manifestSchema.parse({
        ...addon.manifest,
        apiVersions: [ANYNAB_API_VERSION],
        auth: 'none',
      })
      expect(manifest.protocols).toEqual(['torrent'])
      await expect(builtInAddonGateway(addon).capabilities(config, true)).resolves.toEqual({
        kinds,
        reach,
        routed: false,
        protocols: ['torrent'],
        direct: false,
      })
    }
    expect(fetch).not.toHaveBeenCalled()
  })

  it('asks the addon only for what its manifest honours, and nothing for a kind or protocol it does not serve', async () => {
    const search = vi.fn(async (_endpoint: string, _params: URLSearchParams) => ({ items: [] }))
    const gateway = builtInAddonGateway({ ...ytsAddon, search })
    await gateway.search(config, movie('A Film', { query: 'A Film 2025', imdbId: '1234567', year: '2025', tmdbId: 9 }))
    expect(Object.fromEntries(search.mock.calls[0]![1])).toEqual({
      protocol: 'torrent',
      kind: 'movie',
      q: 'A Film 2025',
      imdbId: 'tt1234567',
      year: '2025',
    })
    await gateway.search(config, { query: 'show', intent: { kind: 'tv', title: 'show' } })
    await gateway.search(config, movie('film', { protocol: 'cloudshare' }))
    expect(search).toHaveBeenCalledOnce()
    await gateway.search(config, { query: 'Film', intent: { kind: 'video' } })
    expect(Object.fromEntries(search.mock.calls[1]![1])).toEqual({
      protocol: 'torrent',
      q: 'Film',
    })
  })

  it('YTS searches by IMDb ID and flattens valid movie variants', async () => {
    const fetch = vi.fn(async (_url: URL) =>
      Response.json({
        status: 'ok',
        data: {
          movies: [
            null,
            { title: 'Pending', year: 2025 },
            {
              title: 'A Film',
              year: 2025,
              imdb_code: 'tt1234567',
              url: 'https://yts.test/movies/a-film',
              torrents: [
                { hash: 'bad', quality: '720p' },
                {
                  hash: hash.toUpperCase(),
                  quality: '2160p',
                  type: 'bluray',
                  video_codec: 'x265',
                  size_bytes: 1_000_000,
                  seeds: 50,
                  peers: 5,
                  date_uploaded_unix: 1_767_225_600,
                  url: 'https://yts.test/torrent/download',
                },
              ],
            },
          ],
        },
      }),
    )
    vi.stubGlobal('fetch', fetch)
    const gateway = indexerGateways.yts
    const releases = await gateway.search(config, movie('A Film', { query: 'A Film 2025', imdbId: 'tt1234567' }))

    expect(fetch.mock.calls[0]?.[0].searchParams.get('query_term')).toBe('tt1234567')
    expect(releases).toEqual([
      expect.objectContaining({
        id: hash,
        title: 'A Film 2025 2160p BluRay x265 YTS',
        indexer: '',
        protocol: 'torrent',
        imdbId: 1234567,
        infoHash: hash,
        magnetUrl: `magnet:?xt=urn:btih:${hash}&dn=A%20Film%202025%202160p%20BluRay%20x265%20YTS`,
        downloadUrl: 'https://yts.test/torrent/download',
        infoUrl: 'https://yts.test/movies/a-film',
        seeders: 50,
        leechers: 5,
        size: 1_000_000,
        publishDate: '2026-01-01T00:00:00.000Z',
        categoryIds: [2000],
      }),
    ])
    expect(gateway.matchesDownloadUrl(config, 'https://yts.test/torrent/download')).toBe(false)
    await expect(gateway.resolveDownloadSource(config, '')).resolves.toBeNull()
  })

  it('YTS searches by title without the year when the work has no IMDb ID', async () => {
    const fetch = vi.fn(async (_url: URL) => Response.json({ status: 'ok', data: { movies: null } }))
    vi.stubGlobal('fetch', fetch)
    await expect(
      indexerGateways.yts.search(config, movie('A Film', { query: 'A Film 2025', year: '2025' })),
    ).resolves.toEqual([])
    expect(fetch.mock.calls[0]?.[0].searchParams.get('query_term')).toBe('A Film')
  })

  it('TorrentsCSV searches by keyword and skips rows without a valid hash', async () => {
    const fetch = vi.fn(async (_url: URL) =>
      Response.json({
        torrents: [
          null,
          { name: 'bad hash', infohash: 'invalid' },
          {
            name: 'Public album FLAC',
            infohash: hash,
            size_bytes: 2_000_000,
            seeders: 10,
            leechers: 2,
            created_unix: 1_767_225_600,
          },
        ],
      }),
    )
    vi.stubGlobal('fetch', fetch)
    const releases = await indexerGateways.torrentscsv.search(config, {
      query: 'Public album',
      intent: { kind: 'album', title: 'Public album' },
    })

    expect(fetch.mock.calls[0]?.[0].pathname).toBe('/service/search')
    expect(fetch.mock.calls[0]?.[0].searchParams.get('q')).toBe('Public album')
    expect(releases).toEqual([
      expect.objectContaining({
        title: 'Public album FLAC',
        indexer: '',
        infoHash: hash,
        seeders: 10,
        leechers: 2,
        size: 2_000_000,
        publishDate: '2026-01-01T00:00:00.000Z',
        categoryIds: [3000],
      }),
    ])
  })

  it('SubsPlease searches by the show title and keeps upstream magnets and reported sizes', async () => {
    const magnet = `magnet:?xt=urn:btih:${hash}&dn=Example%20Anime%20-%2003%20%281080p%29&xl=800000`
    const base32Magnet = 'magnet:?xt=urn:btih:UZ53NBRC62PQOIRCBI6GW55E2SNZI6NX&tr=udp%3A%2F%2Ftracker.test'
    const fetch = vi.fn(async (_url: URL) =>
      Response.json({
        'Example Anime - 03': {
          release_date: 'Mon, 20 Jul 2026 09:05:00 +0000',
          page: 'example-anime',
          downloads: [
            { magnet, res: '1080' },
            { magnet: base32Magnet, res: '720' },
            { magnet: 'https://example.test/not-a-magnet', res: '720' },
            { magnet: 'magnet:?dn=no-topic', res: '720' },
            { magnet: 'magnet:?xt=urn:btih:short', res: '720' },
          ],
        },
        'Gone - 01': null,
      }),
    )
    vi.stubGlobal('fetch', fetch)
    const releases = await indexerGateways.subsplease.search(config, {
      query: 'Example Anime S02E03',
      intent: { kind: 'tv', title: 'Example Anime', season: 2, episode: 3 },
    })

    expect(fetch.mock.calls[0]?.[0].searchParams.get('s')).toBe('Example Anime')
    expect(releases).toEqual([
      expect.objectContaining({
        title: 'Example Anime - 03 (1080p)',
        indexer: '',
        infoHash: hash,
        magnetUrl: magnet,
        size: 800_000,
        seeders: null,
        publishDate: '2026-07-20T09:05:00.000Z',
        infoUrl: 'https://indexer.test/shows/example-anime/',
        categoryIds: [5000],
      }),
      expect.objectContaining({
        title: 'Example Anime - 03 (720p)',
        infoHash: 'a67bb68622f69f0722220a3c6b77a4d49b9479b7',
        magnetUrl: 'magnet:?xt=urn:btih:a67bb68622f69f0722220a3c6b77a4d49b9479b7&tr=udp%3A%2F%2Ftracker.test',
        size: null,
      }),
    ])
  })

  it('SubsPlease accepts an empty answer and is checked with a search it always answers', async () => {
    const fetch = vi.fn(async (_url: URL) => Response.json([]))
    vi.stubGlobal('fetch', fetch)
    await expect(indexerGateways.subsplease.probe(config)).resolves.toBeUndefined()
    expect(fetch.mock.calls[0]?.[0].searchParams.get('s')).toBe('Kami')
  })

  it('Knaben posts its search with the category of the kind and maps its hits', async () => {
    const fetch = vi.fn(async (_url: string, _init?: RequestInit) =>
      Response.json({
        hits: [
          {
            id: 'hit-1',
            title: 'Dune.Part.Two.2024.2160p.WEB-DL',
            hash: 'ABCDEF1234567890ABCDEF1234567890ABCDEF12',
            magnetUrl: 'magnet:?xt=urn:btih:abcdef1234567890abcdef1234567890abcdef12',
            link: 'https://tracker.test/dune.torrent',
            details: 'https://tracker.test/details/1',
            bytes: 12_345_678,
            seeders: 120,
            peers: 15,
            date: '2026-06-01T00:00:00Z',
            tracker: '1337x',
            categoryId: [3000000],
          },
          {
            title: 'Dune.2021.1080p',
            infoHash: '0123456789ABCDEF0123456789ABCDEF01234567',
            link: 'magnet:?xt=urn:btih:0123456789abcdef0123456789abcdef01234567',
            details: 'not a url',
            bytes: -1,
            cachedOrigin: 'Mirror',
          },
          { title: 'Nothing to download' },
          'not a hit',
        ],
      }),
    )
    vi.stubGlobal('fetch', fetch)

    const items = await indexerGateways.knaben.search(
      { endpoint: 'https://api.knaben.org/v1', credentials: {}, options: {} },
      movie('Dune'),
    )

    const [url, init] = fetch.mock.calls[0]!
    expect(url).toBe('https://api.knaben.org/v1')
    expect(init?.method).toBe('POST')
    expect(JSON.parse(String(init?.body))).toEqual({
      query: 'Dune',
      search_field: 'title',
      order_by: 'seeders',
      order_direction: 'desc',
      size: 50,
      hide_unsafe: true,
      hide_xxx: true,
      categories: [3000000],
    })
    expect(items).toHaveLength(2)
    expect(items[0]).toMatchObject({
      id: 'hit-1',
      title: 'Dune.Part.Two.2024.2160p.WEB-DL',
      indexer: '',
      origin: { name: '1337x', url: null },
      size: 12_345_678,
      seeders: 120,
      leechers: 15,
      protocol: 'torrent',
      infoHash: 'abcdef1234567890abcdef1234567890abcdef12',
      magnetUrl: 'magnet:?xt=urn:btih:abcdef1234567890abcdef1234567890abcdef12',
      downloadUrl: 'https://tracker.test/dune.torrent',
      infoUrl: 'https://tracker.test/details/1',
      publishDate: '2026-06-01T00:00:00.000Z',
      categoryIds: [2000],
    })
    expect(items[1]).toMatchObject({
      id: '0123456789abcdef0123456789abcdef01234567',
      indexer: '',
      origin: { name: 'Mirror', url: null },
      size: null,
      downloadUrl: null,
      infoUrl: null,
      magnetUrl: 'magnet:?xt=urn:btih:0123456789abcdef0123456789abcdef01234567&dn=Dune.2021.1080p',
    })
  })

  it('Knaben maps each kind to its category, and a search by text alone to the kind of each hit', async () => {
    const fetch = vi.fn(async (_url: string, _init?: RequestInit) =>
      Response.json({
        hits: [1002000, 1001000, 2000000, 3000000, 9000000, 5000000].map((category, index) => ({
          id: `hit-${index}`,
          title: `Hit ${index}`,
          hash: String(index).repeat(40),
          categoryId: ['x', category],
        })),
      }),
    )
    vi.stubGlobal('fetch', fetch)
    const kinds = ['album', 'song', 'audiobook', 'ebook', 'tv'] as const
    for (const kind of kinds) await indexerGateways.knaben.search(config, { query: 'q', intent: { kind, title: 'q' } })
    const bodies = fetch.mock.calls.map(([, init]) => JSON.parse(String(init?.body)).categories)
    expect(bodies).toEqual([[1000000], [1000000], [1002000], [9000000], [2000000]])

    const free = await indexerGateways.knaben.search(config, { query: 'q', intent: { kind: 'music' } })
    expect(JSON.parse(String(fetch.mock.calls.at(-1)?.[1]?.body)).categories).toBeUndefined()
    expect(free.map((item) => item.categoryIds)).toEqual([[3030], [3000], [5000], [2000], [7000], []])
  })

  it('reports rate limits, unreachable sites, invalid JSON and error-shaped data as failures', async () => {
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(new Response(null, { status: 429 }))
      .mockResolvedValueOnce(new Response('<html>Unavailable</html>'))
      .mockResolvedValueOnce(Response.json({ message: 'Temporarily unavailable' }))
      .mockRejectedValueOnce(new Error('Connection closed'))
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
    vi.stubGlobal('fetch', fetch)
    await expect(indexerGateways.yts.probe(config)).rejects.toThrow('YTS search failed: 429')
    await expect(indexerGateways.torrentscsv.probe(config)).rejects.toThrow('TorrentsCSV search returned invalid JSON.')
    await expect(indexerGateways.subsplease.probe(config)).rejects.toThrow(
      'SubsPlease search returned an invalid payload.',
    )
    await expect(indexerGateways.yts.probe(config)).rejects.toThrow('YTS search request failed.')
    await expect(indexerGateways.knaben.search(config, movie('Dune'))).rejects.toThrow('Knaben search failed: 503')
  })

  it('refuses an addon that answers with an invalid page', async () => {
    const gateway = builtInAddonGateway({
      ...ytsAddon,
      search: async () => ({ items: 'nope' }) as never,
    })
    await expect(gateway.probe(config)).rejects.toThrow('The addon answered a search with an invalid page.')
  })
})
