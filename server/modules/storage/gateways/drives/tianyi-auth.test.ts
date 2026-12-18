import { createHmac } from 'node:crypto'
import { expect, it } from 'vitest'
import { tianyiMiniProgram } from './tianyi-auth'

const app = { clientId: 'AB001234', clientSecret: 'private-key' }
const pairing = '2f416ace-11f4-4806-b94a-53a5cc1551d0'
const session = { openId: 'account', h5appSession: 'private/session+=' }
const tokens = { accessToken: 'access', refreshToken: 'renew', expiresIn: Date.now() + 3600000 }
function fixture(...results: unknown[]) {
  const calls: Request[] = []
  const client = tianyiMiniProgram(app, async (input, init) => {
    calls.push(new Request(input, init))
    const data = results.shift()
    return data instanceof Response ? data : Response.json({ code: 0, data })
  })
  return { calls, client }
}
// [spec: cloud-drives/device]
it('signs the raw Tianyi app fields, uses the official endpoints and keeps the session out of the drive grant', async () => {
  const mpCode = 'data:image/png;base64,YWJj'
  const { calls, client } = fixture({ mpCode }, session, tokens)
  expect(await client.createCode(pairing)).toBe(mpCode)
  expect(await client.exchange('single/use+=')).toEqual({
    openId: 'account',
    accessToken: 'access',
    refreshToken: 'renew',
    expiresAt: tokens.expiresIn,
  })
  expect(calls).toHaveLength(3)
  for (const [index, method, path, field, value] of [
    [0, 'POST', 'server/api/open/createMPCode', 'startUrl', `index.html?deviceId=${pairing}`],
    [1, 'POST', 'auth/api/open/code2Session', 'h5appCode', 'single/use+='],
    [2, 'GET', 'auth/api/open/getECloudToken', 'h5appSession', session.h5appSession],
  ] as const) {
    const req = calls[index]
    const url = new URL(req.url)
    expect(url.origin + url.pathname).toBe(`https://miniapp.cloud.189.cn/platform/${path}`)
    expect(req.method).toBe(method)
    expect(req.redirect).toBe('manual')
    const params = new URLSearchParams({ [field]: value }).toString()
    expect(await req.text()).toBe(method === 'POST' ? params : '')
    expect(url.search).toBe(method === 'GET' ? `?${params}` : '')
    expect(req.headers.get('X-H5App-ID')).toBe(app.clientId)
    const time = req.headers.get('X-H5App-Timestamp')
    expect(time).toMatch(/^\d{13}$/)
    const text = `X-H5App-ID=${app.clientId}&X-H5App-Timestamp=${time}&${field}=${value}`
    expect(req.headers.get('X-H5App-Signature')).toBe(
      createHmac('sha1', app.clientSecret).update(text).digest('hex').toUpperCase(),
    )
  }
})
it('rejects malformed codes, untrusted QR data, denied logins and expired Tianyi tokens', async () => {
  const { client, calls } = fixture(
    { mpCode: 'https://example.com' },
    Response.json({ code: 1, msg: 'private' }),
    {},
    session,
    { ...tokens, expiresIn: 1 },
    session,
    Response.redirect('https://example.com'),
  )
  await expect(client.createCode('invalid')).rejects.toMatchObject({ reason: 'invalid' })
  await expect(client.exchange('')).rejects.toMatchObject({ reason: 'authorization' })
  expect(calls).toHaveLength(0)
  await expect(client.createCode(pairing)).rejects.toMatchObject({ reason: 'invalid' })
  for (let i = 0; i < 4; i++) await expect(client.exchange('login')).rejects.toMatchObject({ reason: 'authorization' })
  expect(calls).toHaveLength(7)
})
