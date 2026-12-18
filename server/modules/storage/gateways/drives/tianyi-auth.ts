import { createHmac } from 'node:crypto'
import { z } from 'zod'
import { DriveError } from './client'
import { checked, driveJson, requestDrive } from './drive-request'
import { driveCall } from './tree'

const app = z.object({ clientId: z.string().regex(/^[A-Za-z0-9]{8}$/), clientSecret: z.string().min(1) })
const opaque = z.string().regex(/^[!-~]{1,255}$/)
const envelope = z.object({ code: z.literal(0), data: z.unknown() })
const session = z.object({ openId: opaque, h5appSession: opaque })
const grant = z.object({ accessToken: opaque, refreshToken: opaque, expiresIn: z.int().positive() })
const base = 'https://miniapp.cloud.189.cn/platform/'

export function tianyiMiniProgram(application: z.infer<typeof app>, request: typeof fetch) {
  const { clientId, clientSecret } = checked(app, application, 'authorization')
  async function call(path: string, method: 'GET' | 'POST', fields: Record<string, string>) {
    const url = new URL(path, base)
    const headers = { 'X-H5App-ID': clientId, 'X-H5App-Timestamp': String(Date.now()) }
    const text = Object.entries({ ...headers, ...fields })
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([key, value]) => `${key}=${value}`)
      .join('&')
    const signature = createHmac('sha1', clientSecret).update(text).digest('hex').toUpperCase()
    const params = new URLSearchParams(fields)
    if (method === 'GET') url.search = params.toString()
    const response = await requestDrive(
      request,
      url,
      {
        method,
        headers: {
          ...headers,
          'X-H5App-Signature': signature,
          'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
        },
        body: method === 'POST' ? params : undefined,
        signal: AbortSignal.timeout(10000),
      },
      'authorization',
    )
    return checked(envelope, await driveJson(response), 'authorization').data
  }
  return {
    createCode(pairingId: string) {
      return driveCall(async () => {
        const startUrl = `index.html?deviceId=${checked(z.uuid(), pairingId)}`
        const result = await call('server/api/open/createMPCode', 'POST', { startUrl })
        return checked(
          z.object({
            mpCode: z
              .string()
              .max(102400)
              .regex(/^data:image\/png;base64,[A-Za-z0-9+/]+=*$/),
          }),
          result,
        ).mpCode
      })
    },
    exchange(code: string) {
      return driveCall(async () => {
        const login = await call('auth/api/open/code2Session', 'POST', {
          h5appCode: checked(opaque, code, 'authorization'),
        })
        const { openId, h5appSession } = checked(session, login, 'authorization')
        const result = await call('auth/api/open/getECloudToken', 'GET', { h5appSession })
        const { accessToken, refreshToken, expiresIn } = checked(grant, result, 'authorization')
        if (expiresIn <= Date.now()) throw new DriveError('authorization')
        return { openId, accessToken, refreshToken, expiresAt: expiresIn }
      })
    },
  }
}
