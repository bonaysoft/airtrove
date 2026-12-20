import { afterEach, describe, expect, it, vi } from 'vitest'
import { indexerGateways } from './indexers'

const config = (endpoint: string, apiKey?: string) => ({
  endpoint,
  credentials: apiKey ? { apiKey } : ({} as Record<string, string>),
  options: {},
})

describe('every indexer reports the kinds it serves [spec: indexing/indexers/capabilities-every-indexer]', () => {
  afterEach(() => vi.unstubAllGlobals())

  it('takes a Torznab indexer’s routing extension when it declares one', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(
            '<caps><searching><movie-search available="yes"/></searching>' +
              '<routing version="1" kinds="song,album,unknown" protocols="torrent, cloudshare" direct="yes"/></caps>',
          ),
      ),
    )
    await expect(indexerGateways.torznab.capabilities(config('https://routed.caps.test/api'), false)).resolves.toEqual({
      kinds: ['album', 'song'],
      reach: 'aggregator',
      routed: true,
      protocols: ['torrent', 'cloudshare'],
      direct: true,
    })
  })

  it('reads a Torznab indexer’s standard search modes and categories, and keeps them five minutes', async () => {
    vi.useFakeTimers()
    const fetch = vi.fn(
      async () =>
        new Response(
          `<caps><searching>
            <search available="yes" supportedParams="q"/>
            <tv-search available="yes" supportedParams="q,season,ep"/>
            <movie-search available="no"/>
            <book-search available="yes"/>
          </searching>
          <categories>
            <category id="3000" name="Audio"><subcat id="3030" name="Audio/Audiobook"/></category>
            <category id="8000" name="Other"/>
          </categories></caps>`,
        ),
    )
    vi.stubGlobal('fetch', fetch)
    try {
      const jackett = config('https://jackett.caps.test/api/v2.0/indexers/all/results/torznab/', 'key')
      const expected = { kinds: ['tv', 'album', 'song', 'ebook', 'audiobook'], reach: 'aggregator', routed: false }
      await expect(indexerGateways.jackett.capabilities(jackett, false)).resolves.toEqual({
        ...expected,
        direct: false,
      })
      await indexerGateways.torznab.capabilities(jackett, false)
      expect(fetch).toHaveBeenCalledTimes(1)
      vi.advanceTimersByTime(300_001)
      await indexerGateways.torznab.capabilities(jackett, false)
      expect(fetch).toHaveBeenCalledTimes(2)
    } finally {
      vi.useRealTimers()
    }
  })

  it('reads a Prowlarr indexer’s enabled torrent sites, whose kinds it serves together', async () => {
    const fetch = vi.fn(async (_url: URL, _init?: RequestInit) =>
      Response.json([
        {
          enable: true,
          protocol: 'torrent',
          capabilities: { categories: [{ id: 2000, subCategories: [{ id: 2040 }] }], tvSearchParams: [] },
        },
        { enable: true, protocol: 'torrent', capabilities: { categories: [], musicSearchParams: ['q', 'artist'] } },
        { enable: false, protocol: 'torrent', capabilities: { categories: [{ id: 7000 }] } },
        { enable: true, protocol: 'usenet', capabilities: { categories: [{ id: 5000 }] } },
      ]),
    )
    vi.stubGlobal('fetch', fetch)
    await expect(
      indexerGateways.prowlarr.capabilities(config('http://prowlarr.caps.test:9696', 'secret'), false),
    ).resolves.toEqual({
      kinds: ['movie', 'album', 'song'],
      reach: 'aggregator',
      routed: false,
      protocols: ['torrent'],
    })
    const [url, init] = fetch.mock.calls[0]!
    expect(String(url)).toBe('http://prowlarr.caps.test:9696/api/v1/indexer')
    expect(new Headers(init?.headers).get('X-Api-Key')).toBe('secret')
    await expect(indexerGateways.prowlarr.capabilities(config('http://prowlarr.caps.test'), false)).rejects.toThrow(
      'API key',
    )
  })

  it('knows each built-in public indexer’s catalogue without asking it', async () => {
    const fetch = vi.fn()
    vi.stubGlobal('fetch', fetch)
    const every = ['movie', 'tv', 'album', 'song', 'ebook', 'audiobook']
    const read = (kind: 'yts' | 'subsplease' | 'knaben' | 'torrentscsv') =>
      indexerGateways[kind].capabilities(config(`https://${kind}.caps.test`), false)
    await expect(read('yts')).resolves.toMatchObject({ kinds: ['movie'], reach: 'specialist' })
    await expect(read('subsplease')).resolves.toMatchObject({ kinds: ['tv'], reach: 'specialist' })
    await expect(read('knaben')).resolves.toMatchObject({ kinds: every, reach: 'public' })
    await expect(read('torrentscsv')).resolves.toMatchObject({ kinds: every, reach: 'public' })
    expect(fetch).not.toHaveBeenCalled()
  })

  it('says a Torznab indexer’s capabilities could not be read rather than guessing them', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('', { status: 404 })),
    )
    await expect(indexerGateways.torznab.capabilities(config('https://missing.caps.test/api'), false)).rejects.toThrow(
      'capabilities request failed',
    )
  })
})
