import { afterEach, describe, expect, it, vi } from 'vitest'
import { kuwoMusicPlatform } from './kuwo'
import {
  musicWebAudio,
  musicWebAudioUrl,
  musicWebJson,
  musicWebPlatform,
  webMusicUnavailable,
} from './music-web-platform'

const KUWO_ACCOUNT = {
  accountId: '42',
  name: 'Kuwo listener',
  cookies: { userid: '42', websid: 'fake-session' },
  expiresAt: null,
}
const QR = '<img src="/connect/qrcode/fake-music-qr">'
const CONFIRMED = "window.wx_errcode=405;window.wx_code='fake-code';"

afterEach(() => vi.unstubAllGlobals())

describe('Kuwo [spec: music/get/kuwo-music-source]', () => {
  it('uses HTTPS on the callback chain and keeps the account session bound to Kuwo', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>()
    fetch
      .mockResolvedValueOnce(new Response(QR))
      .mockResolvedValueOnce(new Response(CONFIRMED))
      .mockResolvedValueOnce(
        new Response(null, {
          status: 302,
          headers: {
            Location: 'http://i.kuwo.cn/US_NEW/kuwo/login_by_weixin_web?code=fake-code',
            'Set-Cookie': 'JSESSIONID=temporary; Path=/; Secure',
          },
        }),
      )
      .mockResolvedValueOnce(
        new Response(null, {
          headers: [
            ['Set-Cookie', 'userid=42; Domain=.kuwo.cn; Path=/; Secure'],
            ['Set-Cookie', 'websid=fake-session; Domain=.kuwo.cn; Path=/; Secure'],
            ['Set-Cookie', 'username=42; Domain=.kuwo.cn; Path=/; Secure'],
            ['Set-Cookie', 'uname3=Kuwo%20listener; Domain=.kuwo.cn; Path=/; Secure'],
            ['Set-Cookie', 'pic3=https%3A%2F%2Fthirdwx.qlogo.cn%2Ftest%2F132; Domain=.kuwo.cn; Path=/; Secure'],
          ],
        }),
      )
    vi.stubGlobal('fetch', fetch)
    const auth = kuwoMusicPlatform.accountAuth
    const result = await auth?.start({ method: 'qr', input: {} })
    if (result?.status !== 'pending') throw new Error('Expected a pending sign-in.')
    await expect(auth?.continue(result.state, { action: 'poll', input: {} })).resolves.toEqual({
      status: 'connected',
      credentials: { ...KUWO_ACCOUNT, cookies: { ...KUWO_ACCOUNT.cookies, username: '42' } },
      account: {
        externalAccountId: '42',
        displayName: 'Kuwo listener',
        avatarUrl: 'https://thirdwx.qlogo.cn/test/132',
      },
    })
    expect(String(fetch.mock.calls[3]?.[0])).toBe('https://i.kuwo.cn/US_NEW/kuwo/login_by_weixin_web?code=fake-code')
    expect(new Headers(fetch.mock.calls[3]?.[1]?.headers).get('cookie')).toBe('JSESSIONID=temporary')
  })

  it('accepts full MP3 audio but skips a shorter file at the same bitrate', async () => {
    const id = '32482746'
    const media = 'https://kw-er.kuwo.cn/fake-path.mp3'
    const frames = new Uint8Array(16384)
    const header = [0xff, 0xfb, 0x90, 0x64]
    frames.set(header)
    frames.set(header, 417)
    const fetch = vi.fn<typeof globalThis.fetch>()
    for (const length of [3_236_945, 800_000]) {
      fetch
        .mockResolvedValueOnce(Response.json({ code: 200, data: { rid: Number(id), duration: 202 } }))
        .mockResolvedValueOnce(Response.json({ code: 200, success: true, data: { url: media } }))
        .mockResolvedValueOnce(
          new Response(frames, {
            status: 206,
            headers: { 'Content-Range': `bytes 0-16383/${length}`, 'Content-Type': 'audio/mpeg' },
          }),
        )
    }
    vi.stubGlobal('fetch', fetch)
    const session = kuwoMusicPlatform.open(KUWO_ACCOUNT)
    const input = { trackId: id, quality: 'standard' } as const
    await expect(session.resolve(input)).resolves.toMatchObject({
      url: media,
      contentLength: 3_236_945,
      extension: 'mp3',
    })
    await expect(session.resolve(input)).rejects.toMatchObject({ availability: { reason: 'trial_only' } })
    for (const i of [0, 2, 3, 5]) expect(new Headers(fetch.mock.calls[i]?.[1]?.headers).get('cookie')).toBeNull()
    expect(new Headers(fetch.mock.calls[1]?.[1]?.headers).get('cookie')).toContain('websid=fake-session')
  })
})

describe('Music source web sessions', () => {
  const origin = 'https://music.example.test'
  const request = new URL('https://api.music.example.test/song')

  it.each([
    [401, 'authentication_required'],
    [403, 'risk_control'],
    [429, 'rate_limited'],
    [502, 'provider_error'],
  ])('classifies HTTP %s without reading the error body as music data', async (status, reason) => {
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof globalThis.fetch>().mockResolvedValue(new Response('provider error', { status })),
    )
    await expect(musicWebJson(request, 'Example', origin)).rejects.toMatchObject({
      availability: { reason, providerCode: String(status) },
    })
    await expect(musicWebAudio(request, 'Example', origin, () => true)).rejects.toMatchObject({
      availability: { reason, providerCode: String(status) },
    })
  })

  it('reports network failures and rejects malformed JSON and non-audio responses', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>()
    fetch
      .mockRejectedValueOnce(new TypeError('network'))
      .mockResolvedValueOnce(new Response('<html>'))
      .mockRejectedValueOnce(new TypeError('network'))
      .mockResolvedValueOnce(new Response('x', { headers: { 'Content-Type': 'text/html', 'Content-Length': '1' } }))
    vi.stubGlobal('fetch', fetch)
    await expect(musicWebJson(request, 'Example', origin)).rejects.toMatchObject({
      availability: { reason: 'provider_error' },
    })
    await expect(musicWebJson(request, 'Example', origin)).rejects.toMatchObject({
      availability: { reason: 'malformed_response' },
    })
    await expect(musicWebAudio(request, 'Example', origin, () => true)).rejects.toMatchObject({
      availability: { reason: 'provider_error' },
    })
    await expect(musicWebAudio(request, 'Example', origin, () => true)).rejects.toMatchObject({
      availability: { reason: 'malformed_response' },
    })
    expect(musicWebAudioUrl('not a URL', ['example.test'])).toBeNull()
    expect(musicWebAudioUrl('https://example.test.other.test/song.mp3', ['example.test'])).toBeNull()
  })

  it('checks the source account and records availability per song without trying unconfigured profiles', async () => {
    const resolveFull = vi.fn(async (_account: unknown, trackId: string) => {
      if (trackId !== 'song-1') throw webMusicUnavailable('provider_unavailable', 'Not served.')
      return {
        url: 'https://cdn.example.test/song.mp3',
        headers: {},
        quality: 'standard' as const,
        extension: 'mp3',
        contentType: 'audio/mpeg',
        contentLength: 1,
      }
    })
    const auth = { modes: ['qr' as const], start: vi.fn(), continue: vi.fn() }
    const platform = musicWebPlatform('example', 'Example', auth, resolveFull)
    const expired = platform.open({ ...KUWO_ACCOUNT, expiresAt: 1 })
    await expect(expired.account()).resolves.toBeNull()
    await expect(expired.checkTrackAvailability(['song-1'])).resolves.toMatchObject({
      interrupted: { reason: 'authentication_required' },
    })
    expect(resolveFull).not.toHaveBeenCalled()
    const session = platform.open(KUWO_ACCOUNT)
    expect(await session.account()).toMatchObject({ externalAccountId: '42' })
    expect(await session.findProfile('42')).toEqual([])
    expect(await session.listPlaylists('42')).toEqual([])
    expect(await session.listTracks('42')).toEqual([])
    expect(await session.getReleases(['42'])).toEqual([])
    await expect(session.resolve({ trackId: 'song-1', quality: 'lossless' })).rejects.toMatchObject({
      availability: { reason: 'provider_unavailable' },
    })
    const checked = await session.checkTrackAvailability(['song-1', 'song-1', 'unknown'])
    expect(checked.interrupted).toBeNull()
    expect(checked.results.size).toBe(2)
    expect(checked.results.get('song-1')?.status).toBe('available')
    expect(checked.results.get('unknown')?.reason).toBe('provider_unavailable')
    expect(resolveFull).toHaveBeenCalledTimes(2)
  })
})
