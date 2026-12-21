import { isFileRelease, isShareRelease, isTorrentRelease } from '@shared/fulfilment-rules'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { type IndexerRecord, IndexerRefusedError, IndexerSearchError, type IndexerSearchInput } from '../ports'
import type { Deps } from '../usecases/deps'
import { resolveDownloadSource } from '../usecases/downloaders'
import { readIndexerAddon, searchIndexers, searchIndexersInPriority } from '../usecases/indexers'
import { ANYNAB_API_VERSION, anynabIndexerGateway } from './anynab'
import { indexerGateways } from './indexers'

let hosts = 0
const later = () => new Date(Date.now() + 3_600_000).toISOString()
const earlier = () => new Date(Date.now() - 3_600_000).toISOString()

function manifestOf(overrides: Record<string, unknown> = {}) {
  return {
    id: 'com.example.addon',
    name: 'Example Addon',
    version: '1.2.0',
    description: 'Films and music',
    apiVersions: [ANYNAB_API_VERSION],
    auth: 'bearer',
    config: [
      { key: 'region', label: 'Region', type: 'select', options: ['eu', 'us'] },
      { key: 'cookie', label: 'Site cookie', type: 'string', secret: true, required: true },
    ],
    protocols: ['torrent', 'http', 'cloudshare', 'usenet'],
    searches: {
      movie: ['q', 'imdbId', 'tmdbId', 'title', 'year'],
      album: ['q', 'musicbrainzReleaseGroupId', 'artist', 'album', 'year'],
    },
    reach: 'aggregator',
    releaseLookup: true,
    ...overrides,
  }
}

interface Page {
  items: unknown[]
  pagination?: { nextCursor?: string }
  failedSources?: string[]
}

function fakeAddon(
  options: {
    manifest?: unknown
    pages?: Page[]
    lookup?: (id: string) => unknown
    addresses?: Record<string, string[]>
    status?: number
    retryAfter?: string
    manifestResponse?: () => Response
  } = {},
) {
  const host = `addon-${++hosts}.example`
  const base = `https://${host}/anynab`
  const requests: { url: URL; headers: Headers }[] = []
  const previous = globalThis.fetch
  const fetch = vi.fn(async (input: URL | string, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input))
    if (url.hostname !== host && url.hostname !== 'cloudflare-dns.com') return previous(input, init)
    if (url.hostname === 'cloudflare-dns.com') {
      const name = url.searchParams.get('name') ?? ''
      const type = url.searchParams.get('type') === 'AAAA' ? 28 : 1
      const found = (options.addresses?.[name] ?? ['93.184.216.34']).filter((address) =>
        type === 28 ? address.includes(':') : !address.includes(':'),
      )
      return Response.json({ Status: 0, Answer: found.map((data) => ({ type, data })) })
    }
    requests.push({ url, headers: new Headers(init?.headers) })
    if (url.href === `${base}/manifest`)
      return options.manifestResponse?.() ?? Response.json(options.manifest ?? manifestOf())
    if (url.pathname === '/anynab/releases') {
      if (options.status)
        return new Response('{}', {
          status: options.status,
          ...(options.retryAfter === undefined ? {} : { headers: { 'Retry-After': options.retryAfter } }),
        })
      const cursor = url.searchParams.get('cursor')
      return Response.json(options.pages?.[cursor ? Number(cursor) : 0] ?? { items: [] })
    }
    const lookedUp = /^\/anynab\/releases\/(.+)$/.exec(url.pathname)?.[1]
    if (lookedUp && options.lookup) {
      const release = options.lookup(decodeURIComponent(lookedUp))
      return release ? Response.json(release) : new Response('{}', { status: 404 })
    }
    return new Response('not found', { status: 404 })
  })
  vi.stubGlobal('fetch', fetch)
  return { base, host, requests, fetch }
}

function addonRow(base: string, overrides: Partial<IndexerRecord> = {}): IndexerRecord {
  return {
    id: `row-${base}`,
    description: 'My addon',
    kind: 'anynab',
    config: {
      endpoint: base,
      credentials: { apiKey: 'key-1', 'config.cookie': 'c00kie-secret' },
      options: { 'config.region': 'eu' },
    },
    enabled: true,
    healthStatus: 'online',
    healthMessage: null,
    healthCheckedAt: null,
    priority: 1,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
    ...overrides,
  }
}

function depsWith(rows: IndexerRecord[]): Deps {
  return {
    indexersRepo: { list: async () => rows, listEnabled: async () => rows },
    indexerGateways: { ...indexerGateways },
  } as unknown as Deps
}

const torrent = (id: string, title = 'Dune.2021.1080p.BluRay', extra: Record<string, unknown> = {}) => ({
  id,
  protocol: 'torrent',
  title,
  kind: 'movie',
  size: 8_000_000_000,
  source: { id: 'tracker', name: 'Tracker One' },
  subject: { imdbId: 'tt1160419', tmdbId: 438631 },
  torrent: { magnetUri: `magnet:?xt=urn:btih:${'a'.repeat(40)}`, infoHash: 'a'.repeat(40), seeders: 40, leechers: 2 },
  ...extra,
})

const dune: IndexerSearchInput = {
  query: 'Dune 2021',
  intent: { kind: 'movie', title: 'Dune' },
  title: 'Dune',
  year: '2021',
  imdbId: 'tt1160419',
  tmdbId: 438631,
  tvdbId: 99,
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('Anynab addons [spec: indexing/anynab/added-by-url]', () => {
  it('reads the name, the declared settings and what the addon serves from its manifest', async () => {
    const { base } = fakeAddon()
    const config = { endpoint: `${base}/`, credentials: {}, options: {} }
    const addon = await anynabIndexerGateway.describe!(config, true)
    expect(addon).toMatchObject({
      id: 'com.example.addon',
      name: 'Example Addon',
      version: '1.2.0',
      auth: 'bearer',
      serves: ['movie', 'album'],
      config: [
        {
          key: 'region',
          type: 'select',
          secret: false,
          options: [
            { value: 'eu', label: 'eu' },
            { value: 'us', label: 'us' },
          ],
        },
        { key: 'cookie', label: 'Site cookie', type: 'string', secret: true, required: true },
      ],
    })
    await expect(anynabIndexerGateway.capabilities(config, false)).resolves.toEqual({
      kinds: ['movie', 'album'],
      reach: 'aggregator',
      routed: true,
      protocols: ['torrent', 'http', 'cloudshare', 'usenet'],
      direct: false,
    })
  })

  it('refuses a URL that is not an addon, an addon of another version and a plain-HTTP public URL', async () => {
    const { base } = fakeAddon({ manifest: manifestOf({ apiVersions: ['2025-01-01'] }) })
    const config = { credentials: {}, options: {} }
    await expect(anynabIndexerGateway.describe!({ ...config, endpoint: base }, true)).rejects.toThrow(
      `The addon does not speak Anynab ${ANYNAB_API_VERSION}, the version Airtrove speaks (it speaks 2025-01-01).`,
    )
    await expect(anynabIndexerGateway.describe!({ ...config, endpoint: `${base}/missing` }, true)).rejects.toThrow(
      'The addon URL did not answer with an Anynab manifest.',
    )
    await expect(
      anynabIndexerGateway.describe!({ ...config, endpoint: 'http://addon.example/anynab' }, true),
    ).rejects.toThrow('The addon URL must use HTTPS unless it names a local host.')
    await expect(anynabIndexerGateway.describe!({ ...config, endpoint: 'not a url' }, true)).rejects.toThrow(
      'The addon URL is not a valid URL.',
    )
  })

  it('refuses a manifest that is not valid', async () => {
    const { base } = fakeAddon({ manifest: { id: 'x', name: 'No versions' } })
    await expect(
      anynabIndexerGateway.describe!({ endpoint: base, credentials: {}, options: {} }, true),
    ).rejects.toThrow('The addon URL did not answer with a valid Anynab manifest.')
  })
})

describe('duplicate addons [spec: indexing/anynab/duplicate-warned]', () => {
  it('names the indexer already added for the same addon at another address', async () => {
    const { base } = fakeAddon()
    const existing = addonRow(base, { id: '018f0000-0000-7000-8000-000000000001', description: 'Films' })
    const deps = depsWith([existing])
    await expect(readIndexerAddon(deps, `${base}/`)).resolves.toMatchObject({
      name: 'Example Addon',
      duplicateOf: { id: existing.id, name: 'Films' },
    })
    await expect(readIndexerAddon(deps, base, existing.id)).resolves.toMatchObject({ duplicateOf: null })
  })
})

describe('Anynab search [spec: indexing/anynab/searched-by-identity]', () => {
  it('asks for the kind with every identifier and field the addon honours, keyed in headers', async () => {
    const { base, requests } = fakeAddon({ pages: [{ items: [torrent('r1')] }] })
    const outcome = await searchIndexersInPriority(depsWith([addonRow(base)]), [dune], (items) => items[0] ?? null)
    expect(outcome.choice?.id).toBe('r1')
    const search = requests.find(({ url }) => url.pathname === '/anynab/releases')!
    expect(Object.fromEntries(search.url.searchParams)).toEqual({
      protocol: 'torrent,http,usenet',
      kind: 'movie',
      q: 'Dune 2021',
      imdbId: 'tt1160419',
      tmdbId: '438631',
      title: 'Dune',
      year: '2021',
    })
    expect(search.headers.get('API-Version')).toBe(ANYNAB_API_VERSION)
    expect(search.headers.get('Authorization')).toBe('Bearer key-1')
    expect(JSON.parse(Buffer.from(search.headers.get('Anynab-Config')!, 'base64url').toString())).toEqual({
      region: 'eu',
      cookie: 'c00kie-secret',
    })
  })

  it('asks for an album by its MusicBrainz release group, artist and title', async () => {
    const { base, requests } = fakeAddon()
    await searchIndexersInPriority(
      depsWith([addonRow(base)]),
      [
        {
          query: 'Radiohead OK Computer',
          intent: { kind: 'album', artist: 'Radiohead', title: 'OK Computer' },
          musicbrainzReleaseGroupId: 'b1392450-e666-3926-a536-22c65f834433',
          year: '1997',
        },
      ],
      () => null,
    )
    const search = requests.find(({ url }) => url.pathname === '/anynab/releases')!
    expect(Object.fromEntries(search.url.searchParams)).toMatchObject({
      kind: 'album',
      musicbrainzReleaseGroupId: 'b1392450-e666-3926-a536-22c65f834433',
      artist: 'Radiohead',
      album: 'OK Computer',
      year: '1997',
    })
  })

  it('asks an addon that lists only descriptive fields by those fields, and not at all when it knows none of them', async () => {
    const searches = {
      movie: ['title', 'year'],
      ebook: ['title', 'author'],
      song: ['artist', 'track'],
    }
    const { base, requests } = fakeAddon({ manifest: manifestOf({ searches }) })
    const deps = depsWith([addonRow(base)])
    await searchIndexersInPriority(deps, [dune], () => null)
    await searchIndexersInPriority(
      deps,
      [
        {
          query: '1984 Orwell',
          intent: { kind: 'ebook' },
          title: '1984',
          author: 'George Orwell',
          isbn: '9780451524935',
        },
      ],
      () => null,
    )
    await searchIndexersInPriority(deps, [{ query: 'Airbag', intent: { kind: 'song', title: '' } }], () => null)
    const asked = requests
      .filter(({ url }) => url.pathname === '/anynab/releases')
      .map(({ url }) => Object.fromEntries(url.searchParams))
    expect(asked).toEqual([
      { protocol: 'torrent,http,usenet', kind: 'movie', title: 'Dune', year: '2021' },
      { protocol: 'torrent,http,usenet', kind: 'ebook', title: '1984', author: 'George Orwell' },
    ])
  })

  it('asks for the kind and makes no broad retry of it [spec: indexing/search/intent]', async () => {
    const { base, requests } = fakeAddon()
    await searchIndexersInPriority(
      depsWith([addonRow(base)]),
      [dune, { query: 'Dune 2021 1080p', broadFallback: true, intent: { kind: 'movie', title: 'Dune' } }],
      () => null,
    )
    const asked = requests.filter(({ url }) => url.pathname === '/anynab/releases')
    expect(asked.map(({ url }) => url.searchParams.get('kind'))).toEqual(['movie'])
  })

  it('asks for the next page only while the rules have not accepted a release', async () => {
    const pages = [
      { items: [torrent('r1', 'Dune.2021.CAM')], pagination: { nextCursor: '1' } },
      { items: [torrent('r2')], pagination: { nextCursor: '2' } },
      { items: [torrent('r3')] },
    ]
    const { base, requests } = fakeAddon({ pages })
    const outcome = await searchIndexersInPriority(
      depsWith([addonRow(base)]),
      [dune],
      (items) => items.find((item) => !item.title.includes('CAM')) ?? null,
    )
    expect(outcome.choice?.id).toBe('r2')
    const cursors = requests
      .filter(({ url }) => url.pathname === '/anynab/releases')
      .map(({ url }) => url.searchParams.get('cursor'))
    expect(cursors).toEqual([null, '1'])
  })

  it('does not ask an addon for a kind it does not serve', async () => {
    const { base } = fakeAddon()
    await expect(
      searchIndexersInPriority(depsWith([addonRow(base)]), [{ query: 'x', intent: { kind: 'ebook' } }], () => null),
    ).rejects.toThrow('No enabled indexers are configured.')
  })
})

describe('Anynab search by every name [spec: indexing/anynab/searched-by-every-name]', () => {
  const names = ['The Wandering Earth', '流浪地球', 'the wandering earth', '流浪地球']
  const wandering = (title: string, extra: Partial<IndexerSearchInput> = {}): IndexerSearchInput => ({
    query: `${title} 2019`,
    intent: { kind: 'movie', title },
    title: 'The Wandering Earth',
    year: '2019',
    names,
    ...extra,
  })

  it('sends every name once, the preferred first, and repeats them on the next page', async () => {
    const pages = [
      { items: [torrent('r1', 'The.Wandering.Earth.2019.CAM')], pagination: { nextCursor: '1' } },
      { items: [torrent('r2', '流浪地球.2019.1080p.BluRay')] },
    ]
    const { base, requests } = fakeAddon({ pages })
    const outcome = await searchIndexersInPriority(
      depsWith([addonRow(base)]),
      [wandering('The Wandering Earth'), wandering('流浪地球', { alternateName: true })],
      (items) => items.find((item) => !item.title.includes('CAM')) ?? null,
    )
    expect(outcome.choice?.id).toBe('r2')
    const searches = requests
      .filter(({ url }) => url.pathname === '/anynab/releases')
      .map(({ url }) => url.searchParams)
    expect(searches.map((params) => params.getAll('title'))).toEqual([
      ['The Wandering Earth', '流浪地球'],
      ['The Wandering Earth', '流浪地球'],
    ])
    expect(searches.map((params) => params.get('cursor'))).toEqual([null, '1'])
  })

  it('does not search again under another name it has already sent', async () => {
    const { base, requests } = fakeAddon()
    await searchIndexersInPriority(
      depsWith([addonRow(base)]),
      [wandering('The Wandering Earth'), wandering('流浪地球', { alternateName: true })],
      () => null,
    )
    const searches = requests.filter(({ url }) => url.pathname === '/anynab/releases')
    expect(searches).toHaveLength(1)
  })

  it('searches under another name an addon that does not honour names', async () => {
    const { base, requests } = fakeAddon({
      manifest: manifestOf({ searches: { movie: ['q', 'tmdbId'] } }),
    })
    await searchIndexersInPriority(
      depsWith([addonRow(base)]),
      [
        wandering('The Wandering Earth', { tmdbId: 535167 }),
        wandering('流浪地球', { tmdbId: 535167, alternateName: true }),
      ],
      () => null,
    )
    const queries = requests
      .filter(({ url }) => url.pathname === '/anynab/releases')
      .map(({ url }) => url.searchParams.get('q'))
    expect(queries).toEqual(['The Wandering Earth 2019', '流浪地球 2019'])
  })

  it('repeats album and track names, and gives the artist once', async () => {
    const { base, requests } = fakeAddon({
      manifest: manifestOf({ searches: { album: ['q', 'artist', 'album'], song: ['q', 'artist', 'track'] } }),
    })
    const deps = depsWith([addonRow(base)])
    await searchIndexersInPriority(
      deps,
      [
        {
          query: '周杰伦 范特西',
          intent: { kind: 'album', artist: '周杰伦', title: '范特西' },
          names: ['范特西', 'Fantasy'],
        },
      ],
      () => null,
    )
    await searchIndexersInPriority(
      deps,
      [{ query: '周杰伦 晴天', intent: { kind: 'song', artist: '周杰伦', title: '晴天' }, names: ['晴天', '晴天'] }],
      () => null,
    )
    const searches = requests
      .filter(({ url }) => url.pathname === '/anynab/releases')
      .map(({ url }) => url.searchParams)
    expect(searches[0]?.getAll('album')).toEqual(['范特西', 'Fantasy'])
    expect(searches[0]?.getAll('artist')).toEqual(['周杰伦'])
    expect(searches[1]?.getAll('track')).toEqual(['晴天'])
  })
})

describe('manual Anynab search [spec: indexing/anynab/searched-manually]', () => {
  it('lists each release under its source and names the sources that failed while others answered', async () => {
    const { base } = fakeAddon({
      pages: [
        { items: [torrent('r1')], pagination: { nextCursor: '1' }, failedSources: ['Slow Tracker'] },
        { items: [torrent('r2', 'Dune.2021.2160p', { source: { id: 'b', name: 'Tracker Two' } })] },
      ],
    })
    const broken = addonRow(fakeAddon({ status: 503 }).base, { id: 'broken', description: 'Broken addon' })
    const outcome = await searchIndexersInPriority(depsWith([addonRow(base), broken]), [dune], () => null)
    expect(outcome.releases.map((item) => [item.id, item.indexer, item.origin?.name])).toEqual([
      ['r1', 'My addon', 'Tracker One'],
      ['r2', 'My addon', 'Tracker Two'],
    ])
    expect(outcome.failedSources?.sort()).toEqual(['Broken addon', 'Slow Tracker'])
  })

  it('names the indexer first and links the place it found a release when the addon gives its address', async () => {
    const { base } = fakeAddon({
      pages: [
        {
          items: [
            torrent('r1', 'Dune.2021.2160p', {
              source: { id: 'gy', name: '光影资源分享', url: 'https://t.me/gyzyfx' },
            }),
            torrent('r2', 'Dune.2021.1080p', { source: { id: 'x', name: 'Bad Link', url: 'javascript:alert(1)' } }),
            torrent('r3', 'Dune.2021.720p', { source: undefined }),
            torrent('r4', 'Dune.2021.480p', { source: { id: 'self', name: 'My addon' } }),
          ],
        },
      ],
    })
    const outcome = await searchIndexersInPriority(depsWith([addonRow(base)]), [dune], () => null)
    expect(outcome.releases.map((item) => [item.id, item.indexer, item.origin ?? null])).toEqual([
      ['r1', 'My addon', { name: '光影资源分享', url: 'https://t.me/gyzyfx' }],
      ['r2', 'My addon', { name: 'Bad Link', url: null }],
      ['r3', 'My addon', null],
      ['r4', 'My addon', null],
    ])
  })

  it('lists releases whose ids reach the protocol limit, and logs the ones it leaves out [spec: indexing/anynab/long-release-ids]', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const { base } = fakeAddon({
      pages: [
        {
          items: [
            torrent('a'.repeat(512)),
            torrent('b'.repeat(513), 'Dune.2021.2160p'),
            { id: 'c', protocol: 'torrent' },
          ],
          pagination: { nextCursor: '1' },
        },
        { items: [torrent('d'.repeat(300), 'Dune.2021.720p')] },
      ],
    })
    const outcome = await searchIndexersInPriority(depsWith([addonRow(base)]), [dune], () => null)
    expect(outcome.releases.map((item) => item.id.length)).toEqual([512, 300])
    const logged = warn.mock.calls.map(([line]) => String(line))
    expect(logged).toContainEqual(
      JSON.stringify({ event: 'indexer.search.releases-invalid', indexerId: `row-${base}`, count: 2 }),
    )
    warn.mockRestore()
  })

  it('reads every page of a free-text search', async () => {
    const { base, requests } = fakeAddon({
      pages: [
        { items: [torrent('r1', 'Dune Part One')], pagination: { nextCursor: '1' }, failedSources: ['Slow Tracker'] },
        { items: [torrent('r2', 'Dune Part Two')] },
      ],
    })
    const failed = new Set<string>()
    const items = await searchIndexers(depsWith([addonRow(base)]), { query: 'Dune', intent: { kind: 'video' } }, failed)
    expect(items.map((item) => item.id)).toEqual(['r1', 'r2'])
    expect([...failed]).toEqual(['Slow Tracker'])
    const search = requests.find(({ url }) => url.pathname === '/anynab/releases')!
    expect(Object.fromEntries(search.url.searchParams)).toEqual({ protocol: 'torrent,http,usenet', q: 'Dune' })
  })
})

describe('Anynab share drives', () => {
  it("names a share's drive by the addon's declared name, and leaves an undeclared drive unnamed", async () => {
    const share = (id: string, provider: string) => ({
      id,
      protocol: 'cloudshare',
      title: `Dune 2021 ${id}`,
      kind: 'movie',
      share: { provider, url: `https://drive.example/s/${id}` },
    })
    const { base } = fakeAddon({
      manifest: manifestOf({
        shares: {
          providers: [
            { id: 'quark', name: '夸克网盘' },
            { id: 'lanzou', name: '蓝奏云' },
          ],
        },
      }),
      pages: [{ items: [share('s1', 'quark'), share('s2', 'lanzou'), share('s3', 'unknown')] }],
    })
    const items = await searchIndexers(depsWith([addonRow(base)]), {
      query: 'Dune',
      intent: { kind: 'video' },
      protocol: 'cloudshare',
    })
    expect(items.map((item) => [item.provider, item.providerName ?? null])).toEqual([
      ['quark', '夸克网盘'],
      ['lanzou', '蓝奏云'],
      ['unknown', null],
    ])
  })

  it('still reads a manifest whose share drives are malformed', async () => {
    const { base } = fakeAddon({ manifest: manifestOf({ shares: { providers: 'quark' } }) })
    await expect(readIndexerAddon(depsWith([]), base)).resolves.toMatchObject({ name: 'Example Addon' })
  })

  it('strips an extraction code embedded in a share URL into passcode, preferring an explicit passcode', async () => {
    const share = (id: string, provider: string, url: string, passcode?: string) => ({
      id,
      protocol: 'cloudshare',
      title: `Dune 2021 ${id}`,
      kind: 'movie',
      share: { provider, url, ...(passcode === undefined ? {} : { passcode }) },
    })
    const { base } = fakeAddon({
      pages: [
        {
          items: [
            share('b1', 'baidu', 'https://pan.baidu.com/s/1abc?pwd=abcd'),
            share('t1', 'tianyi', 'https://cloud.189.cn/t/abc（访问码：x7k2）'),
            share('e1', '115', 'https://115.com/s/abc#1234', '9999'),
            share('w1', 'quark', 'https://pan.quark.cn/s/abc?pwd=abcd', '   '),
            share('p1', 'quark', 'https://pan.quark.cn/s/abc?pwd=abcd', 'pin-custom'),
          ],
        },
      ],
    })
    const items = await searchIndexers(depsWith([addonRow(base)]), {
      query: 'Dune',
      intent: { kind: 'video' },
      protocol: 'cloudshare',
    })
    expect(items.map((item) => [item.downloadUrl, item.passcode])).toEqual([
      ['https://pan.baidu.com/s/1abc', 'abcd'],
      ['https://cloud.189.cn/t/abc', 'x7k2'],
      ['https://115.com/s/abc', '9999'],
      ['https://pan.quark.cn/s/abc', 'abcd'],
      ['https://pan.quark.cn/s/abc', 'pin-custom'],
    ])
  })
})

describe('Anynab releases [spec: indexing/anynab/releases-reach-downloads]', () => {
  const releases = () => [
    torrent('t1'),
    {
      id: 'f1',
      protocol: 'http',
      title: 'Dune.2021.1080p.WEB-DL.mkv',
      kind: 'movie',
      source: { id: 'site', name: 'Direct Site' },
      expiresAt: later(),
      file: { url: 'https://cdn.example/dune.mkv?sig=1', fileName: 'Dune.2021.1080p.WEB-DL.mkv' },
    },
    {
      id: 's1',
      protocol: 'cloudshare',
      title: 'Dune 2021 1080p',
      kind: 'movie',
      source: { id: 'tg', name: 'Share Channel' },
      share: { provider: 'quark', url: 'https://pan.quark.cn/s/abc', passcode: 'x7k2' },
    },
    {
      id: 'u1',
      protocol: 'usenet',
      title: 'Dune.2021.1080p.WEB-DL.DDP5.1.H.264-GRP',
      size: 9_000_000_000,
      publishedAt: '2024-03-02T08:00:00Z',
      source: { id: 'nzb', name: 'NZB Site' },
      nzb: { url: 'https://nzb.example/1', grabs: 412, group: 'alt.binaries.movies', poster: 'p@example.com' },
    },
    { id: 'z1', protocol: 'ipfs', title: 'Dune.2021' },
    { id: 'bad', protocol: 'torrent', title: 'No links', torrent: {} },
  ]

  it('takes torrents, files and shares the paths of any indexer, reads Usenet releases and leaves out other protocols [spec: indexing/indexers/usenet-releases-read]', async () => {
    const { base } = fakeAddon({ pages: [{ items: releases() }] })
    const row = addonRow(base)
    const deps = depsWith([row])
    const items = await searchIndexers(deps, { query: 'Dune', intent: { kind: 'video' } })
    expect(items.map((item) => item.id)).toEqual(['t1', 'f1', 's1', 'u1'])
    const [film, file, share, usenet] = items
    expect(usenet).toMatchObject({
      protocol: 'usenet',
      indexer: 'My addon',
      origin: { name: 'NZB Site', url: null },
      size: 9_000_000_000,
      publishDate: '2024-03-02T08:00:00.000Z',
      grabs: 412,
      group: 'alt.binaries.movies',
      poster: 'p@example.com',
      downloadUrl: null,
      magnetUrl: null,
    })
    expect(isTorrentRelease(film!)).toBe(true)
    expect(film).toMatchObject({ magnetUrl: expect.stringMatching(/^magnet:/), seeders: 40, imdbId: 1160419 })
    expect(isFileRelease(file!)).toBe(true)
    expect(file?.downloadUrl?.startsWith(`${base}/releases/f1#`)).toBe(true)
    expect(isShareRelease(share!)).toBe(true)
    expect(share).toMatchObject({ provider: 'quark', downloadUrl: 'https://pan.quark.cn/s/abc', passcode: 'x7k2' })
    await expect(resolveDownloadSource(deps, { sourceType: 'http', uri: file!.downloadUrl! })).resolves.toEqual({
      sourceType: 'http',
      uri: 'https://cdn.example/dune.mkv?sig=1',
    })
  })

  it('hands a node a torrent link and turns it into a magnet when Airtrove reads it', async () => {
    const { base } = fakeAddon({
      pages: [
        { items: [torrent('t2', 'Dune.2021', { torrent: { torrentUrl: 'https://tracker.example/t2.torrent' } })] },
      ],
    })
    const deps = depsWith([addonRow(base)])
    const [item] = await searchIndexers(deps, { query: 'Dune', intent: { kind: 'video' } })
    await expect(resolveDownloadSource(deps, { sourceType: 'torrent_url', uri: item!.downloadUrl! })).resolves.toEqual({
      sourceType: 'torrent_url',
      uri: 'https://tracker.example/t2.torrent',
    })
  })

  // [spec: requests/share-search-scope]
  it('asks an addon that takes `provider` for shares on the drives asked for, and keeps what it answers', async () => {
    const { base, requests } = fakeAddon({
      manifest: manifestOf({
        searches: { movie: ['q', 'imdbId', 'tmdbId', 'title', 'year', 'provider'] },
      }),
      pages: [
        {
          items: [
            releases()[2],
            { ...(releases()[2] as object), id: 's2', share: { provider: 'baidu', url: 'https://pan.baidu.com/s/1' } },
          ],
        },
      ],
    })
    const outcome = await searchIndexersInPriority(
      depsWith([addonRow(base)]),
      [{ ...dune, protocol: 'cloudshare', providers: ['quark', '115'] }],
      () => null,
    )
    const search = requests.find(({ url }) => url.pathname === '/anynab/releases')!
    expect(search.url.searchParams.get('protocol')).toBe('cloudshare')
    expect(search.url.searchParams.get('provider')).toBe('quark,115')
    expect(outcome.releases.map((item) => item.id).sort()).toEqual(['s1', 's2'])
  })

  it('does not send `provider` on a search that is not for shares', async () => {
    const { base, requests } = fakeAddon({
      manifest: manifestOf({ searches: { movie: ['q', 'imdbId', 'tmdbId', 'title', 'year', 'provider'] } }),
      pages: [{ items: [] }],
    })
    await searchIndexersInPriority(depsWith([addonRow(base)]), [{ ...dune, providers: ['quark'] }], () => null)
    const search = requests.find(({ url }) => url.pathname === '/anynab/releases')!
    expect(search.url.searchParams.has('provider')).toBe(false)
  })

  it('filters shares to the drives asked for itself when the addon does not take `provider` for the kind', async () => {
    const { base, requests } = fakeAddon({
      pages: [
        {
          items: [
            releases()[2],
            { ...(releases()[2] as object), id: 's2', share: { provider: 'baidu', url: 'https://pan.baidu.com/s/1' } },
          ],
        },
      ],
    })
    const outcome = await searchIndexersInPriority(
      depsWith([addonRow(base)]),
      [{ ...dune, protocol: 'cloudshare', providers: ['quark'] }],
      () => null,
    )
    expect(outcome.releases.map((item) => item.id)).toEqual(['s1'])
    const search = requests.find(({ url }) => url.pathname === '/anynab/releases')!
    expect(search.url.searchParams.get('protocol')).toBe('cloudshare')
    expect(search.url.searchParams.has('provider')).toBe(false)
  })
})

describe('Anynab links [spec: indexing/anynab/link-refreshed]', () => {
  const expiring = (expiresAt: string) => ({
    id: 'f/1',
    protocol: 'http',
    title: 'Dune.mkv',
    expiresAt,
    file: { url: 'https://cdn.example/old.mkv' },
  })

  it('asks the addon for the release again when its link has expired', async () => {
    const { base, requests } = fakeAddon({
      pages: [{ items: [expiring(earlier())] }],
      lookup: (id) => ({ ...expiring(later()), id, file: { url: 'https://cdn.example/fresh.mkv' } }),
    })
    const deps = depsWith([addonRow(base)])
    const [item] = await searchIndexers(deps, { query: 'Dune', intent: { kind: 'video' } })
    await expect(resolveDownloadSource(deps, { sourceType: 'http', uri: item!.downloadUrl! })).resolves.toEqual({
      sourceType: 'http',
      uri: 'https://cdn.example/fresh.mkv',
    })
    const lookup = requests.find(({ url }) => url.pathname.startsWith('/anynab/releases/'))!
    expect(lookup.url.pathname).toBe('/anynab/releases/f%2F1')
    expect(lookup.url.hash).toBe('')
    expect(lookup.headers.get('Authorization')).toBe('Bearer key-1')
  })

  it('keeps a link that has not expired without asking the addon', async () => {
    const { base, requests } = fakeAddon({ pages: [{ items: [expiring(later())] }], lookup: () => null })
    const deps = depsWith([addonRow(base)])
    const [item] = await searchIndexers(deps, { query: 'Dune', intent: { kind: 'video' } })
    await resolveDownloadSource(deps, { sourceType: 'http', uri: item!.downloadUrl! })
    expect(requests.some(({ url }) => url.pathname.startsWith('/anynab/releases/'))).toBe(false)
  })

  it('asks for a new search when the addon cannot look a release up', async () => {
    const { base } = fakeAddon({
      manifest: manifestOf({ releaseLookup: false }),
      pages: [{ items: [expiring(earlier())] }],
    })
    const deps = depsWith([addonRow(base)])
    const [item] = await searchIndexers(deps, { query: 'Dune', intent: { kind: 'video' } })
    await expect(resolveDownloadSource(deps, { sourceType: 'http', uri: item!.downloadUrl! })).rejects.toThrow(
      'The release link expired and the addon cannot refresh it; search again.',
    )
  })
})

describe('untrusted addons [spec: indexing/anynab/private-address-refused]', () => {
  const file = (url: string) => ({ id: 'f1', protocol: 'http', title: 'Dune.mkv', file: { url } })

  it('refuses a link to a private address unless the addon is trusted', async () => {
    const { base } = fakeAddon({
      pages: [{ items: [file('http://192.168.1.20/dune.mkv'), { ...file('https://nas.example/d.mkv'), id: 'f2' }] }],
      addresses: { 'nas.example': ['10.0.0.5'] },
    })
    const row = addonRow(base)
    const deps = depsWith([row])
    const items = await searchIndexers(deps, { query: 'Dune', intent: { kind: 'video' } })
    for (const item of items) {
      await expect(resolveDownloadSource(deps, { sourceType: 'http', uri: item.downloadUrl! })).rejects.toThrow(
        'The addon gave a link to a private address; mark the addon as trusted to fetch from its network.',
      )
    }
    row.config.options.trusted = 'true'
    await expect(resolveDownloadSource(deps, { sourceType: 'http', uri: items[0]!.downloadUrl! })).resolves.toEqual({
      sourceType: 'http',
      uri: 'http://192.168.1.20/dune.mkv',
    })
  })

  it('keeps extraction codes and secret settings out of the logs', async () => {
    const logged: unknown[] = []
    for (const level of ['log', 'info', 'warn', 'error'] as const) {
      vi.spyOn(console, level).mockImplementation((...args) => logged.push(...args))
    }
    const share = {
      id: 's1',
      protocol: 'cloudshare',
      title: 'Not the query',
      source: { name: 'Channel' },
      share: { provider: 'quark', url: 'https://pan.quark.cn/s/abc', passcode: 'x7k2' },
    }
    const answering = fakeAddon({ pages: [{ items: [share], failedSources: ['Slow'] }] })
    await searchIndexers(depsWith([addonRow(answering.base)]), { query: 'Dune', intent: { kind: 'video' } })
    const failing = fakeAddon({ status: 401 })
    await expect(
      searchIndexers(depsWith([addonRow(failing.base)]), { query: 'Dune', intent: { kind: 'video' } }),
    ).rejects.toThrow('The addon did not accept its key; reconfigure it.')
    const text = JSON.stringify(logged)
    expect(logged.length).toBeGreaterThan(0)
    expect(text).not.toContain('x7k2')
    expect(text).not.toContain('c00kie-secret')
    expect(text).not.toContain('key-1')
  })
})

describe('rate-limited addons', () => {
  const search = (base: string) =>
    anynabIndexerGateway.search(addonRow(base).config, { query: 'Dune', intent: { kind: 'movie', title: 'Dune' } })

  it('keeps Retry-After seconds on a busy answer', async () => {
    const { base } = fakeAddon({ status: 429, retryAfter: '45' })
    const error = await search(base).catch((reason: unknown) => reason)
    expect(error).toBeInstanceOf(IndexerSearchError)
    expect((error as IndexerSearchError).retryAfterMs).toBe(45_000)
  })

  it('keeps an HTTP-date Retry-After on a busy answer', async () => {
    const at = Math.floor((Date.now() + 120_000) / 1000) * 1000
    const { base } = fakeAddon({ status: 429, retryAfter: new Date(at).toUTCString() })
    const error = await search(base).catch((reason: unknown) => reason)
    expect((error as IndexerSearchError).retryAfterMs).toBeGreaterThanOrEqual(119_000)
    expect((error as IndexerSearchError).retryAfterMs).toBeLessThanOrEqual(121_000)
  })

  it('leaves the wait unset when a busy answer has no usable Retry-After', async () => {
    for (const retryAfter of [undefined, 'later', '-5', 'Sun, 99 Nov 1994 08:49:37 GMT']) {
      const { base } = fakeAddon({ status: 429, ...(retryAfter === undefined ? {} : { retryAfter }) })
      const error = await search(base).catch((reason: unknown) => reason)
      expect((error as IndexerSearchError).retryAfterMs).toBeUndefined()
    }
  })

  it('keeps a busy manifest wait on the refusal', async () => {
    const { base } = fakeAddon({
      manifestResponse: () => new Response('{}', { status: 429, headers: { 'Retry-After': '90' } }),
    })
    const error = await anynabIndexerGateway.describe!({ endpoint: base, credentials: {}, options: {} }, true).catch(
      (reason: unknown) => reason,
    )
    expect(error).toBeInstanceOf(IndexerRefusedError)
    expect((error as IndexerRefusedError).retryAfterMs).toBe(90_000)
  })

  it('refuses a manifest that could not be reached', async () => {
    vi.stubGlobal('fetch', async () => {
      throw new Error('down')
    })
    await expect(
      anynabIndexerGateway.describe!({ endpoint: 'https://down.test/anynab', credentials: {}, options: {} }, true),
    ).rejects.toThrow('The addon URL did not answer with an Anynab manifest.')
  })
})
