import { Buffer } from 'node:buffer'
import { createDecipheriv, createHash } from 'node:crypto'
import type { CookieCloudConfig, CookieCloudDriveSession, CookieCloudSessions } from '@shared/settings'
import type { CookieCloudDriveKind } from '@shared/types/storage'
import { z } from 'zod'
import { type CookieCloudClient, CookieCloudError } from '../../ports'

export interface CookieCloudPayload {
  cookie_data?: Record<string, unknown>
  local_storage_data?: Record<string, unknown>
}

const envelopeSchema = z.object({
  encrypted: z.string().min(1),
  crypto_type: z.enum(['legacy', 'aes-128-cbc-fixed']).nullish().or(z.literal('')),
})

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

const uuidPattern = /^[A-Za-z0-9._-]{1,128}$/u

export function normalizeCookieCloudEndpoint(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/u, '')
  const url = URL.parse(trimmed)
  if (!url || (url.protocol !== 'http:' && url.protocol !== 'https:') || url.username || url.password) {
    throw new CookieCloudError('config', 'CookieCloud server URL must be a valid http(s) URL without credentials.')
  }
  return trimmed
}

export function normalizeCookieCloudConfig(input: CookieCloudConfig): CookieCloudConfig {
  const endpoint = normalizeCookieCloudEndpoint(input.endpoint)
  const uuid = input.uuid.trim()
  const password = input.password.trim()
  if (!uuidPattern.test(uuid)) {
    throw new CookieCloudError('config', 'CookieCloud UUID contains invalid characters.')
  }
  if (!password) {
    throw new CookieCloudError('config', 'CookieCloud password is required.')
  }
  return { endpoint, uuid, password }
}

function deriveKey(uuid: string, password: string): Buffer {
  const digest = createHash('md5').update(`${uuid}-${password}`, 'utf8').digest('hex')
  return Buffer.from(digest.slice(0, 16), 'utf8')
}

function evpBytesToKey(password: Buffer, salt: Buffer): { key: Buffer; iv: Buffer } {
  const chunks: Buffer[] = []
  let prev: Buffer = Buffer.alloc(0)
  let total = 0
  while (total < 48) {
    prev = createHash('md5').update(prev).update(password).update(salt).digest()
    chunks.push(prev)
    total += prev.length
  }
  const derived = Buffer.concat(chunks)
  return { key: derived.subarray(0, 32), iv: derived.subarray(32, 48) }
}

export function decryptCookieCloudPayload(
  uuid: string,
  password: string,
  encrypted: string,
  cryptoType: 'legacy' | 'aes-128-cbc-fixed' = 'legacy',
): CookieCloudPayload {
  const baseKey = deriveKey(uuid, password)
  const raw = Buffer.from(encrypted.trim(), 'base64')
  if (raw.length < 16) {
    throw new CookieCloudError('decryption', 'Failed to decrypt CookieCloud data. Check your UUID and password.')
  }
  let plaintext: string
  try {
    if (cryptoType === 'aes-128-cbc-fixed') {
      const decipher = createDecipheriv('aes-128-cbc', baseKey, Buffer.alloc(16, 0))
      plaintext = Buffer.concat([decipher.update(raw), decipher.final()]).toString('utf8')
    } else {
      if (raw.subarray(0, 8).toString('ascii') !== 'Salted__' || raw.length <= 16) {
        throw new Error('Missing OpenSSL salt header')
      }
      const { key, iv } = evpBytesToKey(baseKey, raw.subarray(8, 16))
      const decipher = createDecipheriv('aes-256-cbc', key, iv)
      plaintext = Buffer.concat([decipher.update(raw.subarray(16)), decipher.final()]).toString('utf8')
    }
  } catch (error) {
    throw new CookieCloudError('decryption', 'Failed to decrypt CookieCloud data. Check your UUID and password.', {
      cause: error,
    })
  }
  let parsedJson: unknown
  try {
    parsedJson = JSON.parse(plaintext)
  } catch (error) {
    throw new CookieCloudError('decryption', 'Failed to decrypt CookieCloud data. Check your UUID and password.', {
      cause: error,
    })
  }
  if (!isRecord(parsedJson) || (!('cookie_data' in parsedJson) && !('local_storage_data' in parsedJson))) {
    throw new CookieCloudError('invalid', 'CookieCloud returned an unexpected payload.')
  }
  return {
    cookie_data: isRecord(parsedJson.cookie_data) ? parsedJson.cookie_data : undefined,
    local_storage_data: isRecord(parsedJson.local_storage_data) ? parsedJson.local_storage_data : undefined,
  }
}

function normalizeHost(raw: string): string {
  const trimmed = raw.trim().toLowerCase()
  const fromUrl = trimmed.includes('://') ? URL.parse(trimmed)?.hostname : null
  return (fromUrl ?? trimmed).replace(/^\.+/u, '').replace(/:\d+$/u, '')
}

function hostMatches(host: string, allowed: readonly string[]): boolean {
  const clean = normalizeHost(host)
  if (!clean) return false
  return allowed.some((domain) => clean === domain || clean.endsWith(`.${domain}`))
}

function collectCookies(
  cookieData: CookieCloudPayload['cookie_data'],
  domains: readonly string[],
  nowSeconds: number,
  allowedNames?: ReadonlySet<string>,
): Map<string, string> {
  const result = new Map<string, string>()
  if (!cookieData) return result
  for (const [site, list] of Object.entries(cookieData)) {
    if (!Array.isArray(list)) continue
    const siteMatches = hostMatches(site, domains)
    for (const rawItem of list) {
      if (!isRecord(rawItem)) continue
      const name = typeof rawItem.name === 'string' ? rawItem.name : ''
      const value = typeof rawItem.value === 'string' ? rawItem.value : ''
      if (!name) continue
      const domain = typeof rawItem.domain === 'string' ? rawItem.domain : undefined
      const domainMatches = domain ? hostMatches(domain, domains) : siteMatches
      if (!domainMatches) continue
      const expirationDate =
        typeof rawItem.expirationDate === 'number'
          ? rawItem.expirationDate
          : typeof rawItem.expirationDate === 'string'
            ? Number(rawItem.expirationDate)
            : undefined
      if (expirationDate && Number.isFinite(expirationDate) && expirationDate > 0 && expirationDate < nowSeconds) {
        continue
      }
      if (/[\r\n;]/u.test(name) || /[\r\n]/u.test(value)) continue
      if (allowedNames && !allowedNames.has(name)) continue
      result.set(name, value)
    }
  }
  return result
}

function collectLocalStorage(
  localStorageData: CookieCloudPayload['local_storage_data'],
  domains: readonly string[],
): Map<string, string> {
  const result = new Map<string, string>()
  if (!localStorageData) return result
  for (const [site, entries] of Object.entries(localStorageData)) {
    if (!hostMatches(site, domains) || !isRecord(entries)) continue
    for (const [key, value] of Object.entries(entries)) {
      if (typeof value === 'string' && value.trim()) result.set(key, value.trim())
    }
  }
  return result
}

function formatCookieHeader(cookies: Map<string, string>): string | null {
  if (cookies.size === 0) return null
  return [...cookies.entries()].map(([name, value]) => `${name}=${value}`).join('; ')
}

function unwrapJsonString(raw: string): string {
  const trimmed = raw.trim()
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      const parsed = JSON.parse(trimmed)
      if (typeof parsed === 'string') return parsed.trim()
    } catch {
      return trimmed
    }
  }
  return trimmed
}

const BAIDU_AUTH_COOKIES = new Set(['BDUSS', 'BDUSS_BFESS', 'STOKEN', 'PTOKEN', 'BAIDUID', 'BAIDUID_BFESS', 'ndut_fmt'])

const aliyunTokenSchema = z.object({
  access_token: z.string().min(1),
  device_id: z.string().min(1).optional(),
  signature: z.string().min(1).optional(),
})

function extractAliyunToken(storage: Map<string, string>): string | null {
  const raw = storage.get('token')
  if (!raw) return null
  try {
    const parsed = aliyunTokenSchema.safeParse(JSON.parse(raw))
    if (!parsed.success) return null
    const { access_token, device_id, signature } = parsed.data
    if (device_id && signature) return JSON.stringify({ access_token, device_id, signature })
    return access_token
  } catch {
    return null
  }
}

function extractMobileToken(cookies: Map<string, string>, storage: Map<string, string>): string | null {
  const candidates = [
    cookies.get('authorization'),
    cookies.get('Authorization'),
    cookies.get('ORCHES-C-TOKEN'),
    storage.get('authorization'),
    storage.get('Authorization'),
    storage.get('ORCHES-C-TOKEN'),
  ]
  for (const candidate of candidates) {
    if (!candidate) continue
    const clean = unwrapJsonString(candidate).replace(/^Basic +/iu, '')
    if (!clean) continue
    const decoded = Buffer.from(clean, 'base64').toString('utf8')
    if (/^[^:\s]+:[^:\s]+:.+$/u.test(decoded)) return clean
  }
  return null
}

export function extractSupportedDriveSessions(
  payload: CookieCloudPayload,
  now = Date.now(),
): Partial<Record<CookieCloudDriveKind, CookieCloudDriveSession>> {
  const nowSeconds = now / 1000
  const drives: Partial<Record<CookieCloudDriveKind, CookieCloudDriveSession>> = {}

  const quark = collectCookies(payload.cookie_data, ['quark.cn'], nowSeconds)
  if (quark.has('__pus') || quark.has('__puus')) {
    const cookie = formatCookieHeader(quark)
    if (cookie) drives.quark = { cookie, updatedAt: now }
  }

  const uc = collectCookies(payload.cookie_data, ['uc.cn'], nowSeconds)
  if (uc.has('__pus') || uc.has('__puus')) {
    const cookie = formatCookieHeader(uc)
    if (cookie) drives.uc = { cookie, updatedAt: now }
  }

  const tianyi = collectCookies(payload.cookie_data, ['cloud.189.cn'], nowSeconds)
  if (tianyi.has('COOKIE_LOGIN_USER') || tianyi.has('SESSION')) {
    const cookie = formatCookieHeader(tianyi)
    if (cookie) drives.tianyi = { cookie, updatedAt: now }
  }

  const drive115 = collectCookies(payload.cookie_data, ['115.com'], nowSeconds)
  if (drive115.has('UID') && drive115.has('CID') && drive115.has('SEID')) {
    const cookie = formatCookieHeader(drive115)
    if (cookie) drives['115'] = { cookie, updatedAt: now }
  }

  const baidu = collectCookies(payload.cookie_data, ['pan.baidu.com', 'baidu.com'], nowSeconds, BAIDU_AUTH_COOKIES)
  if (baidu.has('BDUSS') || baidu.has('BDUSS_BFESS')) {
    const cookie = formatCookieHeader(baidu)
    if (cookie) drives.baidu = { cookie, updatedAt: now }
  }

  const pan123Domains = ['123pan.com', '123pan.cn', '123684.com', '123865.com', '123912.com']
  const pan123Storage = collectLocalStorage(payload.local_storage_data, pan123Domains)
  const pan123Cookies = collectCookies(payload.cookie_data, pan123Domains, nowSeconds)
  const pan123Raw = pan123Storage.get('authorToken') ?? pan123Cookies.get('authorToken')
  if (pan123Raw) {
    const token = unwrapJsonString(pan123Raw).replace(/^Bearer +/iu, '')
    if (/^[\w.~+/-]+=*$/u.test(token)) drives['123pan'] = { token, updatedAt: now }
  }

  const mobileDomains = ['yun.139.com', 'caiyun.139.com']
  const mobileCookies = collectCookies(payload.cookie_data, mobileDomains, nowSeconds)
  const mobileStorage = collectLocalStorage(payload.local_storage_data, mobileDomains)
  const mobileToken = extractMobileToken(mobileCookies, mobileStorage)
  if (mobileToken) drives.mobile = { token: mobileToken, updatedAt: now }

  const aliyunStorage = collectLocalStorage(payload.local_storage_data, ['alipan.com', 'aliyundrive.com'])
  const aliyunToken = extractAliyunToken(aliyunStorage)
  if (aliyunToken) drives.aliyundrive = { token: aliyunToken, updatedAt: now }

  return drives
}

export function cookieCloudCredential(
  kind: CookieCloudDriveKind,
  session: CookieCloudDriveSession | undefined,
): string | null {
  if (!session) return null
  if (kind === '123pan' || kind === 'mobile' || kind === 'aliyundrive') return session.token ?? null
  return session.cookie ?? null
}

export async function fetchCookieCloudSessions(
  rawConfig: CookieCloudConfig,
  request: typeof fetch = (input, init) => globalThis.fetch(input, init),
  now = Date.now(),
): Promise<CookieCloudSessions> {
  const config = normalizeCookieCloudConfig(rawConfig)
  const url = `${config.endpoint}/get/${encodeURIComponent(config.uuid)}`
  let response: Response
  try {
    response = await request(url, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      redirect: 'manual',
      signal: AbortSignal.timeout(15_000),
    })
  } catch (error) {
    throw new CookieCloudError('unavailable', 'Could not reach the CookieCloud server.', { cause: error })
  }
  if (response.status === 404) {
    throw new CookieCloudError('not_found', 'No CookieCloud data was found for that UUID.')
  }
  if (!response.ok) {
    throw new CookieCloudError('unavailable', `CookieCloud server answered with HTTP ${response.status}.`)
  }
  let body: unknown
  try {
    body = await response.json()
  } catch (error) {
    throw new CookieCloudError('invalid', 'CookieCloud server returned invalid JSON.', { cause: error })
  }
  const envelope = envelopeSchema.safeParse(body)
  if (!envelope.success) {
    throw new CookieCloudError('invalid', 'CookieCloud response did not include encrypted data.')
  }
  const payload = decryptCookieCloudPayload(
    config.uuid,
    config.password,
    envelope.data.encrypted,
    envelope.data.crypto_type || 'legacy',
  )
  return {
    syncedAt: now,
    drives: extractSupportedDriveSessions(payload, now),
  }
}

export function createCookieCloudClient(
  request: typeof fetch = (input, init) => globalThis.fetch(input, init),
): CookieCloudClient {
  return {
    fetchSessions: (config, now) => fetchCookieCloudSessions(config, request, now),
  }
}

export const cookieCloudClient: CookieCloudClient = createCookieCloudClient()
