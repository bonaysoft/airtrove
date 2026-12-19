import { createHash } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import { baiduAuth, drive115Auth } from './device-auth'

const baidu = { kind: 'baidu' as const, clientId: 'app', clientSecret: 'secret' }
const drive115 = { kind: '115' as const, clientId: 'app' }
const tokens = { access_token: 'access', refresh_token: 'renew', expires_in: 7200 }
const wrap = (data: unknown) => ({ state: 1, data })
const device = {
  device_code: 'device',
  user_code: '123456',
  verification_url: 'http://openapi.baidu.com/device',
  expires_in: 300,
}
function setup(...values: unknown[]) {
  const request = vi.fn(async (_url: RequestInfo | URL, _init?: RequestInit) => {
    const value = values.shift()
    return value instanceof Response ? value : Response.json(value)
  })
  const api = baiduAuth(request)
  const qrApi = drive115Auth(request)
  return {
    request,
    api,
    qrApi,
    form: (index: number) => Object.fromEntries(request.mock.calls[index][1]?.body as URLSearchParams),
  }
}

// [spec: cloud-drives/device]
describe('drive app authorization', () => {
  it('pairs a 115 device with a random verifier and exchanges only after approval', async () => {
    const { qrApi, request, form } = setup(
      wrap({ uid: 'd', time: 12, qrcode: 'qr', sign: 'signed' }),
      wrap({ status: 0 }),
      wrap({ status: 1 }),
      wrap({ status: 2 }),
      wrap(tokens),
      wrap({ ...tokens, refresh_token: undefined }),
    )
    const scan = await qrApi.start(drive115)
    expect(scan).toMatchObject({ qrText: 'qr', interval: 2, expiresIn: 180, state: { deviceCode: 'd' } })
    const verifier = scan.state.challenge?.verifier ?? ''
    expect(verifier).toHaveLength(64)
    expect(form(0)).toEqual({
      client_id: 'app',
      code_challenge_method: 'sha256',
      code_challenge: createHash('sha256').update(verifier).digest('base64'),
    })
    expect(request.mock.calls[0][0]).toBe('https://passportapi.115.com/open/authDeviceCode')
    expect(await qrApi.check(drive115, scan.state)).toBe('waiting')
    expect(request.mock.calls[1][0]).toBe('https://qrcodeapi.115.com/get/status/?uid=d&time=12&sign=signed')
    expect(await qrApi.check(drive115, scan.state)).toBe('scanned')
    const grant = await qrApi.check(drive115, scan.state)
    expect(grant).toMatchObject({ accessToken: 'access', refreshToken: 'renew' })
    expect(form(4)).toEqual({ uid: 'd', code_verifier: verifier })
    expect(request.mock.calls[4][0]).toBe('https://passportapi.115.com/open/deviceCodeToToken')
    expect(await qrApi.refresh(drive115, 'old')).toMatchObject({ refreshToken: 'old' })
    expect(request.mock.calls[5][0]).toBe('https://passportapi.115.com/open/refreshToken')
    expect(form(5)).toEqual({ refresh_token: 'old' })
    expect(request.mock.calls.map(([, init]) => init?.method)).toEqual(['POST', 'GET', 'GET', 'GET', 'POST', 'POST'])
    for (const [, init] of request.mock.calls) expect(init?.redirect).toBe('manual')
  })
  it('uses the Baidu device grant, keeps credentials out of URLs and renews the access token', async () => {
    const { api, request, form } = setup(
      { ...device, interval: 8 },
      Response.json({ error: 'authorization_pending' }, { status: 400 }),
      tokens,
      tokens,
    )
    const scan = await api.start(baidu)
    expect(scan).toEqual({
      verificationUrl: 'https://openapi.baidu.com/device',
      userCode: '123456',
      expiresIn: 300,
      interval: 8,
      state: { deviceCode: 'device' },
    })
    expect(request.mock.calls[0][0]).toBe('https://openapi.baidu.com/oauth/2.0/device/code')
    expect(form(0)).toEqual({ client_id: 'app', response_type: 'device_code', scope: 'basic,netdisk' })
    expect(await api.check(baidu, scan.state)).toBe('waiting')
    expect(await api.check(baidu, scan.state)).toMatchObject({ accessToken: 'access', refreshToken: 'renew' })
    expect(request.mock.calls[2][0]).toBe('https://openapi.baidu.com/oauth/2.0/token')
    expect(form(2)).toEqual({ client_id: 'app', client_secret: 'secret', grant_type: 'device_token', code: 'device' })
    const now = Date.now()
    const result = await api.refresh(baidu, 'previous')
    expect(result.expiresAt).toBeGreaterThanOrEqual(now + 7200000)
    expect(result.expiresAt).toBeLessThanOrEqual(Date.now() + 7200000)
    expect(form(3)).toEqual({
      client_id: 'app',
      client_secret: 'secret',
      grant_type: 'refresh_token',
      refresh_token: 'previous',
    })
  })
  it('verifies pasted Baidu OpenList tokens directly and renews through the relay only after expiry', async () => {
    const { api, request } = setup(
      { errno: 0, total: 1000, used: 100 },
      { access_token: 'relay-access-2', refresh_token: 'relay-refresh-2', expires_in: 3600 },
      { errno: -6 },
    )
    const relayClient = { kind: 'baidu' as const, clientId: 'https://api.oplist.org/' }
    const imported = await api.importTokens!(relayClient, '  relay-access-1  ', '  initial-refresh  ')
    expect(imported.accessToken).toBe('relay-access-1')
    expect(JSON.parse(imported.refreshToken)).toMatchObject({
      source: 'openlist',
      accessToken: 'relay-access-1',
      refreshToken: 'initial-refresh',
    })
    expect(imported.expiresAt).toBeGreaterThan(Date.now() + 86_400_000)
    expect(request.mock.calls[0][0]).toBe(
      'https://pan.baidu.com/api/quota?access_token=relay-access-1&checkfree=1&checkexpire=1',
    )
    const reused = await api.refresh(relayClient, imported.refreshToken)
    expect(reused).toEqual(imported)
    expect(request).toHaveBeenCalledTimes(1)
    const expiredEnvelope = JSON.stringify({
      source: 'openlist',
      accessToken: 'relay-access-1',
      refreshToken: 'initial-refresh',
      expiresAt: Date.now() - 1000,
    })
    const renewed = await api.refresh(
      { kind: 'baidu', clientId: 'https://api.oplist.org.cn/baiduyun/renewapi' },
      expiredEnvelope,
    )
    expect(renewed.accessToken).toBe('relay-access-2')
    expect(JSON.parse(renewed.refreshToken)).toMatchObject({
      source: 'openlist',
      accessToken: 'relay-access-2',
      refreshToken: 'relay-refresh-2',
    })
    expect(request.mock.calls[1][0]).toBe(
      'https://api.oplist.org.cn/baiduyun/renewapi?driver_txt=baiduyun_go&refresh_ui=initial-refresh&server_use=true',
    )
    await expect(api.importTokens!(relayClient, 'bad-access', 'initial-refresh')).rejects.toMatchObject({
      reason: 'authorization',
    })
    await expect(api.importTokens!(relayClient, '', 'initial-refresh')).rejects.toMatchObject({
      reason: 'authorization',
    })
    await expect(
      api.importTokens!({ kind: 'baidu', clientId: 'https://user:pass@api.oplist.org' }, 'at', 'tok'),
    ).rejects.toMatchObject({ reason: 'authorization' })
  })
  it('does not accept an arbitrary sign-in URL, a refused login or incomplete tokens', async () => {
    const { api, qrApi } = setup(
      { ...device, verification_url: 'https://openapi.baidu.com.fake.test/device' },
      wrap({ status: -1 }),
      new Response(null, { status: 403 }),
      { error: 'access_denied' },
      { ...tokens, refresh_token: undefined },
    )
    const state = { deviceCode: 'd' }
    await expect(api.start(baidu)).rejects.toMatchObject({ reason: 'invalid' })
    await expect(qrApi.check(drive115, state)).rejects.toMatchObject({ reason: 'invalid' })
    await expect(
      qrApi.check(drive115, { ...state, challenge: { verifier: 'v', time: 2, sign: 's' } }),
    ).rejects.toMatchObject({ reason: 'authorization' })
    await expect(api.check({ ...baidu, clientSecret: '' }, state)).rejects.toMatchObject({ reason: 'authorization' })
    for (let i = 0; i < 3; i++) await expect(api.check(baidu, state)).rejects.toMatchObject({ reason: 'authorization' })
  })
})

it('rejects malformed or unsuccessful approvals and respects provider polling delays', async () => {
  const request = vi.fn<typeof fetch>()
  vi.stubGlobal('fetch', request)
  try {
    const auth = baiduAuth()
    const qrApi = drive115Auth()
    for (const host of ['pan.baidu.com', 'openapi.baidu.cn']) {
      request.mockResolvedValueOnce(Response.json({ ...device, verification_url: `https://${host}/device?ui=web` }))
      expect(await auth.start(baidu)).toMatchObject({ interval: 5, verificationUrl: `https://${host}/device?ui=web` })
    }
    request.mockResolvedValueOnce(Response.json({ error: 'slow_down' }, { status: 400 }))
    await expect(auth.check(baidu, { deviceCode: 'device' })).resolves.toBe('waiting')
    request.mockResolvedValueOnce(new Response('not-json'))
    await expect(qrApi.refresh(drive115, 'secret')).rejects.toMatchObject({ reason: 'invalid' })
    request.mockResolvedValueOnce(new Response(null, { status: 500 }))
    await expect(auth.refresh(baidu, 'secret')).rejects.toMatchObject({ reason: 'unavailable' })
    for (const response of [
      Response.json(tokens, { status: 403 }),
      Response.json({ state: false, data: tokens }),
      Response.json({ state: 0, data: tokens }),
    ]) {
      request.mockResolvedValueOnce(response)
      await expect(qrApi.refresh(drive115, 'secret')).rejects.toMatchObject({ reason: 'authorization' })
    }
    request.mockResolvedValueOnce(Response.json(wrap(tokens), { status: 403 }))
    await expect(qrApi.refresh(drive115, 'secret')).rejects.toMatchObject({ reason: 'authorization' })
    request.mockResolvedValueOnce(Response.json(tokens))
    await auth.refresh(baidu, 'secret')
    expect(request).toHaveBeenLastCalledWith(
      'https://openapi.baidu.com/oauth/2.0/token',
      expect.objectContaining({ method: 'POST' }),
    )
  } finally {
    vi.unstubAllGlobals()
  }
})
