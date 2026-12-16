import { afterEach, describe, expect, it, vi } from 'vitest'
import { parseMusicProxy } from '../../../domain/music-proxy'
import { MusicProxyError, proxyFetch } from '../proxy-fetch'
import { qqMusicPlatform } from '.'

vi.mock('../proxy-fetch', async (original) => ({
  ...(await original<typeof import('../proxy-fetch')>()),
  proxyFetch: vi.fn(),
}))

const SONG_MID = '000vEqEm3Jy8Ot'
const MEDIA_MID = '003iXply4YrS4W'
const CDN = 'https://ws.stream.qqmusic.qq.com/'
const QR_ID = 'qq-music-fake-qr-id'
const ACCOUNT = { musicId: '1234', musicKey: 'W_X_test', expiresAt: null }
const FILE = `M500${MEDIA_MID}.mp3`

const rpc = (data: unknown, code = 0) => Response.json({ code: 0, req: { code, data } })
const details = {
  track_info: { mid: SONG_MID, file: { media_mid: MEDIA_MID, size_128mp3: 100_000, size_320mp3: 0, size_flac: 0 } },
}
const cdn = { sip: ['http://aqqmusic.tc.qq.com/', CDN] }
const playback = {
  midurlinfo: [{ songmid: SONG_MID, result: 0, purl: `${FILE}?vkey=fake`, pneed: 0, pneedbuy: 0 }],
}

afterEach(() => vi.unstubAllGlobals())

describe('QQ Music [spec: music/get/qq-music-source]', () => {
  it('only exchanges the QR session for QQ Music credentials when the account approves it', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>()
    fetch
      .mockResolvedValueOnce(new Response(`<img src="/connect/qrcode/${QR_ID}">`))
      .mockResolvedValueOnce(new Response('window.wx_errcode=404;'))
      .mockResolvedValueOnce(new Response("window.wx_errcode=405;window.wx_code='fake-code';"))
      .mockResolvedValueOnce(rpc({ musicid: 1234, musickey: ACCOUNT.musicKey }))
      .mockResolvedValueOnce(rpc({ info: { nick: 'Listener', logo: 'https://pic6.y.qq.com/qqmusic/avatar/test/140' } }))
    vi.stubGlobal('fetch', fetch)
    const auth = qqMusicPlatform.accountAuth
    if (!auth) throw new Error('QQ Music does not have account sign-in.')
    const started = await auth.start({ method: 'qr', input: {} })
    expect(started).toMatchObject({
      status: 'pending',
      challenge: { type: 'qr', format: 'image', progress: 'waiting_scan' },
    })
    if (started.status !== 'pending') throw new Error('Expected a QR challenge.')
    const scanned = await auth.continue(started.state, { action: 'poll', input: {} })
    expect(scanned).toMatchObject({ status: 'pending', challenge: { progress: 'waiting_confirmation' } })
    expect(fetch).toHaveBeenCalledTimes(2)
    await expect(auth.continue(started.state, { action: 'poll', input: {} })).resolves.toEqual({
      status: 'connected',
      account: {
        externalAccountId: '1234',
        displayName: 'Listener',
        avatarUrl: 'https://pic6.y.qq.com/qqmusic/avatar/test/140',
      },
      credentials: ACCOUNT,
    })
    const options = fetch.mock.calls[3]?.[1]
    expect(JSON.parse(String(options?.body))).toMatchObject({
      req: { module: 'music.login.LoginServer', method: 'Login', param: { code: 'fake-code' } },
    })
    expect(new Headers(options?.headers).get('cookie')).toBeNull()
  })

  it('reports an expired or rejected session without treating the account as anonymous', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(rpc({}, 1000))
    vi.stubGlobal('fetch', fetch)
    expect(await qqMusicPlatform.open({ ...ACCOUNT, expiresAt: 1 }).account()).toBeNull()
    expect(fetch).not.toHaveBeenCalled()
    expect(await qqMusicPlatform.open(ACCOUNT).account()).toBeNull()
    expect((await qqMusicPlatform.open(null).checkTrackAvailability([SONG_MID])).interrupted).toMatchObject({
      reason: 'authentication_required',
    })
  })

  it('keeps the account usable when the avatar is outside the service CDN', async () => {
    vi.stubGlobal(
      'fetch',
      vi
        .fn<typeof globalThis.fetch>()
        .mockResolvedValue(rpc({ info: { nick: 'Listener', logo: 'https://pic6.y.qq.com.other.test/avatar' } })),
    )
    await expect(qqMusicPlatform.open(ACCOUNT).account()).resolves.toEqual({
      externalAccountId: ACCOUNT.musicId,
      displayName: 'Listener',
      avatarUrl: null,
    })
  })

  it.each([
    ['web login JSON', rpc({ str_musicid: '1234', musicid: 0, music_key: ACCOUNT.musicKey, keyExpiresIn: '0' })],
    [
      'web login cookies',
      Response.json(
        { code: 0, req: { code: 0, data: {} } },
        {
          headers: [
            ['Set-Cookie', 'qqmusic_uin=o001234; Domain=.qq.com; Path=/; Secure'],
            ['Set-Cookie', 'qm_keyst=W_X_test; Domain=.qq.com; Path=/; Secure; HttpOnly'],
          ],
        },
      ),
    ],
  ])('connects an approved QR login using credentials from %s', async (_format, response) => {
    const fetch = vi.fn<typeof globalThis.fetch>()
    fetch
      .mockResolvedValueOnce(new Response(`<img src="/connect/qrcode/${QR_ID}">`))
      .mockResolvedValueOnce(new Response("window.wx_errcode=405;window.wx_code='fake-code';"))
      .mockResolvedValueOnce(response)
      .mockResolvedValueOnce(rpc({ info: { nick: 'Listener' } }))
    vi.stubGlobal('fetch', fetch)
    const auth = qqMusicPlatform.accountAuth
    if (!auth) throw new Error('QQ Music does not have account sign-in.')
    const started = await auth.start({ method: 'qr', input: {} })
    if (started.status !== 'pending') throw new Error('Expected a QR challenge.')
    await expect(auth.continue(started.state, { action: 'poll', input: {} })).resolves.toMatchObject({
      status: 'connected',
      credentials: ACCOUNT,
    })
    const request = fetch.mock.calls[2]?.[1]
    expect(new Headers(request?.headers).get('Content-Type')).toBe('application/x-www-form-urlencoded')
    expect(JSON.parse(String(request?.body))).toMatchObject({
      comm: { tmeAppID: 'qqmusic', tmeLoginType: '1', platform: 'yqq', g_tk: 5381 },
    })
  })

  it('ends the confirmed login attempt if QQ Music sends no usable credentials', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>()
    fetch
      .mockResolvedValueOnce(new Response(`<img src="/connect/qrcode/${QR_ID}">`))
      .mockResolvedValueOnce(new Response("window.wx_errcode=405;window.wx_code='fake-code';"))
      .mockResolvedValueOnce(rpc({ musicid: 0, musickey: '' }))
    vi.stubGlobal('fetch', fetch)
    const auth = qqMusicPlatform.accountAuth
    if (!auth) throw new Error('QQ Music does not have account sign-in.')
    const started = await auth.start({ method: 'qr', input: {} })
    if (started.status !== 'pending') throw new Error('Expected a QR challenge.')
    await expect(auth.continue(started.state, { action: 'poll', input: {} })).resolves.toEqual({ status: 'failed' })
    expect(fetch).toHaveBeenCalledTimes(3)
  })

  it('resolves the complete file for the confirmed MID and sends no session credentials to the CDN', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>()
    fetch
      .mockResolvedValueOnce(rpc(details))
      .mockResolvedValueOnce(rpc(playback))
      .mockResolvedValueOnce(rpc(cdn))
      .mockResolvedValueOnce(
        new Response('x', {
          status: 206,
          headers: { 'Content-Range': 'bytes 0-0/100000', 'Content-Type': 'audio/mpeg' },
        }),
      )
    vi.stubGlobal('fetch', fetch)
    const session = qqMusicPlatform.open(ACCOUNT)

    await expect(session.resolve({ trackId: SONG_MID, quality: 'standard' })).resolves.toEqual({
      url: `${CDN}${FILE}?vkey=fake`,
      headers: {},
      quality: 'standard',
      extension: 'mp3',
      contentType: 'audio/mpeg',
      contentLength: 100_000,
    })
    const vkey = fetch.mock.calls[1]?.[1]
    const vkeyBody = JSON.parse(String(vkey?.body))
    expect(vkeyBody).toMatchObject({
      comm: { ct: 11, qq: ACCOUNT.musicId, authst: ACCOUNT.musicKey, tmeLoginType: 1 },
      req: { module: 'music.vkey.GetVkey', param: { songmid: [SONG_MID], filename: [FILE], uin: ACCOUNT.musicId } },
    })
    expect(vkeyBody.req.param).not.toHaveProperty('platform')
    expect(new Headers(vkey?.headers).get('cookie')).toContain(`uin=${ACCOUNT.musicId};`)
    expect(new Headers(fetch.mock.calls[2]?.[1]?.headers).get('cookie')).toBeNull()
    expect(new Headers(fetch.mock.calls[3]?.[1]?.headers).get('cookie')).toBeNull()
  })

  it('asks QQ Music through the proxy set on the source and fetches the song file directly', async () => {
    const proxied = vi.fn<typeof globalThis.fetch>()
    proxied.mockResolvedValueOnce(rpc(details)).mockResolvedValueOnce(rpc(playback)).mockResolvedValueOnce(rpc(cdn))
    vi.mocked(proxyFetch).mockReturnValue(proxied)
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValue(new Response('x', { status: 206, headers: { 'Content-Range': 'bytes 0-0/100000' } }))
    vi.stubGlobal('fetch', fetch)
    const proxy = parseMusicProxy('socks5://203.0.113.9:1080')

    await expect(
      qqMusicPlatform.open(ACCOUNT, { proxy }).resolve({ trackId: SONG_MID, quality: 'standard' }),
    ).resolves.toMatchObject({ url: `${CDN}${FILE}?vkey=fake` })
    expect(proxyFetch).toHaveBeenCalledWith(proxy)
    expect(proxied.mock.calls.map(([url]) => url)).toEqual([
      'https://u.y.qq.com/cgi-bin/musicu.fcg',
      'https://u.y.qq.com/cgi-bin/musicu.fcg',
      'https://u.y.qq.com/cgi-bin/musicu.fcg',
    ])
    expect(fetch).toHaveBeenCalledExactlyOnceWith(new URL(`${CDN}${FILE}?vkey=fake`), expect.anything())

    proxied.mockRejectedValueOnce(new MusicProxyError('The proxy refused the user name or password.'))
    await expect(qqMusicPlatform.open(ACCOUNT, { proxy }).account()).rejects.toThrow(
      'QQ Music did not answer through the proxy. The proxy refused the user name or password.',
    )
  })

  it('refuses a preview and a file with fewer bytes than the full song', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>()
    fetch
      .mockResolvedValueOnce(rpc(details))
      .mockResolvedValueOnce(rpc({ ...playback, midurlinfo: [{ ...playback.midurlinfo[0], pneed: 1 }] }))
      .mockResolvedValueOnce(rpc(details))
      .mockResolvedValueOnce(rpc(playback))
      .mockResolvedValueOnce(rpc(cdn))
      .mockResolvedValueOnce(new Response('x', { status: 206, headers: { 'Content-Range': 'bytes 0-0/1000' } }))
    vi.stubGlobal('fetch', fetch)
    const session = qqMusicPlatform.open(ACCOUNT)
    const track = { trackId: SONG_MID, quality: 'standard' as const }
    await expect(session.resolve(track)).rejects.toMatchObject({ availability: { reason: 'trial_only' } })
    await expect(session.resolve(track)).rejects.toMatchObject({ availability: { reason: 'trial_only' } })
  })

  it('refuses a URL that points to a different file or a host outside the QQ Music CDN', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>()
    fetch
      .mockResolvedValueOnce(rpc(details))
      .mockResolvedValueOnce(
        rpc({ ...playback, midurlinfo: [{ ...playback.midurlinfo[0], purl: 'other.mp3?vkey=fake' }] }),
      )
      .mockResolvedValueOnce(rpc(cdn))
      .mockResolvedValueOnce(rpc(details))
      .mockResolvedValueOnce(rpc(playback))
      .mockResolvedValueOnce(rpc({ sip: ['https://other.test/'] }))
      .mockResolvedValueOnce(rpc(details))
      .mockResolvedValueOnce(rpc(playback))
      .mockResolvedValueOnce(rpc({}))
    vi.stubGlobal('fetch', fetch)
    const session = qqMusicPlatform.open(ACCOUNT)
    const track = { trackId: SONG_MID, quality: 'standard' as const }
    for (const _ of [1, 2, 3]) {
      await expect(session.resolve(track)).rejects.toMatchObject({ availability: { reason: 'malformed_response' } })
    }
    expect(fetch).toHaveBeenCalledTimes(9)
  })

  it('checks song availability by MID and excludes profiles and playlists', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>()
    fetch
      .mockResolvedValueOnce(rpc(details))
      .mockResolvedValueOnce(rpc(playback))
      .mockResolvedValueOnce(rpc(cdn))
      .mockResolvedValueOnce(
        new Response('x', {
          status: 206,
          headers: { 'Content-Range': 'bytes 0-0/100000', 'Content-Type': 'audio/mpeg' },
        }),
      )
    vi.stubGlobal('fetch', fetch)
    const session = qqMusicPlatform.open(ACCOUNT)
    expect(await session.findProfile('1234')).toEqual([])
    expect(await session.listPlaylists('1234')).toEqual([])
    expect(await session.listTracks('1234')).toEqual([])
    expect(await session.getReleases(['1234'])).toEqual([])
    const checked = await session.checkTrackAvailability([SONG_MID, SONG_MID, 'missing'])
    expect(checked.interrupted).toBeNull()
    expect(checked.results.get(SONG_MID)?.status).toBe('available')
    expect(checked.results.get('missing')?.reason).toBe('provider_unavailable')
    expect(fetch).toHaveBeenCalledTimes(4)
  })

  it('refuses missing quality, wrong track facts and an empty authorized URL', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>()
    fetch
      .mockResolvedValueOnce(rpc({ track_info: { ...details.track_info, mid: MEDIA_MID } }))
      .mockResolvedValueOnce(rpc(details))
      .mockResolvedValueOnce(rpc(details))
      .mockResolvedValueOnce(rpc({ ...playback, midurlinfo: [{ ...playback.midurlinfo[0], purl: '' }] }))
    vi.stubGlobal('fetch', fetch)
    const session = qqMusicPlatform.open(ACCOUNT)
    await expect(session.resolve({ trackId: SONG_MID, quality: 'standard' })).rejects.toMatchObject({
      availability: { reason: 'malformed_response' },
    })
    await expect(session.resolve({ trackId: SONG_MID, quality: 'hires' })).rejects.toMatchObject({
      availability: { reason: 'provider_unavailable' },
    })
    await expect(session.resolve({ trackId: SONG_MID, quality: 'standard' })).rejects.toMatchObject({
      availability: { reason: 'provider_unavailable' },
    })
  })
})

describe('QQ Music refusals [spec: music/get/qq-music-source]', () => {
  it.each([
    ['a paid song', { pay_play: 1, pay_month: 1 }, 'membership_required', 'membership'],
    ['a free song', { pay_play: 0, pay_month: 0 }, 'region_restricted', 'region'],
  ])('records why QQ Music answers 104003 to the signed-in account for %s', async (_case, pay, reason, refusal) => {
    const fetch = vi.fn<typeof globalThis.fetch>()
    fetch
      .mockResolvedValueOnce(rpc({ track_info: { ...details.track_info, pay } }))
      .mockResolvedValueOnce(
        rpc({ ...playback, uin: '', midurlinfo: [{ ...playback.midurlinfo[0], result: 104003, purl: '' }] }),
      )
    vi.stubGlobal('fetch', fetch)
    await expect(
      qqMusicPlatform.open(ACCOUNT).resolve({ trackId: SONG_MID, quality: 'standard' }),
    ).rejects.toMatchObject({
      availability: {
        status: 'unavailable',
        reason,
        providerCode: '104003',
        providerDetails: { paid: pay.pay_play === 1, accountRefusal: refusal },
      },
    })
  })

  it('asks for the account to sign in again when QQ Music rejects its session for playback', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(rpc(details)).mockResolvedValueOnce(rpc({}, 1000)),
    )
    await expect(
      qqMusicPlatform.open(ACCOUNT).resolve({ trackId: SONG_MID, quality: 'standard' }),
    ).rejects.toMatchObject({ availability: { reason: 'authentication_required', providerCode: '1000' } })
  })
})
