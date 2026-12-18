import { Buffer } from 'node:buffer'
import { randomInt } from 'node:crypto'
import { z } from 'zod'
import type { DriveDeviceAuth, DriveDeviceClient } from '../../ports'
import { DriveError } from './client'
import { parseJson, read, requestText } from './guangya-mobile-pan123-tianyi'
import { driveCall } from './tree'

const origin = 'https://miniapp.yun.139.com'
const value = z.string().regex(/^[!-~]+$/u)
const grant = z.object({ deviceId: value, token: value, expiresAt: z.int().positive() })
const app = z.object({ clientId: value, clientSecret: value })
const result = z.object({
  code: z.literal(0),
  data: z.object({ accesstoken: value, expiresIn: z.int().positive(), uuid: value.optional() }),
})
async function issue(operation: 'accessToken1' | 'refreshToken', input: object, deviceId: string) {
  const body = await requestText(fetch, `${origin}/open-mpplatform/oauth2/${operation}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
    signal: AbortSignal.timeout(30000),
  })
  const { data } = read(result, parseJson(body), 'authorization')
  if (data.uuid && 'uuid' in input && data.uuid !== input.uuid) throw new DriveError('authorization')
  return { deviceId, token: data.accesstoken, expiresAt: Date.now() + data.expiresIn * 3600000 }
}
function credentials(client: DriveDeviceClient, session: z.infer<typeof grant>) {
  const { clientId, clientSecret } = read(app, client, 'authorization')
  return {
    accessToken: JSON.stringify({ clientId, clientSecret, deviceId: session.deviceId, token: session.token }),
    refreshToken: JSON.stringify(session),
    expiresAt: session.expiresAt,
  }
}
export function mobileHeaders(credential: string) {
  const { clientId, clientSecret, token, deviceId } = read(
    app.extend({ token: value, deviceId: value }),
    parseJson(credential),
    'authorization',
  )
  return { appid: clientId, secretkey: clientSecret, accesstoken: token, deviceid: deviceId, channelid: '10002' }
}
export const mobileAuth: DriveDeviceAuth = {
  start: (client) =>
    driveCall(async () => {
      const { clientId, appKey, redirectUri } = read(
        app.extend({ appKey: value, redirectUri: z.url() }),
        client,
        'authorization',
      )
      const deviceId = crypto.randomUUID().replaceAll('-', '')
      const stamp = new Date(Date.now() + 8 * 3600000).toISOString().replace(/\D/gu, '')
      const deviceCode = Buffer.from(`${clientId}_${stamp}${String(randomInt(1000)).padStart(3, '0')}`).toString(
        'base64',
      )
      const params = new URLSearchParams({
        pageType: '0',
        deviceId,
        appId: clientId,
        appKey,
        appTitle: 'Airtrove',
        version: '1.0',
        uuid: deviceCode,
        channelId: '10002',
        redirectUrl: redirectUri,
      })
      return {
        state: { deviceCode, deviceId },
        verificationUrl: `${origin}/middle/index.html#/middlePage?${params}`,
        interval: 5,
        expiresIn: 600,
      }
    }),
  check: (client, state) =>
    driveCall(async () =>
      credentials(
        client,
        await issue('accessToken1', { uuid: state.deviceCode }, read(value, state.deviceId, 'authorization')),
      ),
    ),
  refresh: (client, refreshToken) =>
    driveCall(async () => {
      const previous = read(grant, parseJson(refreshToken), 'authorization')
      const { clientId, clientSecret } = read(app, client, 'authorization')
      if (previous.expiresAt > Date.now() + 86400000) return credentials(client, previous)
      return credentials(
        client,
        await issue(
          'refreshToken',
          { appId: clientId, appSecret: clientSecret, refreshToken: previous.token },
          previous.deviceId,
        ),
      )
    }),
}
