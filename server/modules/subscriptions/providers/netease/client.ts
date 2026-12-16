import { encryptEapi, encryptWeapi, randomHex } from './crypto'

const NETEASE_BASE = 'https://music.163.com'
const NETEASE_INTERFACE_BASE = 'https://interface.music.163.com'
const APP_VERSION = '3.1.17.204416'

export async function weapiRequest<T>(path: string, data: Record<string, unknown>): Promise<T> {
  const payload = await encryptWeapi({ ...data, csrf_token: '' })
  const response = await fetch(`${NETEASE_BASE}${path}`, {
    method: 'POST',
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/x-www-form-urlencoded',
      Referer: NETEASE_BASE,
      'User-Agent': 'Mozilla/5.0 Airtrove/0.0.1',
    },
    body: new URLSearchParams(payload),
  })
  if (!response.ok) throw new Error(`Netease request failed: ${response.status}`)
  return (await response.json()) as T
}

export async function eapiRequest<T>(path: string, data: Record<string, unknown>): Promise<T> {
  const header: Record<string, string> = {
    osver: 'Microsoft-Windows-10-Professional-build-19045-64bit',
    deviceId: randomHex(26).toUpperCase(),
    os: 'pc',
    appver: APP_VERSION,
    versioncode: '140',
    mobilename: '',
    buildver: String(Math.floor(Date.now() / 1000)),
    resolution: '1920x1080',
    __csrf: '',
    channel: 'netease',
    requestId: `${Date.now()}_${String(Math.floor(Math.random() * 1000)).padStart(4, '0')}`,
  }
  const cookies = [
    `NMTID=${randomHex(16)}`,
    ...Object.entries(header).map(([name, value]) => `${encodeURIComponent(name)}=${encodeURIComponent(value)}`),
  ]
  const response = await fetch(`${NETEASE_INTERFACE_BASE}/eapi/${path.slice('/api/'.length)}`, {
    method: 'POST',
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/x-www-form-urlencoded',
      Cookie: cookies.join('; '),
      'User-Agent': 'NeteaseMusic 9.0.90/5038 (iPhone; iOS 16.2; zh_CN)',
    },
    body: new URLSearchParams({ params: encryptEapi(path, { ...data, e_r: false, header }) }),
  })
  if (!response.ok) throw new Error(`Netease request failed: ${response.status}`)
  return (await response.json()) as T
}

export function neteaseError(prefix: string, response: { code?: number; message?: string }): string {
  return `${prefix} (code ${response.code ?? 'unknown'}${response.message ? `: ${response.message}` : ''}).`
}
