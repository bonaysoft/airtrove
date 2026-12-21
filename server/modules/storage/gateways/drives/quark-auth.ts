import { createHash } from 'node:crypto'
import { z } from 'zod'
import type { DriveDeviceAuth, DriveDeviceClient } from '../../ports'
import { DriveError } from './client'
import {
  checked,
  downloadUrl,
  driveJson,
  nonempty,
  parseJson,
  requestDrive,
  sizeBytes,
  upstreamDetail,
} from './drive-request'
import { driveCall } from './tree'

const id = z.string().regex(/^[\w.-]+$/)
const token = z.string().regex(/^[\w.~+/-]+=*$/)
const app = z.object({ clientId: id, clientSecret: nonempty })
export const quarkAgentId = 'airtrove'
const device = z.object({ deviceId: id })
const userId = z.union([id, sizeBytes.transform(String)])
const grant = device.extend({ userId: id, accessToken: token, refreshToken: token, expiresAt: z.int().positive() })
const relaySession = z.object({ source: z.literal('openlist'), userId: id, accessToken: token })
const relayGrant = relaySession.extend({ refreshToken: token, expiresAt: z.int().positive() })
export const quarkSession = z.union([
  app.extend(relaySession.shape),
  app.extend(device.shape).extend({ userId: id, accessToken: token }),
])
type Client = z.infer<typeof app> & { deviceId?: string; accessToken?: string }
export function signature(client: Client, method: string, path: string, time: number) {
  return createHash('sha256').update(`${method}&${path}&${time}&${client.clientSecret}`).digest('hex')
}
export async function quarkRequest(
  request: typeof fetch,
  client: Client,
  path: string,
  body?: Record<string, unknown>,
  query: Record<string, string> = {},
  time = Date.now(),
) {
  const url = new URL(path, 'https://open-api-drive.quark.cn')
  url.search = new URLSearchParams({ ...query, req_id: crypto.randomUUID() }).toString()
  if (client.accessToken && client.deviceId && !path.endsWith('/get_download_url'))
    url.searchParams.set('device_id', client.deviceId)
  if (client.accessToken) url.searchParams.set('access_token', client.accessToken)
  const method = body ? 'POST' : 'GET'
  const reply = await requestDrive(request, url, {
    method,
    headers: {
      'Content-Type': 'application/json',
      'x-pan-client-id': client.clientId,
      'x-pan-tm': String(time),
      'x-pan-token': signature(client, method, path, time),
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(path.startsWith('/agent/') || path === '/open/v1/user/info' ? 10000 : 25000),
  })
  const raw = await driveJson(reply)
  const result = checked(z.object({ status: z.int(), errno: z.int().optional(), data: z.unknown().optional() }), raw)
  if (result.errno || result.status) {
    if ([10001, 11001, 14001, 31001].includes(result.errno ?? 0)) throw new DriveError('authorization')
    throw new DriveError('rejected', upstreamDetail(raw))
  }
  return result.data
}
function credentials(client: DriveDeviceClient, saved: z.infer<typeof grant> | z.infer<typeof relayGrant>) {
  const { refreshToken, expiresAt, ...session } = saved
  return {
    accessToken: JSON.stringify({ ...checked(app, client), ...session }),
    refreshToken: JSON.stringify({ ...session, refreshToken, expiresAt }),
    expiresAt,
  }
}
async function issued(
  client: DriveDeviceClient,
  previous: z.infer<typeof device> & Partial<z.infer<typeof grant>>,
  raw: unknown,
) {
  const data = checked(
    z.object({
      device_id: id.optional(),
      user_id: userId.optional(),
      access_token: token,
      refresh_token: token.optional(),
      access_token_expires_at: sizeBytes.optional(),
      expires_in: sizeBytes.optional(),
    }),
    raw,
    'authorization',
  )
  if (previous.userId && data.user_id && previous.userId !== data.user_id) throw new DriveError('authorization')
  const expiresAt = data.access_token_expires_at ?? (data.expires_in ? Date.now() + 1000 * data.expires_in : 0)
  if (!Number.isSafeInteger(expiresAt) || expiresAt <= Date.now()) throw new DriveError('authorization')
  const saved = checked(
    grant,
    {
      ...previous,
      deviceId: data.device_id ?? previous.deviceId,
      userId: data.user_id ?? previous.userId,
      accessToken: data.access_token,
      refreshToken: data.refresh_token ?? previous.refreshToken,
      expiresAt,
    },
    'authorization',
  )
  const account = checked(
    z.object({ user_id: userId }),
    await quarkRequest(
      fetch,
      {
        ...checked(app, client),
        deviceId: saved.deviceId,
        accessToken: saved.accessToken,
      },
      '/open/v1/user/info',
    ),
    'authorization',
  )
  if (account.user_id !== saved.userId) throw new DriveError('authorization')
  return credentials(client, saved)
}
async function verifyRelay(client: DriveDeviceClient, accessToken: string, refreshToken: string, expected?: string) {
  const account = checked(
    z.object({ user_id: userId }),
    await quarkRequest(
      fetch,
      { ...checked(app, client, 'authorization'), accessToken: checked(token, accessToken, 'authorization') },
      '/open/v1/user/info',
    ),
    'authorization',
  )
  if (expected && account.user_id !== expected) throw new DriveError('conflict')
  return credentials(client, {
    source: 'openlist',
    userId: account.user_id,
    accessToken,
    refreshToken: checked(token, refreshToken, 'authorization'),
    expiresAt: Date.now() + 600000,
  })
}
async function refreshRelay(client: DriveDeviceClient, saved: z.infer<typeof relayGrant>) {
  if (saved.expiresAt > Date.now() + 60000) return credentials(client, saved)
  try {
    return await verifyRelay(client, saved.accessToken, saved.refreshToken, saved.userId)
  } catch (error) {
    if (!(error instanceof DriveError) || error.reason !== 'authorization') throw error
  }
  const url = downloadUrl('https://api.oplist.org/quarkyun/renewapi', ['oplist.org'])
  url.search = new URLSearchParams({
    driver_txt: 'quarkyun_oa',
    server_use: 'true',
    refresh_ui: saved.refreshToken,
  }).toString()
  const response = await requestDrive(
    fetch,
    url,
    {
      method: 'GET',
      headers: { Accept: 'application/json', 'Cache-Control': 'no-store' },
      signal: AbortSignal.timeout(8000),
    },
    'authorization',
  )
  const pair = checked(
    z.object({ access_token: token, refresh_token: token }),
    await driveJson(response),
    'authorization',
  )
  return verifyRelay(client, pair.access_token, pair.refresh_token, saved.userId)
}
export const quarkAuth: DriveDeviceAuth = {
  importTokens: (client, accessToken, refreshToken) => driveCall(() => verifyRelay(client, accessToken, refreshToken)),
  start: (client) =>
    driveCall(async () => {
      const clientDeviceId = crypto.randomUUID()
      const data = checked(
        z.object({ authorize_page_url: nonempty, page_code: nonempty, device_id: id.optional() }),
        await quarkRequest(fetch, checked(app, client, 'authorization'), '/agent/v1/get_authorize_page_url', {
          client_device_id: clientDeviceId,
          device_name: 'Airtrove',
          agent_id: quarkAgentId,
          client_id: client.clientId,
          is_cloud_agent: 'true',
          is_unsure_agent: 'false',
          work_dir: '/',
        }),
      )
      const url = downloadUrl(data.authorize_page_url, ['pan.quark.cn'])
      url.searchParams.set('client_id', client.clientId)
      url.searchParams.set('scope', 'clouddrive.base clouddrive.netdisk')
      url.searchParams.set('redirect_uri', '')
      if (data.device_id && !url.searchParams.has('device_id')) url.searchParams.set('device_id', data.device_id)
      url.searchParams.set('client_device_id', clientDeviceId)
      url.searchParams.set('device_name', 'Airtrove')
      url.searchParams.set('agent_id', quarkAgentId)
      return {
        state: { clientDeviceId, deviceCode: data.page_code, deviceId: data.device_id },
        verificationUrl: url.href,
        interval: 3,
        expiresIn: 300,
      }
    }),
  check: (client, state) =>
    driveCall(async () => {
      const current = { ...checked(app, client), deviceId: state.deviceId }
      const data = checked(
        z.object({ status: z.string(), agent_auth_code: z.string().nullish() }),
        await quarkRequest(fetch, current, '/agent/v1/oauth/get_aac_by_pagecode', undefined, {
          page_code: state.deviceCode,
        }),
      )
      if (['expired', 'denied', 'cancelled'].includes(data.status)) throw new DriveError('authorization')
      if (data.status !== 'success') return 'waiting' as const
      if (!data.agent_auth_code) throw new DriveError('invalid')
      const raw = await quarkRequest(fetch, current, '/agent/v1/oauth/agent_auth_code', undefined, {
        agent_auth_code: data.agent_auth_code,
        client_device_id: checked(id, state.clientDeviceId),
        device_name: 'Airtrove',
        agent_id: quarkAgentId,
        work_dir: '/',
      })
      return issued(client, { deviceId: state.deviceId ?? '' }, raw)
    }),
  refresh: (client, refreshToken) =>
    driveCall(async () => {
      const previous = checked(z.union([relayGrant, grant]), parseJson(refreshToken, 'authorization'), 'authorization')
      if ('source' in previous) return refreshRelay(client, previous)
      if (previous.expiresAt > Date.now() + 300000) return credentials(client, previous)
      const raw = await quarkRequest(
        fetch,
        { ...checked(app, client), deviceId: previous.deviceId },
        '/agent/v1/oauth/access_token/rotate',
        { refresh_token: previous.refreshToken, device_id: previous.deviceId },
      )
      return issued(client, previous, raw)
    }),
}
