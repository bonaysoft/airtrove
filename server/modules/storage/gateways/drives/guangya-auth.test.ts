import { input, upstream } from '@server/test-support/guangya-mobile-pan123-tianyi-fixtures'
import { describe, expect, it, vi } from 'vitest'
import { DriveError } from './client'
import { guangyaDrive, guangyaStorageGateway, guangyaUpload } from './guangya'
import { checkGuangya, refreshGuangya, startGuangya } from './guangya-auth'

const app = { clientId: 'own-app' }
const device = {
  device_code: 'server-only',
  verification_uri_complete: 'https://account.guangyapan.com/verify?user_code=123',
  expires_in: 180,
  interval: 3,
}
const tokens = { access_token: 'drive-access', refresh_token: 'renew', expires_in: 3600 }
const denied = new DriveError('authorization')

async function start(request: typeof fetch) {
  const result = await startGuangya(app, request)
  if (!('state' in result)) throw new Error('Expected QR authorization')
  return result
}

// [spec: cloud-drives/device]
describe('Guangya device authorization', () => {
  it('keeps the device code on the server and rotates the refresh token for the same client and device', async () => {
    const { context, calls } = upstream(
      '',
      device,
      Response.json({ error: 'authorization_pending', error_code: 4050 }, { status: 400 }),
      { error: 'slow_down' },
      tokens,
      { ...tokens, refresh_token: 'rotated' },
      { ...tokens, refresh_token: undefined },
    )
    const request = context.fetch
    const { state, ...publicFields } = await start(request)
    expect(publicFields).toEqual({ qrText: device.verification_uri_complete, interval: 6, expiresIn: 180 })
    expect(JSON.stringify(state)).not.toMatch(/unused|private/u)
    expect(calls[0].url.href).toBe('https://account.guangyapan.com/v1/auth/device/code')
    expect(JSON.parse(calls[0].body)).toEqual({ client_id: app.clientId, scope: 'user' })
    const check = () => checkGuangya(state, request)
    expect(await check()).toBe('waiting')
    expect(await check()).toBe('waiting')
    const before = Date.now()
    const result = await check()
    if (typeof result === 'string' || !result.refreshToken) throw new Error('Missing grant')
    expect(result.expiresAt).toBeGreaterThanOrEqual(before + 3600000)
    expect(result.accessToken).toBe(tokens.access_token)
    expect(JSON.parse(calls[3].body)).toEqual({
      client_id: app.clientId,
      device_code: device.device_code,
      grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
    })
    const next = await refreshGuangya(result.refreshToken, request)
    const final = await refreshGuangya(next.refreshToken!, request)
    expect(final.refreshToken).toBe(next.refreshToken)
    expect(JSON.parse(calls[4].body)).toEqual({
      client_id: app.clientId,
      grant_type: 'refresh_token',
      refresh_token: 'renew',
    })
    expect(JSON.parse(calls[5].body).refresh_token).toBe('rotated')
    const id = calls[0].headers.get('X-Device-Id')
    expect(id).toMatch(/^[a-f0-9]{32}$/u)
    for (const call of calls) {
      expect(call.method).toBe('POST')
      expect(call.redirect).toBe('manual')
      expect(call.headers.get('X-Client-Id')).toBe(app.clientId)
      expect(call.headers.get('X-Device-Id')).toBe(id)
      if (call !== calls[0]) expect(call.url.href).toBe('https://account.guangyapan.com/v1/auth/token')
    }
    const drive = upstream(
      result.accessToken,
      { code: 0, data: { list: [], total: 0 } },
      { code: 156, data: { taskId: 'small' } },
      { code: 0, data: { fileId: '42' } },
    )
    await guangyaDrive(drive.context).list('root', null)
    await guangyaUpload(drive.context).start(input)
    for (const call of drive.calls) expect(call.headers.get('Authorization')).toBe('Bearer drive-access')
  })

  it('stops at challenges, redirects, refusals and malformed responses without exposing upstream details', async () => {
    for (const answer of [
      new Response('private', { status: 302 }),
      'private',
      { ...tokens, error: 'access_denied' },
      { ...tokens, error_code: 4052 },
      { ...tokens, captcha_url: 'private' },
      { ...tokens, access_token: 'bad token' },
      Response.json(tokens, { status: 400 }),
    ]) {
      const { context, calls } = upstream('', device, answer)
      const { state } = await start(context.fetch)
      await expect(checkGuangya(state, context.fetch)).rejects.toThrow(denied)
      expect(calls).toHaveLength(2)
    }
    for (const url of [
      'http://guangyapan.com',
      'https://evilguangyapan.com',
      'https://user@guangyapan.com',
      'private',
    ]) {
      await expect(start(upstream('', { ...device, verification_uri_complete: url }).context.fetch)).rejects.toThrow(
        denied,
      )
    }
    await expect(start(upstream('', new Error('private')).context.fetch)).rejects.toThrow(new DriveError('unavailable'))
  })

  it('rejects missing client IDs and expired or invalid state before sending anything', async () => {
    const { context, calls } = upstream('', device)
    const { state } = await start(context.fetch)
    await expect(startGuangya({ clientId: '' }, context.fetch)).rejects.toThrow(denied)
    await expect(refreshGuangya('private', context.fetch)).rejects.toThrow(denied)
    await expect(checkGuangya({ ...Object(state), deadline: 1 }, context.fetch)).rejects.toThrow(denied)
    await expect(
      checkGuangya(state, upstream('', { ...tokens, refresh_token: undefined }).context.fetch),
    ).rejects.toThrow(denied)
    expect(calls).toHaveLength(1)
  })
})

it('[spec: cloud-drives/device] registers the same authorization for storage operations and credential rotation', async () => {
  const { context } = upstream('', device, tokens, { ...tokens, access_token: 'second' })
  vi.stubGlobal('fetch', context.fetch)
  try {
    const auth = guangyaStorageGateway.deviceAuth!
    const client = { kind: 'guangya' as const, ...app }
    const scan = await auth.start(client)
    const grant = await auth.check(client, scan.state)
    if (typeof grant === 'string' || !grant.refreshToken) throw new Error('Missing grant')
    expect(await auth.refresh(client, grant.refreshToken)).toMatchObject({ accessToken: 'second' })
  } finally {
    vi.unstubAllGlobals()
  }
})
it('[spec: cloud-drives/device] refuses redirects and reports transient errors without disclosing the client', async () => {
  for (const [status, reason] of [
    [302, 'authorization'],
    [429, 'unavailable'],
    [500, 'unavailable'],
  ] as const) {
    await expect(start(upstream('', new Response(null, { status })).context.fetch)).rejects.toMatchObject({ reason })
  }
})
