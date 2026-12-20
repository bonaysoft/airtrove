import { afterEach, describe, expect, it, vi } from 'vitest'
import { downloadSourceContentGateway } from './download-source-content'

afterEach(() => vi.unstubAllGlobals())

describe('torrent file proxy', () => {
  it('uses the same upstream link to prepare a magnet from a direct torrent file', async () => {
    const info = 'd6:lengthi1e4:name4:Test12:piece lengthi16384e6:pieces20:12345678901234567890e'
    const response = new Response(`d4:info${info}e`, { headers: { 'content-type': 'application/x-bittorrent' } })
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => response),
    )
    const source = await downloadSourceContentGateway.resolveTorrentLink('https://tracker.test/signed.torrent')
    expect(source).toMatchObject({
      sourceType: 'magnet',
      uri: expect.stringContaining('xt=urn:btih:be96ccffc9d0c39130912cd9d1aeb1091cbedd00'),
    })
  })

  it('follows upstream redirects internally and returns only torrent bytes', async () => {
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(null, { status: 302, headers: { location: 'https://tracker.test/signed?passkey=secret' } }),
      )
      .mockResolvedValueOnce(new Response('d4:infod4:name4:testee', { headers: { 'set-cookie': 'secret=value' } }))
    vi.stubGlobal('fetch', fetch)
    expect(new TextDecoder().decode(await downloadSourceContentGateway.torrent('https://prowlarr.test/file'))).toBe(
      'd4:infod4:name4:testee',
    )
    expect(fetch.mock.calls[1][0].toString()).toBe('https://tracker.test/signed?passkey=secret')
    expect(fetch.mock.calls.every(([, init]) => init.redirect === 'manual')).toBe(true)
  })

  it.each([
    { reason: 'an HTML login page', response: () => new Response('<html>Login required</html>') },
    { reason: 'an upstream failure', response: () => new Response('https://tracker.test/?secret', { status: 403 }) },
    {
      reason: 'an unsafe redirect scheme',
      response: () => new Response(null, { status: 302, headers: { location: 'file:///etc/passwd' } }),
    },
    { reason: 'a redirect loop', response: () => new Response(null, { status: 302, headers: { location: '/loop' } }) },
    { reason: 'oversized metadata', response: () => new Response(new Uint8Array(10 * 1024 * 1024 + 1)) },
  ])('rejects $reason', async ({ response }) => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => response()),
    )
    await expect(downloadSourceContentGateway.torrent('https://tracker.test/file')).rejects.toThrow(
      'The torrent file could not be downloaded.',
    )
  })
})

describe('file release proxy [spec: indexing/releases/http-release-to-device]', () => {
  it('streams the file after its redirects and reads the name the index gives it', async () => {
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(new Response(null, { status: 302, headers: { location: '/cdn/song.flac' } }))
      .mockResolvedValueOnce(
        new Response('audio', {
          headers: {
            'content-type': 'audio/flac',
            'content-length': '5',
            'content-disposition': "attachment; filename*=UTF-8''%E7%8E%8B%E9%87%8E%20-%20Song.flac",
          },
        }),
      )
    vi.stubGlobal('fetch', fetch)
    const file = await downloadSourceContentGateway.file('https://airindex.test/dl/token')
    expect(file).toMatchObject({ contentType: 'audio/flac', contentLength: 5, filename: '王野 - Song.flac' })
    expect(await new Response(file.body).text()).toBe('audio')
    expect(fetch.mock.calls[1][0].toString()).toBe('https://airindex.test/cdn/song.flac')
  })

  it.each([
    ['attachment; filename="Song.mp3"', 'Song.mp3'],
    ["attachment; filename*=UTF-8''%E0%A4%A", null],
    ['inline', null],
  ])('reads %s as the name %s', async (disposition, filename) => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('audio', { headers: { 'content-disposition': disposition } })),
    )
    expect((await downloadSourceContentGateway.file('https://airindex.test/dl/token')).filename).toBe(filename)
  })

  it('refuses an expired link', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('gone', { status: 410 })),
    )
    await expect(downloadSourceContentGateway.file('https://airindex.test/dl/token')).rejects.toThrow(
      'The file could not be downloaded.',
    )
  })
})
