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

  it('leaves out an item another protocol marks, reading the rest as torrents', () => {
    const items = parseZnabFeed(`<rss><channel>
      <item>
        <title>Radiohead - Paranoid Android [FLAC]</title>
        <guid>airindex-1</guid>
        <enclosure url="https://index.test/dl/token" type="audio/flac" />
        <torznab:attr name="protocol" value="http" />
      </item>
      <item>
        <title>Film.2023.1080p.WEB-DL</title>
        <guid>airindex-share-1</guid>
        <enclosure url="https://pan.quark.cn/s/abc" type="application/x-directory" />
        <torznab:attr name="protocol" value="cloudshare" />
        <torznab:attr name="provider" value="quark" />
        <torznab:attr name="passcode" value="abcd" />
      </item>
      <item><title>Bare release</title><link>magnet:?xt=urn:btih:${'1'.repeat(40)}</link></item>
    </channel></rss>`)
    expect(items).toHaveLength(1)
    expect(items[0]).toMatchObject({ title: 'Bare release', protocol: 'torrent', indexer: '' })
    expect(items[0]).not.toHaveProperty('provider')
  })

  it('keeps the file name an indexer reports beside the title', () => {
    const [share] = parseZnabFeed(`<rss><channel>
      <item>
        <title>挽救计划 Project Hail Mary (2026)</title>
        <guid>quark:abc</guid>
        <link>magnet:?xt=urn:btih:${'2'.repeat(40)}</link>
        <torznab:attr name="filename" value="Project.Hail.Mary.2026.2160p.WEB-DL.mkv" />
      </item>
    </channel></rss>`)
    expect(share).toMatchObject({ protocol: 'torrent', fileName: 'Project.Hail.Mary.2026.2160p.WEB-DL.mkv' })
  })

  it('asks for neither another protocol nor drives, and reads routing capabilities as plain Torznab', async () => {
    const sent: Record<string, string>[] = []
    vi.stubGlobal('fetch', async (url: URL) => {
      sent.push(Object.fromEntries(url.searchParams))
      if (url.searchParams.get('t') === 'caps')
        return new Response(
          '<caps><searching><movie-search available="yes"/></searching><routing version="1" kinds="movie,tv" protocols="torrent,cloudshare" direct="yes"/></caps>',
        )
      return new Response('<rss><channel></channel></rss>', { headers: { 'X-Next-Batch': '1' } })
    })
    const config = { endpoint: 'https://routed.test/api', credentials: {}, options: {} }
    const intent = { kind: 'movie', title: 'Film' } as const
    await torznabIndexerGateway.search(config, {
      query: 'Film 2023',
      intent,
      protocol: 'cloudshare',
      providers: ['quark'],
    })
    expect(await torznabIndexerGateway.capabilities(config, true)).toEqual({
      kinds: ['movie'],
      reach: 'aggregator',
      routed: false,
      protocols: ['torrent'],
    })
    expect(sent).toEqual([{ t: 'search', q: 'Film 2023' }, { t: 'caps' }])
    expect(torznabIndexerGateway).not.toHaveProperty('searchPage')
    expect(torznabIndexerGateway).not.toHaveProperty('fileUrl')
  })

  it('reads each item as a release, keeping the API key out of links', () => {
    const [first, second] = parseZnabFeed(feed)
    expect(first).toMatchObject({
      id: 'https://tracker.test/details/1',
      title: 'The.Zone.of.Interest.2023.1080p.WEB-DL & Extras',
      indexer: '',
      origin: { name: 'Tracker', url: null },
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

describe('Torznab searches [spec: indexing/search/intent]', () => {
  afterEach(() => vi.unstubAllGlobals())
  it('keeps the compatible search format for every kind and for broad retries', async () => {
    const config = { endpoint: 'https://legacy.test/api', credentials: {}, options: {} }
    const sent: Record<string, string>[] = []
    vi.stubGlobal('fetch', async (url: URL) => {
      sent.push(Object.fromEntries(url.searchParams))
      return new Response('<rss/>')
    })
    await torznabIndexerGateway.search(config, {
      query: 'Title S01',
      intent: { kind: 'tv', title: 'Title', season: 1 },
    })
    await torznabIndexerGateway.search(config, {
      query: 'Artist Record',
      searchType: 'audiosearch',
      categories: [3000],
      intent: { kind: 'album', artist: 'Artist', title: 'Record' },
    })
    await torznabIndexerGateway.search(config, { query: 'Title', broadFallback: true })
    expect(sent).toEqual([
      { t: 'search', q: 'Title S01' },
      { t: 'music', q: 'Artist Record', cat: '3000' },
      { t: 'search', q: 'Title' },
    ])
  })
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
