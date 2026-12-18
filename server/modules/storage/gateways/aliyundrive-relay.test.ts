import { ALIYUNDRIVE_RELAY, createFakeAliyunDrive } from '@server/test-support/fake-aliyundrive'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AliyunDriveOAuthError } from '../ports'
import { createAliyunDriveRelay } from './aliyundrive-relay'

function relayOver(fake: ReturnType<typeof createFakeAliyunDrive>) {
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const response = await fake.handle(new Request(input, init))
    return response ?? new Response(null, { status: 404 })
  })
  return { relay: createAliyunDriveRelay(fetchMock as typeof fetch, () => 1_000_000), fetchMock }
}

async function scannedSignIn(fake: ReturnType<typeof createFakeAliyunDrive>) {
  const { relay } = relayOver(fake)
  const { sid } = await relay.startScan(ALIYUNDRIVE_RELAY)
  fake.scan(sid, 'LoginSuccess')
  return { relay, signIn: await relay.redeemScan({ relay: ALIYUNDRIVE_RELAY, sid }) }
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('Aliyun Drive online API', () => {
  it('shows a code from the online API and follows its scan on Aliyun Drive', async () => {
    const fake = createFakeAliyunDrive()
    const { relay } = relayOver(fake)
    const started = await relay.startScan(`${ALIYUNDRIVE_RELAY}/`)
    expect(started).toEqual({ qrCodeUrl: `https://openapi.alipan.com/oauth/qrcode/${started.sid}`, sid: started.sid })

    await expect(relay.scanStatus(started.sid)).resolves.toBe('waiting')
    fake.scan(started.sid, 'ScanSuccess')
    await expect(relay.scanStatus(started.sid)).resolves.toBe('scanned')
    fake.scan(started.sid, 'QRCodeExpired')
    await expect(relay.scanStatus(started.sid)).resolves.toBe('expired')
    await expect(relay.scanStatus('unknown')).rejects.toThrow(AliyunDriveOAuthError)
  })

  it('redeems a confirmed scan through the online API and names the account', async () => {
    const { signIn } = await scannedSignIn(createFakeAliyunDrive())
    expect(signIn).toMatchObject({ account: 'Owner', expiresAt: 1_000_000 + 7_200_000 })
    expect(signIn.refreshToken).not.toBe('')
  })

  it('refuses to redeem a scan that was not confirmed', async () => {
    const fake = createFakeAliyunDrive()
    const { relay } = relayOver(fake)
    const { sid } = await relay.startScan(ALIYUNDRIVE_RELAY)
    await expect(relay.redeemScan({ relay: ALIYUNDRIVE_RELAY, sid })).rejects.toThrow('Login failed:WaitLogin')
  })

  it('renews through the online API, reading the lifetime from the access token', async () => {
    const fake = createFakeAliyunDrive()
    const { relay, signIn } = await scannedSignIn(fake)
    const renewed = await relay.refresh({ relay: ALIYUNDRIVE_RELAY, refreshToken: signIn.refreshToken })
    expect(renewed.refreshToken).not.toBe(signIn.refreshToken)
    expect(renewed.expiresAt).toBeGreaterThan(Date.now())
    expect(fake.spentRefreshTokens).toEqual([signIn.refreshToken])
    await expect(relay.refresh({ relay: ALIYUNDRIVE_RELAY, refreshToken: signIn.refreshToken })).rejects.toThrow(
      'refresh token is invalid',
    )
  })

  it('refuses a renewal that hands back another account or no lifetime', async () => {
    const answer = (body: Record<string, unknown>) =>
      createAliyunDriveRelay((async () => Response.json(body)) as typeof fetch).refresh({
        relay: ALIYUNDRIVE_RELAY,
        refreshToken: `h.${btoa(JSON.stringify({ sub: 'user-1' }))}.s`,
      })
    const token = (claims: Record<string, unknown>) => `h.${btoa(JSON.stringify(claims))}.s`

    await expect(
      answer({ access_token: token({ exp: 9_999_999_999 }), refresh_token: token({ sub: 'user-2' }) }),
    ).rejects.toThrow('another account')
    await expect(answer({ access_token: 'opaque', refresh_token: token({ sub: 'user-1' }) })).rejects.toThrow(
      'without the lifetime',
    )
    await expect(answer({ text: 'upstream down' })).rejects.toThrow('without a sign-in: upstream down')
  })

  it('reports an online API that refuses or answers without a code', async () => {
    const answering = (response: Response) =>
      createAliyunDriveRelay((async () => response) as typeof fetch).startScan(ALIYUNDRIVE_RELAY)
    await expect(answering(Response.json({ text: '传入参数缺少' }, { status: 500 }))).rejects.toThrow(
      'refused the request (HTTP 500): 传入参数缺少',
    )
    await expect(answering(Response.json({ text: '' }))).rejects.toThrow('without a code to scan')
  })

  it('reports an online API or Aliyun Drive that cannot be reached as a refusal it can show', async () => {
    const unreachable = createAliyunDriveRelay((async () => {
      throw new TypeError('Network connection lost')
    }) as typeof fetch)
    await expect(unreachable.startScan(ALIYUNDRIVE_RELAY)).rejects.toThrow(
      new AliyunDriveOAuthError(`Could not reach ${ALIYUNDRIVE_RELAY}: Network connection lost`),
    )
    await expect(unreachable.scanStatus('sid-1')).rejects.toBeInstanceOf(AliyunDriveOAuthError)
    await expect(unreachable.refresh({ relay: ALIYUNDRIVE_RELAY, refreshToken: 'r' })).rejects.toBeInstanceOf(
      AliyunDriveOAuthError,
    )
  })

  it('calls the global fetch when none is given', async () => {
    const fetchMock = vi.fn(async () => Response.json({ text: 'https://openapi.alipan.com/oauth/qrcode/s', sid: 's' }))
    vi.stubGlobal('fetch', fetchMock)
    await expect(createAliyunDriveRelay().startScan(ALIYUNDRIVE_RELAY)).resolves.toMatchObject({ sid: 's' })
  })
})
