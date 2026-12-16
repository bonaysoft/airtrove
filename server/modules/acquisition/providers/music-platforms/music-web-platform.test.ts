import { afterEach, describe, expect, it, vi } from 'vitest'
import { kugouMusicPlatform } from './kugou'
import { kuwoMusicPlatform } from './kuwo'
import { musicWebAudio, musicWebAudioUrl, musicWebJson } from './music-web-platform'

const HASH = '504E63835485A037AB1DAB6558FA0CB7'
const KUGOU_ACCOUNT = {
  accountId: '42',
  name: 'Kugou listener',
  cookies: { KuGoo: 'KugooID=42&t=fake-session' },
  expiresAt: null,
}
const KUWO_ACCOUNT = {
  accountId: '42',
  name: 'Kuwo listener',
  cookies: { userid: '42', websid: 'fake-session' },
  expiresAt: null,
}
const QR = '<img src="/connect/qrcode/fake-music-qr">'
const CONFIRMED = "window.wx_errcode=405;window.wx_code='fake-code';"

afterEach(() => vi.unstubAllGlobals())

describe('Kugou [spec: music/get/kugou-music-source]', () => {
  it('rejects an authorization link aimed at a callback outside Kugou', async () => {
    const authorize = new URL('https://open.weixin.qq.com/connect/qrconnect')
    authorize.searchParams.set('redirect_uri', 'https://other.test/wechat_callback')
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValue(new Response(null, { status: 302, headers: { Location: authorize.href } }))
    vi.stubGlobal('fetch', fetch)
    await expect(kugouMusicPlatform.accountAuth?.start({ method: 'qr', input: {} })).rejects.toThrow(
      'Kugou returned an unexpected sign-in callback.',
    )
    expect(fetch).toHaveBeenCalledTimes(1)
  })

  it('starts the official WeChat flow and carries the session returned by the HTTPS callback', async () => {
    const authorize = new URL('https://open.weixin.qq.com/connect/qrconnect')
    authorize.searchParams.set('redirect_uri', 'http://openplat-user.kugou.com/wechat_callback?args=fake-args')
    const fetch = vi.fn<typeof globalThis.fetch>()
    fetch
      .mockResolvedValueOnce(new Response(null, { status: 302, headers: { Location: authorize.href } }))
      .mockResolvedValueOnce(new Response(QR))
      .mockResolvedValueOnce(new Response(CONFIRMED))
      .mockResolvedValueOnce(
        new Response(null, {
          headers: {
            'Set-Cookie':
              'KuGoo=KugooID=42&t=fake-session&NickName=%u97F3%u4E50%20listener&Pic=20261215test.jpg; Domain=.kugou.com; Path=/; Secure',
          },
        }),
      )
    vi.stubGlobal('fetch', fetch)
    const auth = kugouMusicPlatform.accountAuth
    const result = await auth?.start({ method: 'qr', input: {} })
    expect(result).toMatchObject({ status: 'pending', challenge: { format: 'image' } })
    if (result?.status !== 'pending') throw new Error('Expected a pending sign-in.')
    const request = new URL(String(fetch.mock.calls[1]?.[0]))
    expect(request.searchParams.get('redirect_uri')).toBe(
      'https://openplat-user.kugou.com/wechat_callback?args=fake-args',
    )
    await expect(auth?.continue(result.state, { action: 'poll', input: {} })).resolves.toMatchObject({
      status: 'connected',
      account: {
        externalAccountId: '42',
        displayName: '音乐 listener',
        avatarUrl: 'https://imgessl.kugou.com/kugouicon/165/20261215/20261215test.jpg',
      },
    })
    expect(new URL(String(fetch.mock.calls[3]?.[0])).searchParams.get('code')).toBe('fake-code')
  })

  it('reads the nickname and avatar from a saved Kugou session', async () => {
    const cookies = {
      KuGoo: 'KugooID=42&t=fake-session&NickName=%u0034%u0032&Pic=http%3A%2F%2Fimge.kugou.com%2Fkugouicon%2Ftest.jpg',
    }
    await expect(
      kugouMusicPlatform.open({ ...KUGOU_ACCOUNT, name: '%u0034%u0032', cookies }).account(),
    ).resolves.toEqual({
      externalAccountId: '42',
      displayName: '42',
      avatarUrl: 'https://imge.kugou.com/kugouicon/test.jpg',
    })
  })

  it.each([
    'callback',
    'completion page',
    'neither',
  ] as const)('checks the session at the HTTPS login completion page when credentials come from %s', async (cookieSource) => {
    const callback = 'https://openplat-user.kugou.com/wechat_callback?args=fake-args'
    const authorize = new URL('https://open.weixin.qq.com/connect/qrconnect')
    authorize.searchParams.set('redirect_uri', callback)
    const session = { 'Set-Cookie': 'KuGoo=KugooID=42&t=fake-session; Domain=.kugou.com; Path=/; Secure' }
    const fetch = vi.fn<typeof globalThis.fetch>()
    fetch
      .mockResolvedValueOnce(new Response(null, { status: 302, headers: { Location: authorize.href } }))
      .mockResolvedValueOnce(new Response(QR))
      .mockResolvedValueOnce(new Response(CONFIRMED))
      .mockResolvedValueOnce(
        new Response(null, {
          status: 302,
          headers: {
            Location: 'http://cross.kugou.com/callmsg/?errcode=0',
            ...(cookieSource === 'callback' ? session : {}),
          },
        }),
      )
      .mockResolvedValueOnce(
        new Response('<script>self.close()</script>', { headers: cookieSource === 'completion page' ? session : {} }),
      )
    vi.stubGlobal('fetch', fetch)
    const auth = kugouMusicPlatform.accountAuth
    const started = await auth?.start({ method: 'qr', input: {} })
    if (started?.status !== 'pending') throw new Error('Expected a pending sign-in.')

    const result = await auth?.continue(started.state, { action: 'poll', input: {} })
    expect(result).toMatchObject(
      cookieSource === 'neither'
        ? { status: 'failed' }
        : {
            status: 'connected',
            account: { externalAccountId: '42' },
            credentials: { cookies: { KuGoo: 'KugooID=42&t=fake-session' } },
          },
    )
    expect(String(fetch.mock.calls[4]?.[0])).toBe('https://cross.kugou.com/callmsg/?errcode=0')
  })

  it.each([
    'https://cross.kugou.com/other/',
    'https://other.test/callmsg/',
  ])('ends the sign-in without following an unexpected destination %s', async (location) => {
    const authorize = new URL('https://open.weixin.qq.com/connect/qrconnect')
    authorize.searchParams.set('redirect_uri', 'https://openplat-user.kugou.com/wechat_callback')
    const fetch = vi.fn<typeof globalThis.fetch>()
    fetch
      .mockResolvedValueOnce(new Response(null, { status: 302, headers: { Location: authorize.href } }))
      .mockResolvedValueOnce(new Response(QR))
      .mockResolvedValueOnce(new Response(CONFIRMED))
      .mockResolvedValueOnce(new Response(null, { status: 302, headers: { Location: location } }))
    vi.stubGlobal('fetch', fetch)
    const auth = kugouMusicPlatform.accountAuth
    const started = await auth?.start({ method: 'qr', input: {} })
    if (started?.status !== 'pending') throw new Error('Expected a pending sign-in.')

    await expect(auth?.continue(started.state, { action: 'poll', input: {} })).resolves.toEqual({ status: 'failed' })
    expect(fetch).toHaveBeenCalledTimes(4)
  })

  it('uses the account only to resolve the confirmed file hash and checks the returned size on the CDN', async () => {
    const media = 'https://webfs.yun.kugou.com/fake-path.mp3'
    const fetch = vi.fn<typeof globalThis.fetch>()
    fetch
      .mockResolvedValueOnce(
        Response.json({
          status: 1,
          data: { hash: HASH.toLowerCase(), play_url: media, filesize: 4_704_000, timelength: 294_000 },
        }),
      )
      .mockResolvedValueOnce(
        new Response('x', {
          status: 206,
          headers: { 'Content-Range': 'bytes 0-0/4704000', 'Content-Type': 'audio/mpeg' },
        }),
      )
    vi.stubGlobal('fetch', fetch)
    const session = kugouMusicPlatform.open(KUGOU_ACCOUNT)
    await expect(session.resolve({ trackId: HASH, quality: 'standard', durationMs: 294_100 })).resolves.toMatchObject({
      url: media,
      contentLength: 4_704_000,
      extension: 'mp3',
    })
    const asked = new URL(String(fetch.mock.calls[0]?.[0])).searchParams
    expect(asked.get('hash')).toBe(HASH)
    expect(asked.get('mid')).toMatch(/^[0-9a-f]{32}$/)
    expect(asked.get('dfid')).toBe('-')
    expect(asked.get('appid')).toBe('1014')
    expect(asked.get('platid')).toBe('4')
    expect(new Headers(fetch.mock.calls[0]?.[1]?.headers).get('cookie')).toContain('fake-session')
    expect(new Headers(fetch.mock.calls[1]?.[1]?.headers).get('cookie')).toBeNull()
  })

  it('sends the same device id for a session and another for another sign-in', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () => Response.json({ status: 0, err_code: 20010, data: [] }))
    vi.stubGlobal('fetch', fetch)
    const sessions = [
      KUGOU_ACCOUNT,
      KUGOU_ACCOUNT,
      { ...KUGOU_ACCOUNT, cookies: { KuGoo: 'KugooID=42&t=other-session' } },
    ]
    for (const account of sessions) {
      await expect(
        kugouMusicPlatform.open(account).resolve({ trackId: HASH, quality: 'standard' }),
      ).rejects.toMatchObject({ availability: { status: 'unknown', reason: 'provider_error', providerCode: '20010' } })
    }
    const mids = fetch.mock.calls.map(([url]) => new URL(String(url)).searchParams.get('mid'))
    expect(mids[0]).toBe(mids[1])
    expect(mids[2]).not.toBe(mids[0])
  })

  it('reports a song held for a human check as risk control, naming the check', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof globalThis.fetch>(async () =>
        Response.json({ status: 0, err_code: 30020, data: { 'SSA-CODE': 'event', 'SSA-HMID': 'mid', privilege: 0 } }),
      ),
    )
    const session = kugouMusicPlatform.open(KUGOU_ACCOUNT)
    await expect(session.checkTrackAvailability([HASH])).resolves.toMatchObject({
      interrupted: {
        reason: 'risk_control',
        providerCode: '30020',
        message: expect.stringContaining('human verification'),
      },
    })
  })

  it('returns upstream refusals and previews as unavailable', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>()
    fetch.mockResolvedValueOnce(Response.json({ status: 0, err_code: 30020, data: [] })).mockResolvedValueOnce(
      Response.json({
        status: 1,
        data: {
          hash: HASH,
          play_url: 'https://webfs.yun.kugou.com/preview.mp3',
          filesize: 468_000,
          timelength: 294_000,
          is_free_part: 1,
        },
      }),
    )
    vi.stubGlobal('fetch', fetch)
    const session = kugouMusicPlatform.open(KUGOU_ACCOUNT)
    await expect(session.checkTrackAvailability([HASH])).resolves.toMatchObject({
      interrupted: { reason: 'risk_control' },
    })
    await expect(session.resolve({ trackId: HASH, quality: 'standard' })).rejects.toMatchObject({
      availability: { reason: 'trial_only' },
    })
    expect(fetch).toHaveBeenCalledTimes(2)
  })

  it('rejects an unmarked preview whose duration differs from the recording', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(
      Response.json({
        status: 1,
        data: {
          hash: HASH,
          play_url: 'https://webfs.yun.kugou.com/preview.mp3',
          filesize: 480_000,
          timelength: 30_000,
        },
      }),
    )
    vi.stubGlobal('fetch', fetch)
    const session = kugouMusicPlatform.open(KUGOU_ACCOUNT)
    await expect(session.resolve({ trackId: HASH, quality: 'standard', durationMs: 294_000 })).rejects.toMatchObject({
      availability: { reason: 'trial_only' },
    })
    expect(fetch).toHaveBeenCalledTimes(1)
  })
})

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
  const origin = 'https://www.kugou.com'
  const request = new URL('https://wwwapi.kugou.com/yy/index.php')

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
    await expect(musicWebJson(request, 'Kugou', origin)).rejects.toMatchObject({
      availability: { reason, providerCode: String(status) },
    })
    await expect(musicWebAudio(request, 'Kugou', origin, () => true)).rejects.toMatchObject({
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
    await expect(musicWebJson(request, 'Kugou', origin)).rejects.toMatchObject({
      availability: { reason: 'provider_error' },
    })
    await expect(musicWebJson(request, 'Kugou', origin)).rejects.toMatchObject({
      availability: { reason: 'malformed_response' },
    })
    await expect(musicWebAudio(request, 'Kugou', origin, () => true)).rejects.toMatchObject({
      availability: { reason: 'provider_error' },
    })
    await expect(musicWebAudio(request, 'Kugou', origin, () => true)).rejects.toMatchObject({
      availability: { reason: 'malformed_response' },
    })
    expect(musicWebAudioUrl('not a URL', ['kugou.com'])).toBeNull()
    expect(musicWebAudioUrl('https://kugou.com.other.test/song.mp3', ['kugou.com'])).toBeNull()
  })

  it('checks the source account and records availability per song without trying unconfigured profiles', async () => {
    const media = 'https://webfs.yun.kugou.com/song.mp3'
    const fetch = vi.fn<typeof globalThis.fetch>()
    fetch
      .mockResolvedValueOnce(
        Response.json({
          status: 1,
          data: { hash: HASH, play_url: media, filesize: 4_704_000, timelength: 294_000, is_free_part: 0 },
        }),
      )
      .mockResolvedValueOnce(
        new Response('x', {
          status: 206,
          headers: { 'Content-Range': 'bytes 0-0/4704000', 'Content-Type': 'audio/mpeg' },
        }),
      )
    vi.stubGlobal('fetch', fetch)
    const expired = kugouMusicPlatform.open({ ...KUGOU_ACCOUNT, expiresAt: 1 })
    await expect(expired.account()).resolves.toBeNull()
    await expect(expired.checkTrackAvailability([HASH])).resolves.toMatchObject({
      interrupted: { reason: 'authentication_required' },
    })
    expect(fetch).not.toHaveBeenCalled()
    const session = kugouMusicPlatform.open(KUGOU_ACCOUNT)
    expect(await session.account()).toMatchObject({ externalAccountId: '42' })
    expect(await session.findProfile('42')).toEqual([])
    expect(await session.listPlaylists('42')).toEqual([])
    expect(await session.listTracks('42')).toEqual([])
    expect(await session.getReleases(['42'])).toEqual([])
    await expect(session.resolve({ trackId: HASH, quality: 'lossless' })).rejects.toMatchObject({
      availability: { reason: 'provider_unavailable' },
    })
    const checked = await session.checkTrackAvailability([HASH, HASH, 'unknown'])
    expect(checked.interrupted).toBeNull()
    expect(checked.results.size).toBe(2)
    expect(checked.results.get(HASH)?.status).toBe('available')
    expect(checked.results.get('unknown')?.reason).toBe('provider_unavailable')
    expect(fetch).toHaveBeenCalledTimes(2)
  })
})
