import { ResourceUpstreamError } from '@server/kernel/errors'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { MusicResourceUnavailableError } from '../../ports'
import { createMusicPlatformRegistry, musicIndex } from './registry'

const origin = 'https://music.example'
const config = { MUSIC_INDEX_URL: origin, MUSIC_INDEX_KEY: ' test-only ' }
const profile = { externalAccountId: '42', displayName: 'Twelve', avatarUrl: null }
const source = { id: 'netease', name: 'Music', connected: true, profile }
const input = { trackId: '99', quality: 'hires' as const, durationMs: 230000 }
const resource = {
  url: `${origin}/dl/_IV-0.Cipher_text9`,
  headers: {},
  extension: 'flac',
  contentType: 'audio/flac',
  contentLength: 102400,
  quality: 'lossless',
}
const available = { status: 'available', reason: null, providerCode: '200', providerDetails: {} }
const trial = {
  status: 'unavailable',
  reason: 'trial_only',
  providerCode: '200',
  providerDetails: { freeTrial: true },
} as const
const registry = createMusicPlatformRegistry(config)

function session(id = source.id) {
  const platform = registry.get(id)
  if (!platform) throw new Error('Missing music platform')
  return platform.open(profile)
}

function mockIndex(...responses: unknown[]) {
  const http = vi.spyOn(globalThis, 'fetch')
  for (const body of responses) http.mockResolvedValueOnce(body instanceof Response ? body : Response.json(body))
  return http.mockRejectedValue(new Error('unexpected request'))
}

function post(operation: string, body: unknown) {
  return [
    `${origin}/v1/${operation}`,
    expect.objectContaining({
      method: 'POST',
      redirect: 'manual',
      headers: { Authorization: 'Bearer test-only', 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: expect.any(AbortSignal),
    }),
  ]
}

afterEach(() => vi.restoreAllMocks())

describe('Music index', () => {
  it('accepts an HTTPS origin or a loopback development server', () => {
    for (const url of [origin, 'http://localhost:8888', 'http://127.0.0.1:3000', 'http://[::1]']) {
      expect(musicIndex({ ...config, MUSIC_INDEX_URL: `${url}/` })).toMatchObject({ url, configured: true })
    }
  })

  it('never sends an import with unsafe or missing settings', async () => {
    const http = mockIndex()
    for (const value of [
      undefined,
      'invalid',
      'http://example.com',
      'ftp://localhost',
      'https://id:pwd@example.com',
      'https://music.example/path',
      'https://music.example?key=bad',
    ]) {
      const index = musicIndex({ ...config, MUSIC_INDEX_URL: value })
      expect(index.url).toBeNull()
      expect(index.configured).toBe(false)
      await expect(index.importAccount('netease', [])).rejects.toThrow(
        'Configure the music index URL and key on the server.',
      )
    }
    for (const key of [undefined, '   ']) {
      const index = musicIndex({ ...config, MUSIC_INDEX_KEY: key })
      expect(index.configured).toBe(false)
      await expect(index.sources()).rejects.toThrow(ResourceUpstreamError)
    }
    await expect(musicIndex(config).importAccount('../other', [])).rejects.toThrow()
    expect(http).not.toHaveBeenCalled()
  })

  it('imports to the configured origin and exposes only public fields [spec: music/get/qq-music-source]', async () => {
    const account = { opaque: 'fixture' }
    const proxy = 'http://proxy.example'
    const http = mockIndex(
      { account: { ...profile, credentials: account } },
      { sources: [{ ...source, credentials: account }] },
    )
    const index = musicIndex(config)
    expect(await index.importAccount('qqmusic', account, proxy)).toEqual(profile)
    expect(http.mock.calls[0]).toEqual(post('qqmusic/import', { account, proxy }))
    expect(await index.sources()).toEqual([source])
    expect(http.mock.calls[1]).toEqual([
      `${origin}/v1/sources`,
      expect.objectContaining({
        method: 'GET',
        redirect: 'manual',
        body: undefined,
        headers: expect.objectContaining({ Authorization: 'Bearer test-only' }),
      }),
    ])
  })

  it('rejects redirects and sanitizes upstream failures on the account transfer path', async () => {
    const redirect = new Response('private', { status: 307, headers: { Location: 'https://another.example' } })
    const http = mockIndex(
      redirect,
      new Response(null, { status: 403 }),
      Response.json({ availability: trial }, { status: 409 }),
      { account: 'private' },
      new Response('private'),
    )
    const send = () => musicIndex(config).importAccount('netease', ['cookie'])
    await expect(send()).rejects.toThrow('Music index returned HTTP 307.')
    expect(redirect.bodyUsed).toBe(true)
    expect(http.mock.calls[0]).toEqual(post('netease/import', { account: ['cookie'] }))
    await expect(send()).rejects.toThrow('Music index returned HTTP 403.')
    await expect(send()).rejects.toThrow('Music index returned HTTP 409.')
    await expect(send()).rejects.toThrow('The music index returned an invalid response.')
    await expect(send()).rejects.toThrow('The music index returned an invalid response.')
    await expect(send()).rejects.toThrow('The music index could not be reached.')
    expect(http).toHaveBeenCalledTimes(6)
  })

  it('searches only for the query and drops enclosure URLs', async () => {
    const track = { source: 'netease', id: '99', artists: ['A'], title: 'B' }
    const http = mockIndex({ items: [{ ...track, url: resource.url }] })
    expect(await musicIndex(config).search('A & B')).toEqual([{ ...track, album: null, durationMs: null }])
    expect(http.mock.calls[0][0]).toBe(`${origin}/v1/search?q=A%20%26%20B`)
  })

  it('keeps profile and playlist imports available through the public session', async () => {
    const service = registry.get('netease')
    expect(service?.capabilities).toEqual(['profiles', 'download'])
    expect(registry.get('qqmusic')?.capabilities).toEqual(['download'])
    expect(registry.get('kuwo')?.capabilities).toEqual(['download'])
    const open = service?.open(null)
    const playlist = {
      externalId: '2',
      title: 'List',
      description: null,
      coverUrl: null,
      ownerName: null,
      trackCount: 1,
      remoteUpdatedAt: null,
    }
    const release = {
      externalId: '3',
      title: 'Album',
      artists: [],
      releaseDate: null,
      releaseType: 'album',
      providerReleaseType: null,
      coverUrl: null,
    }
    const track = {
      provider: 'netease',
      externalId: '99',
      mediaKey: 'netease:track:99',
      title: 'B',
      artists: ['A'],
      durationMs: 10000,
      coverUrl: null,
      isrcs: [],
      release: { ...release, provider: 'netease', discNumber: 1, trackNumber: 2 },
    }
    const http = mockIndex([profile], [playlist], [track], [release], profile)
    expect(await open?.findProfile('Twelve')).toEqual([profile])
    expect(await open?.listPlaylists('42')).toEqual([playlist])
    expect(await open?.listTracks('2')).toEqual([track])
    expect(await open?.getReleases(['3'])).toEqual([release])
    expect(await open?.account()).toBeNull()
    expect(http.mock.calls).toEqual([
      post('netease/profiles', { input: 'Twelve' }),
      post('netease/playlists', { profileId: '42' }),
      post('netease/tracks', { playlistId: '2' }),
      post('netease/releases', { releaseIds: ['3'] }),
      post('netease/account', {}),
    ])
  })

  it.each([122, 501])('reads %i albums in order, 20 at a time', async (count) => {
    const albums = Array.from({ length: count }, (_, i) => ({
      externalId: String(i + 1),
      title: 'Album',
      artists: [],
      releaseDate: null,
      releaseType: 'album',
      providerReleaseType: null,
      coverUrl: null,
    }))
    const pages = Array.from({ length: Math.ceil(count / 20) }, (_, i) => albums.slice(i * 20, (i + 1) * 20))
    const http = mockIndex(...pages)
    const open = session()
    expect(await open.getReleases([])).toEqual([])
    const pending = open.getReleases(albums.map((a) => a.externalId))
    expect(http).toHaveBeenCalledTimes(1)
    expect(await pending).toEqual(albums)
    expect(http.mock.calls).toEqual(
      pages.map((page) => post('netease/releases', { releaseIds: page.map((a) => a.externalId) })),
    )
  })

  it.each([
    ['netease', 100],
    ['kuwo', 5],
    ['qqmusic', 5],
  ] as const)('checks %s availability in pages and stops on refusal', async (id, size) => {
    const trackIds = Array.from({ length: size * 2 + 1 }, (_, i) => String(i + 1))
    const http = mockIndex(
      { sources: [{ ...source, id }] },
      { results: { 1: available }, interrupted: null },
      { results: { [size + 1]: trial }, interrupted: { reason: 'risk_control', providerCode: '403' } },
    )
    const result = await session(id).checkTrackAvailability(trackIds)
    expect([...result.results]).toEqual([
      ['1', available],
      [String(size + 1), trial],
    ])
    expect(result.interrupted?.reason).toBe('risk_control')
    expect(http.mock.calls.slice(1)).toEqual([
      post(`${id}/availability`, { trackIds: trackIds.slice(0, size) }),
      post(`${id}/availability`, { trackIds: trackIds.slice(size, size * 2) }),
    ])
  })

  it('checks the current account and membership independently [spec: music/get/netease-entitlement]', async () => {
    const http = mockIndex(profile, true, { ...profile, externalAccountId: '100' }, null)
    const open = session()
    expect(await open.account()).toEqual(profile)
    expect(await open.membershipExpired?.()).toBe(true)
    expect(await open.account()).toBeNull()
    expect(await open.account()).toBeNull()
    expect(http.mock.calls[1]).toEqual(post('netease/membership', {}))
  })

  it('converts the availability map and resolves a complete recording by ID [spec: music/get/netease-playback]', async () => {
    const http = mockIndex(
      { sources: [{ ...source, id: 'kuwo', profile: null }, source] },
      { results: { 99: available, 100: trial }, interrupted: null },
      resource,
    )
    const open = session()
    const result = await open.checkTrackAvailability(['99', '100'])
    expect(Array.from(result.results)).toEqual([
      ['99', available],
      ['100', trial],
    ])
    expect(result.interrupted).toBeNull()
    expect(await open.resolve(input)).toEqual(resource)
    expect(http.mock.calls.slice(1)).toEqual([
      post('netease/availability', { trackIds: ['99', '100'] }),
      post('netease/resolve', input),
    ])
  })

  it('reports a known interruption without exposing upstream diagnostic text', async () => {
    const http = mockIndex(
      { sources: [{ ...source, id: 'qqmusic' }] },
      { results: {}, interrupted: { reason: 'rate_limited', providerCode: '429', message: 'private' } },
    )
    expect(await session('qqmusic').checkTrackAvailability(['abc'])).toEqual({
      results: new Map(),
      interrupted: {
        reason: 'rate_limited',
        providerCode: '429',
        message: 'Music index check interrupted (rate_limited).',
      },
    })
    expect(http.mock.calls[1]).toEqual(post('qqmusic/availability', { trackIds: ['abc'] }))
  })
})

describe('Safe music downloads [spec: music/index/refusal]', () => {
  it('refuses changed, disconnected, missing or anonymous accounts before resolving', async () => {
    const http = mockIndex(
      { sources: [{ ...source, connected: false }] },
      { sources: [{ ...source, profile: { ...profile, externalAccountId: '7' } }] },
      { sources: [] },
      { sources: [{ ...source, profile: null }] },
      { sources: [source] },
    )
    for (const open of [session(), session(), session(), session(), registry.get('netease')?.open(null)]) {
      await expect(open?.resolve(input)).rejects.toThrow('Check the connected account at the music index.')
    }
    expect(http.mock.calls.map(([url]) => url)).toEqual(Array(5).fill(`${origin}/v1/sources`))
  })

  it('returns the provider refusal and never accepts a trial or partial response [spec: music/get/kuwo-music-source]', async () => {
    const http = mockIndex(
      { sources: [{ ...source, id: 'kuwo' }] },
      Response.json({ availability: trial, error: 'private' }, { status: 409 }),
      new Response('bad', { status: 409 }),
      Response.json({ availability: trial }, { status: 502 }),
      { ...resource, preview: true },
      { ...resource, contentLength: 0 },
      { ...resource, headers: { Cookie: 'private' } },
    )
    const open = session('kuwo')
    const refusal = open.resolve(input)
    await expect(refusal).rejects.toBeInstanceOf(MusicResourceUnavailableError)
    await expect(refusal).rejects.toMatchObject({
      message: 'The music index refused this track (trial_only).',
      availability: trial,
    })
    expect(http.mock.calls[1]).toEqual(post('kuwo/resolve', input))
    await expect(open.resolve(input)).rejects.toThrow('Music index returned HTTP 409.')
    await expect(open.resolve(input)).rejects.toThrow('Music index returned HTTP 502.')
    for (let i = 0; i < 3; i++)
      await expect(open.resolve(input)).rejects.toThrow('The music index returned an invalid response.')
  })

  it('only accepts a signed ticket path at the configured origin', async () => {
    const urls = [
      'https://elsewhere.example/dl/a',
      'https://user@music.example/dl/a',
      `${origin}/dl/a?secret=x`,
      `${origin}/other/dl/a`,
      `${origin}/v1/sources`,
      `${origin}/dl/a/path`,
      `${origin}/dl/`,
      `${origin}/dl/abc%2f`,
    ]
    mockIndex({ sources: [source] }, ...urls.map((url) => ({ ...resource, url })))
    const open = session()
    for (const _url of urls)
      await expect(open.resolve(input)).rejects.toThrow('The music index returned an untrusted download link.')
  })
})
