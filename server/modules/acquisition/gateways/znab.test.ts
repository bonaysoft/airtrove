import { afterEach, describe, expect, it, vi } from 'vitest'
import { NEWZNAB, newznabIndexerGateway, parseZnabFeed, searchZnab, torznabIndexerGateway } from './znab'

const hash = 'abcdef0123456789abcdef0123456789abcdef01'
const feed = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:torznab="http://torznab.com/schemas/2015/feed">
  <channel>
    <title>Combined Results</title>
    <item>
      <title><![CDATA[The.Zone.of.Interest.2023.1080p.WEB-DL &amp; Extras]]></title>
      <guid>https://tracker.test/details/1</guid>
      <jackettindexer id="tracker">Tracker</jackettindexer>
      <comments>https://tracker.test/details/1</comments>
      <pubDate>Sat, 02 Mar 2024 10:00:00 +0000</pubDate>
      <size>3435973837</size>
      <link>http://127.0.0.1:9117/dl/tracker/?jackett_apikey=secret&amp;path=abc</link>
      <enclosure url="http://127.0.0.1:9117/dl/tracker/?jackett_apikey=secret&amp;path=abc" length="3435973837" type="application/x-bittorrent" />
      <torznab:attr name="seeders" value="1204" />
      <torznab:attr name="peers" value="1300" />
      <torznab:attr name="infohash" value="${hash}" />
      <torznab:attr name="magneturl" value="magnet:?xt=urn:btih:${hash}&amp;dn=zone" />
      <torznab:attr name="category" value="2000" />
      <torznab:attr name="category" value="2040" />
      <torznab:attr name="imdbid" value="tt7160372" />
      <torznab:attr name="tmdbid" value="467244" />
    </item>
    <item>
      <title>Bare release</title>
      <link>magnet:?xt=urn:btih:${'1'.repeat(40)}</link>
    </item>
  </channel>
</rss>`

describe('Torznab indexers [spec: indexing/indexers/torznab]', () => {
  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it('reads an item the indexer marks as an HTTP download as a file at its link', () => {
    const [song, torrent] = parseZnabFeed(`<rss><channel>
      <item>
        <title>Radiohead - Paranoid Android [FLAC]</title>
        <guid>airindex-1</guid>
        <enclosure url="https://index.test/dl/token" type="audio/flac" />
        <torznab:attr name="protocol" value="http" />
        <torznab:attr name="category" value="3000" />
        <torznab:attr name="track" value="Paranoid Android" />
        <torznab:attr name="album" value="OK Computer" />
        <torznab:attr name="source" value="netease" />
        <torznab:attr name="durationms" value="383000" />
      </item>
      <item><title>Bare release</title><link>magnet:?xt=urn:btih:${'1'.repeat(40)}</link></item>
    </channel></rss>`)
    expect(song).toMatchObject({
      id: 'airindex-1',
      protocol: 'http',
      downloadUrl: 'https://index.test/dl/token',
      magnetUrl: null,
      infoHash: null,
      seeders: null,
      categoryIds: [3000],
      track: 'Paranoid Android',
      indexer: 'netease',
      durationMs: 383000,
    })
    expect(torrent?.protocol).toBe('torrent')
    expect(torrent).not.toHaveProperty('track')
    expect(torrent).not.toHaveProperty('durationMs')
    expect(torrent?.indexer).toBe('')
  })

  it('reads a cloudshare item with its provider and extraction code', () => {
    const [share] = parseZnabFeed(`<rss><channel>
      <item>
        <title>Film.2023.1080p.WEB-DL</title>
        <guid>airindex-share-1</guid>
        <enclosure url="https://pan.quark.cn/s/abc" type="application/x-directory" />
        <torznab:attr name="protocol" value="cloudshare" />
        <torznab:attr name="provider" value="quark" />
        <torznab:attr name="passcode" value="abcd" />
      </item>
    </channel></rss>`)
    expect(share).toMatchObject({
      id: 'airindex-share-1',
      protocol: 'cloudshare',
      provider: 'quark',
      passcode: 'abcd',
      downloadUrl: 'https://pan.quark.cn/s/abc',
      magnetUrl: null,
    })
  })

  it('keeps the file name an indexer reports beside the title', () => {
    const [share] = parseZnabFeed(`<rss><channel>
      <item>
        <title>挽救计划 Project Hail Mary (2026)</title>
        <guid>quark:abc</guid>
        <link>https://pan.quark.cn/s/abc</link>
        <torznab:attr name="protocol" value="cloudshare" />
        <torznab:attr name="filename" value="Project.Hail.Mary.2026.2160p.WEB-DL.mkv" />
      </item>
    </channel></rss>`)
    expect(share).toMatchObject({ protocol: 'cloudshare', fileName: 'Project.Hail.Mary.2026.2160p.WEB-DL.mkv' })
  })

  it('sends the protocol parameter when a search asks for one', async () => {
    const fetch = vi.fn().mockResolvedValue(new Response('<rss><channel></channel></rss>', { status: 200 }))
    vi.stubGlobal('fetch', fetch)
    await searchZnab('http://127.0.0.1:9117/api/', 'secret', { query: 'Film 2023', protocol: 'cloudshare' })
    const url = new URL(String(fetch.mock.calls[0]?.[0]))
    expect(url.searchParams.get('protocol')).toBe('cloudshare')
  })

  it('sends the drives to search only on a cloudshare search [spec: requests/share-search-scope]', async () => {
    const sent: Array<string | null> = []
    vi.stubGlobal('fetch', async (url: URL) => {
      sent.push(url.searchParams.get('provider'))
      return new Response('<rss><channel></channel></rss>')
    })
    const providers = ['quark', '123pan']
    await searchZnab('http://127.0.0.1:9117/api/', 'k', { query: 'Film', protocol: 'cloudshare', providers })
    await searchZnab('http://127.0.0.1:9117/api/', 'k', { query: 'Film', providers })
    await searchZnab('http://127.0.0.1:9117/api/', 'k', { query: 'Film', protocol: 'cloudshare', providers: [] })
    const config = { endpoint: 'https://routed.test/api', credentials: {}, options: {} }
    vi.stubGlobal('fetch', async (url: URL) => {
      if (url.searchParams.get('t') === 'caps')
        return new Response('<caps><routing version="1" kinds="movie" protocols="torrent,cloudshare"/></caps>')
      sent.push(url.searchParams.get('provider'))
      return new Response('<rss><channel></channel></rss>')
    })
    const intent = { kind: 'movie', title: 'Film' } as const
    await torznabIndexerGateway.search(config, { query: 'Film', intent, protocol: 'cloudshare', providers })
    await torznabIndexerGateway.search(config, { query: 'Film', intent, providers })
    expect(sent).toEqual(['quark,123pan', null, null, 'quark,123pan', null])
  })

  it('reads the protocols a routing-aware indexer declares', async () => {
    const config = { endpoint: 'https://indexer.test/', credentials: { apiKey: 'k' }, options: {} }
    const fetch = vi
      .fn()
      .mockResolvedValue(
        new Response(
          '<caps><server title="AirIndex"/><routing version="1" kinds="movie,tv" protocols="torrent,cloudshare" direct="yes"/></caps>',
        ),
      )
    vi.stubGlobal('fetch', fetch)
    const caps = await torznabIndexerGateway.capabilities(config, true)
    expect(caps).toMatchObject({
      routed: true,
      kinds: ['movie', 'tv'],
      protocols: ['torrent', 'cloudshare'],
      direct: true,
    })
  })

  it('reads each item as a release, keeping the API key out of links', () => {
    const [first, second] = parseZnabFeed(feed)
    expect(first).toMatchObject({
      id: 'https://tracker.test/details/1',
      title: 'The.Zone.of.Interest.2023.1080p.WEB-DL & Extras',
      indexer: 'Tracker',
      size: 3435973837,
      seeders: 1204,
      leechers: 96,
      infoHash: hash,
      magnetUrl: `magnet:?xt=urn:btih:${hash}&dn=zone`,
      downloadUrl: 'http://127.0.0.1:9117/dl/tracker/?path=abc',
      categoryIds: [2000, 2040],
      imdbId: 7160372,
      tmdbId: 467244,
      publishDate: '2024-03-02T10:00:00.000Z',
    })
    expect(JSON.stringify(first)).not.toContain('secret')
    expect(second).toMatchObject({
      title: 'Bare release',
      magnetUrl: `magnet:?xt=urn:btih:${'1'.repeat(40)}`,
      seeders: null,
    })
  })

  it('searches the Torznab API of a Jackett endpoint with the query, type and categories', async () => {
    const fetch = vi.fn().mockResolvedValue(new Response(feed, { status: 200 }))
    vi.stubGlobal('fetch', fetch)
    const items = await searchZnab('http://127.0.0.1:9117/api/v2.0/indexers/all/results/torznab/', 'secret', {
      query: 'The Zone of Interest 2023',
      searchType: 'audiosearch',
      categories: [3000, 3040],
    })
    expect(items).toHaveLength(2)
    const url = new URL(String(fetch.mock.calls[0]?.[0]))
    expect(url.pathname).toBe('/api/v2.0/indexers/all/results/torznab/api')
    expect(Object.fromEntries(url.searchParams)).toEqual({
      apikey: 'secret',
      t: 'music',
      q: 'The Zone of Interest 2023',
      cat: '3000,3040',
    })
  })

  it('uses an endpoint that already names its API as it is, and reports Torznab errors', async () => {
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(new Response('<error code="100" description="Incorrect user credentials"/>'))
      .mockResolvedValueOnce(new Response('', { status: 503 }))
      .mockRejectedValueOnce(new Error('offline'))
    vi.stubGlobal('fetch', fetch)
    await expect(searchZnab('https://indexer.test/api', 'k', { query: 'x' })).rejects.toThrow(
      'Torznab search failed: Incorrect user credentials',
    )
    expect(new URL(String(fetch.mock.calls[0]?.[0])).pathname).toBe('/api')
    await expect(searchZnab('https://indexer.test/api', '', { query: 'x' })).rejects.toThrow('503')
    await expect(searchZnab('https://indexer.test/api', '', { query: 'x', searchType: 'booksearch' })).rejects.toThrow(
      'request failed',
    )
  })

  it('probes the capabilities and resolves download links with the key restored', async () => {
    const config = { endpoint: 'https://indexer.test/', credentials: { apiKey: 'k' }, options: {} }
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(new Response('<caps><server title="Jackett"/></caps>'))
      .mockResolvedValueOnce(new Response('<error description="Bad key"/>'))
      .mockResolvedValueOnce(new Response('<html/>'))
      .mockResolvedValueOnce(new Response('', { status: 401 }))
      .mockResolvedValueOnce(new Response(null, { status: 302, headers: { location: `magnet:?xt=urn:btih:${hash}` } }))
    vi.stubGlobal('fetch', fetch)
    await expect(torznabIndexerGateway.probe(config)).resolves.toBeUndefined()
    expect(new URL(String(fetch.mock.calls[0]?.[0])).searchParams.get('t')).toBe('caps')
    await expect(torznabIndexerGateway.probe(config)).rejects.toThrow('Bad key')
    await expect(torznabIndexerGateway.probe(config)).rejects.toThrow('did not answer like a Torznab indexer')
    await expect(torznabIndexerGateway.probe(config)).rejects.toThrow('401')

    expect(torznabIndexerGateway.matchesDownloadUrl(config, 'https://indexer.test/dl/x')).toBe(true)
    expect(torznabIndexerGateway.matchesDownloadUrl(config, 'https://other.test/dl/x')).toBe(false)
    await expect(
      torznabIndexerGateway.resolveDownloadSource(config, 'https://indexer.test/dl/x?path=1'),
    ).resolves.toEqual({
      uri: `magnet:?xt=urn:btih:${hash}`,
      sourceType: 'magnet',
    })
    expect(new URL(String(fetch.mock.calls[4]?.[0])).searchParams.get('jackett_apikey')).toBe('k')
  })

  it('searches through the gateway with the configured key', async () => {
    const fetch = vi.fn().mockResolvedValue(new Response('<rss><channel></channel></rss>'))
    vi.stubGlobal('fetch', fetch)
    await expect(
      torznabIndexerGateway.search({ endpoint: 'https://indexer.test', credentials: {}, options: {} }, { query: 'x' }),
    ).resolves.toEqual([])
    expect(new URL(String(fetch.mock.calls[0]?.[0])).searchParams.has('apikey')).toBe(false)
  })
})

describe('Torznab file links [spec: indexing/releases/http-release-keyed]', () => {
  it('puts the indexer key back on a file link, by the name its path asks for', () => {
    const config = { endpoint: 'https://indexer.test/api', credentials: { apiKey: 'k' }, options: {} }
    expect(
      new URL(torznabIndexerGateway.fileUrl?.(config, 'https://indexer.test/file?id=1') ?? '').searchParams.get(
        'apikey',
      ),
    ).toBe('k')
    expect(
      new URL(torznabIndexerGateway.fileUrl?.(config, 'https://indexer.test/dl/token') ?? '').searchParams.get(
        'jackett_apikey',
      ),
    ).toBe('k')
    const keyless = { ...config, credentials: {} }
    expect(torznabIndexerGateway.fileUrl?.(keyless, 'https://indexer.test/dl/token')).toBe(
      'https://indexer.test/dl/token',
    )
  })
})

describe('routing-aware Torznab', () => {
  afterEach(() => vi.unstubAllGlobals())
  it('preserves intent and suppresses broad retries [spec: indexing/search/intent]', async () => {
    const config = { endpoint: 'https://routing.test/api', credentials: {}, options: {} }
    const sent: Record<string, string>[] = []
    vi.stubGlobal('fetch', async (url: URL) => {
      sent.push(Object.fromEntries(url.searchParams))
      return new Response(url.searchParams.get('t') === 'caps' ? '<caps><routing version="1"/></caps>' : '<rss/>')
    })
    for (const intent of [
      { kind: 'movie', title: 'Film' },
      { kind: 'tv', title: 'Series', season: 2, episode: 3 },
      { kind: 'tv', title: 'Series', season: 2 },
      { kind: 'album', artist: 'Artist', title: 'Record' },
      { kind: 'song', artist: 'Artist', title: 'Song' },
      { kind: 'ebook' },
      { kind: 'audiobook' },
      { kind: 'music' },
      { kind: 'video' },
    ] as const)
      await torznabIndexerGateway.search(config, { query: 'query', intent })
    await torznabIndexerGateway.search(config, { query: 'query', broadFallback: true })
    expect(sent).toEqual([
      { t: 'caps' },
      { t: 'movie', q: 'Film' },
      { t: 'tvsearch', q: 'Series', season: '2', ep: '3' },
      { t: 'tvsearch', q: 'Series', season: '2' },
      { t: 'music', artist: 'Artist', album: 'Record' },
      { t: 'music', artist: 'Artist', track: 'Song', batch: '0' },
      { t: 'book', q: 'query' },
      { t: 'search', cat: '3030', q: 'query' },
      { t: 'search', cat: '3000', q: 'query' },
      { t: 'search', cat: '2000,5000', q: 'query' },
    ])
  })
  it('preserves legacy queries when no routing is advertised [spec: indexing/search/intent]', async () => {
    const config = { endpoint: 'https://legacy.test/api', credentials: {}, options: {} }
    const sent: Record<string, string>[] = []
    vi.stubGlobal('fetch', async (url: URL) => {
      sent.push(Object.fromEntries(url.searchParams))
      return new Response('<caps/>')
    })
    await torznabIndexerGateway.search(config, {
      query: 'Title S01',
      intent: { kind: 'tv', title: 'Title', season: 1 },
    })
    await torznabIndexerGateway.search(config, { query: 'Title', broadFallback: true })
    expect(sent).toEqual([{ t: 'caps' }, { t: 'search', q: 'Title S01' }, { t: 'search', q: 'Title' }])
  })
  it('checks selection after each group and follows only sequential continuations [spec: indexing/search/batches]', async () => {
    const config = { endpoint: 'https://batch.test/api', credentials: {}, options: {} }
    const batches: string[] = []
    vi.stubGlobal('fetch', async (url: URL) => {
      if (url.searchParams.get('t') === 'caps') return new Response('<caps><routing version="1"/></caps>')
      const batch = url.searchParams.get('batch')!
      batches.push(batch)
      return new Response(feed, { headers: { 'X-Next-Batch': batch === '2' ? '2' : String(Number(batch) + 1) } })
    })
    const input = { query: 'Film', intent: { kind: 'movie' as const, title: 'Film' } }
    expect(await torznabIndexerGateway.search(config, input, (items) => items.length >= 4)).toHaveLength(4)
    expect(batches).toEqual(['0', '1'])
    await torznabIndexerGateway.search(config, input, () => true)
    expect(batches).toEqual(['0', '1', '0'])
    await torznabIndexerGateway.search(config, input, () => false)
    expect(batches).toEqual(['0', '1', '0', '0', '1', '2'])
  })
})

it('stops when the capabilities cannot be read, and searches once they can [spec: indexing/search/intent]', async () => {
  const input = { query: 'Album', intent: { kind: 'album' as const, title: 'Album' } }
  const config = { endpoint: 'https://probe.test/api', credentials: {}, options: {} }
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(new Response('', { status: 503 }))
    .mockResolvedValueOnce(new Response('', { status: 404 }))
    .mockResolvedValueOnce(new Response('<caps><searching><music-search available="yes"/></searching></caps>'))
    .mockResolvedValueOnce(new Response(feed))
  vi.stubGlobal('fetch', fetch)
  try {
    await expect(torznabIndexerGateway.search(config, input)).rejects.toThrow('capabilities request failed')
    await expect(torznabIndexerGateway.search(config, input)).rejects.toThrow('capabilities request failed')
    expect(fetch).toHaveBeenCalledTimes(2)
    expect(await torznabIndexerGateway.search(config, input)).toHaveLength(2)
    expect(fetch).toHaveBeenCalledTimes(4)
  } finally {
    vi.unstubAllGlobals()
  }
})

const nzbFeed = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:newznab="http://www.newznab.com/DTD/2010/feeds/attributes/">
  <channel>
    <item>
      <title>The.Zone.of.Interest.2023.1080p.WEB-DL.DDP5.1.H.264-GRP</title>
      <guid isPermaLink="true">https://nzb.test/details/abc</guid>
      <link>https://nzb.test/getnzb/abc.nzb&amp;i=1&amp;r=secret</link>
      <comments>https://nzb.test/details/abc#comments</comments>
      <pubDate>Sun, 03 Mar 2024 10:00:00 +0000</pubDate>
      <enclosure url="https://nzb.test/getnzb/abc.nzb?i=1&amp;r=secret" length="3435973837" type="application/x-nzb" />
      <newznab:attr name="category" value="2000" />
      <newznab:attr name="category" value="2040" />
      <newznab:attr name="size" value="3435973837" />
      <newznab:attr name="grabs" value="412" />
      <newznab:attr name="group" value="alt.binaries.movies" />
      <newznab:attr name="poster" value="poster@example.com" />
      <newznab:attr name="usenetdate" value="Sat, 02 Mar 2024 08:00:00 +0000" />
      <newznab:attr name="imdb" value="7160372" />
    </item>
  </channel>
</rss>`

describe('Newznab indexers', () => {
  const config = { endpoint: 'https://nzb.test', credentials: { apiKey: 'secret' }, options: {} }

  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it("passes the connection test on a Newznab capabilities answer, and fails with the indexer's message", async () => {
    const caps = `<caps><server title="NZB"/><searching><search available="yes"/><movie-search available="yes"/></searching>
      <categories><category id="2000" name="Movies"/></categories></caps>`
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(new Response(caps))
      .mockResolvedValueOnce(new Response('<error code="100" description="Incorrect user credentials"/>'))
      .mockResolvedValueOnce(new Response('<html/>'))
    vi.stubGlobal('fetch', fetch)
    await expect(newznabIndexerGateway.probe(config)).resolves.toBeUndefined()
    const url = new URL(String(fetch.mock.calls[0]?.[0]))
    expect(url.pathname).toBe('/api')
    expect(url.searchParams.get('t')).toBe('caps')
    expect(url.searchParams.get('apikey')).toBe('secret')
    await expect(newznabIndexerGateway.capabilities(config, false)).resolves.toMatchObject({ kinds: ['movie'] })
    await expect(newznabIndexerGateway.probe(config)).rejects.toThrow('Incorrect user credentials')
    await expect(newznabIndexerGateway.probe(config)).rejects.toThrow('did not answer like a Newznab indexer')
  })

  it('searches with the extended attributes and claims no download link [spec: indexing/indexers/usenet-releases-read]', async () => {
    const fetch = vi.fn().mockResolvedValue(new Response(nzbFeed))
    vi.stubGlobal('fetch', fetch)
    const items = await newznabIndexerGateway.search(config, { query: 'The Zone of Interest', categories: [2000] })
    const url = new URL(String(fetch.mock.calls[0]?.[0]))
    expect(Object.fromEntries(url.searchParams)).toMatchObject({
      t: 'search',
      q: 'The Zone of Interest',
      extended: '1',
      cat: '2000',
    })
    expect(items).toHaveLength(1)
    expect(newznabIndexerGateway.matchesDownloadUrl(config, 'https://nzb.test/getnzb/abc.nzb')).toBe(false)
  })
})

describe('Usenet releases [spec: indexing/indexers/usenet-releases-read]', () => {
  it('reads an NZB item as a Usenet release with its grabs, group, poster and posting date, and no key in its link', () => {
    const [item] = parseZnabFeed(nzbFeed, NEWZNAB)
    expect(item).toMatchObject({
      title: 'The.Zone.of.Interest.2023.1080p.WEB-DL.DDP5.1.H.264-GRP',
      protocol: 'usenet',
      size: 3435973837,
      grabs: 412,
      group: 'alt.binaries.movies',
      poster: 'poster@example.com',
      publishDate: '2024-03-02T08:00:00.000Z',
      seeders: null,
      magnetUrl: null,
      categoryIds: [2000, 2040],
      imdbId: 7160372,
      downloadUrl: 'https://nzb.test/getnzb/abc.nzb?i=1',
    })
  })

  it('reads an NZB enclosure as Usenet even from a Torznab indexer, and a torrent item without Usenet fields', () => {
    const [nzb] = parseZnabFeed(nzbFeed)
    expect(nzb?.protocol).toBe('usenet')
    const [torrent] = parseZnabFeed(feed)
    expect(torrent?.protocol).toBe('torrent')
    expect(torrent).not.toHaveProperty('grabs')
    expect(torrent?.publishDate).toBe('2024-03-02T10:00:00.000Z')
  })

  it('defaults an item without an enclosure type to Usenet on a Newznab indexer', () => {
    const [item] = parseZnabFeed(
      '<rss><channel><item><title>Bare</title><link>https://nzb.test/x?apikey=k&amp;r=k</link></item></channel></rss>',
      NEWZNAB,
    )
    expect(item).toMatchObject({ protocol: 'usenet', downloadUrl: 'https://nzb.test/x' })
  })
})
