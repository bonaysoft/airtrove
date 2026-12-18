import { z } from 'zod'
import { DriveError } from './client'
import { bearer, read } from './guangya-mobile-pan123-tianyi'

const client = z.object({
  clientId: z.string().regex(/^[\w.-]{1,256}$/u),
  deviceId: z.string().regex(/^[a-f0-9]{32}$/u),
})
const opaque = z
  .string()
  .min(1)
  .max(8192)
  .regex(/^[!-~]+$/u)
const challenge = client.extend({ deviceCode: opaque, deadline: z.int().positive() })
const renewal = client.extend({ token: opaque })
const seconds = z.coerce.number().int().positive().max(31_536_000)
const device = z.object({
  device_code: opaque,
  expires_in: seconds,
  interval: seconds,
  verification_uri_complete: z.string().optional(),
  short_uri_complete: z.string().optional(),
})
const tokens = z.object({ access_token: opaque, refresh_token: opaque.optional(), expires_in: seconds })
const envelope = z.object({
  error: z.string().optional(),
  error_code: z.number().optional(),
  captcha_url: z.never().optional(),
  review_url: z.never().optional(),
  captcha_token: z.never().optional(),
})

async function post(
  request: typeof fetch,
  app: z.infer<typeof client>,
  path: 'device/code' | 'token',
  body: Record<string, string>,
  polling = false,
) {
  let response: Response
  try {
    response = await request(`https://account.guangyapan.com/v1/auth/${path}`, {
      method: 'POST',
      redirect: 'manual',
      signal: AbortSignal.timeout(30_000),
      headers: {
        'Content-Type': 'application/json',
        'X-Client-Id': app.clientId,
        'X-Device-Id': app.deviceId,
        'X-Protocol-Version': '301',
      },
      body: JSON.stringify({ client_id: app.clientId, ...body }),
    })
  } catch {
    throw new DriveError('unavailable')
  }
  if (response.status >= 500 || response.status === 429) throw new DriveError('unavailable')
  if (!response.ok && !(polling && response.status === 400)) throw new DriveError('authorization')
  const data = await response.json().catch(() => null)
  const result = read(envelope, data, 'authorization')
  if (polling && (result.error === 'authorization_pending' || result.error === 'slow_down')) return null
  if (!response.ok || result.error || result.error_code) throw new DriveError('authorization')
  return data
}

function grant({ clientId, deviceId }: z.infer<typeof client>, data: unknown, previous?: string) {
  const result = read(tokens, data, 'authorization')
  const token = result.refresh_token ?? previous
  if (!token) throw new DriveError('authorization')
  const credential = bearer(result.access_token).slice(7)
  return {
    accessToken: credential,
    expiresAt: Date.now() + result.expires_in * 1000,
    refreshToken: JSON.stringify({ clientId, deviceId, token }),
  }
}

export async function startGuangya(input: { clientId: string }, request: typeof fetch) {
  const app = read(
    client,
    { clientId: input.clientId, deviceId: crypto.randomUUID().replaceAll('-', '') },
    'authorization',
  )
  const result = read(device, await post(request, app, 'device/code', { scope: 'user' }), 'authorization')
  const qrText = result.verification_uri_complete || result.short_uri_complete
  if (!qrText || !URL.canParse(qrText)) throw new DriveError('authorization')
  const url = new URL(qrText)
  if (
    url.protocol !== 'https:' ||
    url.username ||
    url.password ||
    url.port ||
    !/(^|\.)guangyapan\.com$/u.test(url.hostname)
  ) {
    throw new DriveError('authorization')
  }
  return {
    state: { ...app, deviceCode: result.device_code, deadline: Date.now() + result.expires_in * 1000 },
    expiresIn: result.expires_in,
    interval: 2 * result.interval,
    qrText,
  }
}

export async function checkGuangya(state: unknown, request: typeof fetch) {
  const app = read(challenge, state, 'authorization')
  if (app.deadline <= Date.now()) throw new DriveError('authorization')
  const data = await post(
    request,
    app,
    'token',
    {
      grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
      device_code: app.deviceCode,
    },
    true,
  )
  return data === null ? ('waiting' as const) : grant(app, data)
}

export async function refreshGuangya(refreshToken: string, request: typeof fetch) {
  let value: unknown
  try {
    value = JSON.parse(refreshToken)
  } catch {
    throw new DriveError('authorization')
  }
  const app = read(renewal, value, 'authorization')
  const data = await post(request, app, 'token', { grant_type: 'refresh_token', refresh_token: app.token })
  return grant(app, data, app.token)
}
