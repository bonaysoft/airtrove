import { afterEach, describe, expect, it, vi } from 'vitest'
import { applyProwlarrBaseUrl, isProwlarrProxyDownloadUrl, resolveProwlarrProxyDownloadUrl } from './download-source'

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('download source helpers', () => {
  it('accepts a Prowlarr response containing the torrent itself', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('d4:infodee', { headers: { 'content-type': 'application/x-bittorrent' } })),
    )
    const uri = 'https://prowlarr.test/1/download?link=encoded&apikey=private'
    await expect(resolveProwlarrProxyDownloadUrl(uri)).resolves.toEqual({ uri, sourceType: 'torrent_url' })
  })

  const info = 'd6:lengthi1e4:name4:Test12:piece lengthi16384e6:pieces20:12345678901234567890e'

  it('resolves a redirected torrent file to its raw info hash, trackers and web seed', async () => {
    const source = 'http://tracker.test/signed.torrent'
    const metainfo = `d8:announce21:https://unused.test/t13:announce-listll21:https://track.test/txee4:info${info}8:url-list21:https://seed.test/bine`
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(new Response(null, { status: 302, headers: { location: source } }))
      .mockResolvedValueOnce(new Response(metainfo))
    vi.stubGlobal('fetch', fetch)

    const release = await resolveProwlarrProxyDownloadUrl('https://prowlarr.test/1/download?link=encoded', true)
    expect(fetch.mock.calls.map(([url]) => url)).toEqual(['https://prowlarr.test/1/download?link=encoded', source])
    expect(release.sourceType).toBe('magnet')
    expect(Object.fromEntries(new URL(release.uri).searchParams)).toEqual({
      xt: 'urn:btih:be96ccffc9d0c39130912cd9d1aeb1091cbedd00',
      tr: 'https://track.test/tx',
      ws: 'https://seed.test/bin',
      xs: source,
    })
  })

  it('uses the primary announce URL when the file has no tracker list', async () => {
    const body = `d8:announce21:https://track.test/tx4:info${info}1:xd4:infod1:yi-9eee1:y0:e`
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(body)),
    )
    const release = await resolveProwlarrProxyDownloadUrl('https://tracker.test/release.torrent', true)
    expect(Object.fromEntries(new URL(release.uri).searchParams)).toEqual({
      xt: 'urn:btih:be96ccffc9d0c39130912cd9d1aeb1091cbedd00',
      tr: 'https://track.test/tx',
      xs: 'https://tracker.test/release.torrent',
    })
  })

  it('returns a redirected torrent link for manual downloads without fetching its file', async () => {
    const source = 'https://tracker.test/signed.torrent'
    const fetch = vi.fn(async () => new Response(null, { status: 302, headers: { location: source } }))
    vi.stubGlobal('fetch', fetch)
    await expect(resolveProwlarrProxyDownloadUrl('https://index.test/download')).resolves.toEqual({
      uri: source,
      sourceType: 'torrent_url',
    })
    expect(fetch).toHaveBeenCalledOnce()
  })

  it('rejects an unsafe torrent redirect without requesting its target', async () => {
    const fetch = vi.fn(
      async () =>
        new Response(null, {
          status: 302,
          headers: { location: 'ftp://tracker.test/https://release.torrent' },
        }),
    )
    vi.stubGlobal('fetch', fetch)
    await expect(resolveProwlarrProxyDownloadUrl('https://index.test/download', true)).rejects.toThrow(
      'Unsupported torrent download protocol.',
    )
    expect(fetch).toHaveBeenCalledOnce()
  })

  it('rejects a refused torrent without reading its error body', async () => {
    const reply = new Response('private error', { status: 403 })
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => reply),
    )
    await expect(resolveProwlarrProxyDownloadUrl('https://index.test/download', true)).rejects.toThrow(
      'Torrent download URL returned HTTP 403.',
    )
    expect(reply.bodyUsed).toBe(true)
  })

  it('rejects a refused torrent when there is no error body', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(null, { status: 404 })),
    )
    await expect(resolveProwlarrProxyDownloadUrl('https://index.test/download', true)).rejects.toThrow(
      'Torrent download URL returned HTTP 404.',
    )
  })

  it('bounds torrent metadata with very large lists', async () => {
    const body = (count: number) => new Response(`d4:info${info}1:xl${'0:'.repeat(count)}ee`)
    const fetch = vi.fn().mockResolvedValueOnce(body(99_994)).mockResolvedValueOnce(body(99_995))
    vi.stubGlobal('fetch', fetch)
    await expect(resolveProwlarrProxyDownloadUrl('https://index.test/download', true)).resolves.toMatchObject({
      sourceType: 'magnet',
    })
    await expect(resolveProwlarrProxyDownloadUrl('https://index.test/download', true)).rejects.toThrow(
      'Torrent metainfo is too complex.',
    )
  })

  it.each([
    ['not a torrent file', 'Invalid torrent file.'],
    [`d4:info${info}x`, 'Invalid torrent file.'],
    [`d4:info${info}`, 'Invalid bencoded integer.'],
    [`d4:info${info}eextrae`, 'Invalid BitTorrent v1 metainfo.'],
    ['d1:x0:e', 'Invalid BitTorrent v1 metainfo.'],
    ['d4:infodee', 'Invalid BitTorrent v1 metainfo.'],
    ['d4:infod6:pieces1:xee', 'Invalid BitTorrent v1 metainfo.'],
    ['d4:infod6:pieces200:xe', 'Invalid bencoded string.'],
    ['d4:infoixee', 'Invalid bencoded integer.'],
    ['d4:infoi9xee', 'Invalid bencoded integer.'],
    ['d1:x-1:ae', 'Invalid bencoded string.'],
    [`d1:x${'l'.repeat(65)}${'e'.repeat(66)}`, 'Torrent metainfo is too complex.'],
  ])('refuses malformed torrent metainfo %s', async (body, reason) => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(body)),
    )
    await expect(resolveProwlarrProxyDownloadUrl('https://tracker.test/release.torrent', true)).rejects.toThrow(reason)
  })
  it('detects sanitized Prowlarr proxy download urls', () => {
    expect(isProwlarrProxyDownloadUrl('https://prowlarr.local/11/download?link=encoded&file=release.torrent')).toBe(
      true,
    )
  })

  it('replaces local Prowlarr origins with the configured indexer origin', () => {
    expect(applyProwlarrBaseUrl('http://127.0.0.1:9696/1/download?link=encoded', 'https://prowlarr.example.com')).toBe(
      'https://prowlarr.example.com/1/download?link=encoded',
    )
  })

  it('reports the Prowlarr response status and body when resolution fails', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(JSON.stringify({ message: 'Invalid API key' }), {
            status: 401,
            statusText: 'Unauthorized',
            headers: { 'Content-Type': 'application/json' },
          }),
      ),
    )

    await expect(resolveProwlarrProxyDownloadUrl('https://prowlarr.local/1/download?link=encoded')).rejects.toThrow(
      'Prowlarr download URL returned HTTP 401 Unauthorized: application/json {"message":"Invalid API key"}; expected a redirect.',
    )
  })

  it('reports a redirect response without a location header', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(null, { status: 302 })),
    )

    await expect(resolveProwlarrProxyDownloadUrl('https://prowlarr.local/1/download?link=encoded')).rejects.toThrow(
      'Prowlarr download URL returned HTTP 302 without a Location header.',
    )
  })

  it('reports the configured timeout clearly', async () => {
    vi.useFakeTimers()
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async (_input: RequestInfo | URL, init?: RequestInit) =>
          new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () =>
              reject(new DOMException('The operation was aborted', 'AbortError')),
            )
          }),
      ),
    )

    const resolution = expect(
      resolveProwlarrProxyDownloadUrl('https://prowlarr.local/1/download?link=encoded'),
    ).rejects.toThrow('Prowlarr download URL timed out after 30 seconds.')

    await vi.advanceTimersByTimeAsync(30_000)
    await resolution
  })
})
