import { z } from 'zod'
import { type DriveEntry, DriveError } from './client'

export const nonempty = z.string().min(1)
export const decimal = z.union([z.int().nonnegative(), z.string().regex(/^\d+$/)]).transform(String)
export const sizeBytes = decimal.transform(Number).pipe(z.int().nonnegative())
export const md5 = z.string().regex(/^[a-f\d]{32}$/)
export const sha1 = z.string().regex(/^[a-f\d]{40}$/)
export const cookie = z
  .string()
  .trim()
  .regex(/^[!#$%&'*+.^_`|~a-zA-Z0-9-]+=[\x20-\x7e]+$/)

export function checked<T>(schema: z.ZodType<T>, input: unknown, reason: DriveError['reason'] = 'invalid'): T {
  const result = schema.safeParse(input)
  if (!result.success) throw new DriveError(reason)
  return result.data
}

const DETAIL_KEYS = [
  'message',
  'msg',
  'detail',
  'error',
  'error_code',
  'error_msg',
  'error_info',
  'errmsg',
  'err_code',
  'err_msg',
  'desc',
  'description',
  'sub_msg',
  'info',
  'title',
  'errno',
  'reason',
  'code',
  'status',
] as const

export function upstreamDetail(input: unknown): string | undefined {
  let value: unknown = input
  if (typeof input === 'string') {
    const text = input.trim()
    if (!text) return undefined
    try {
      value = JSON.parse(text)
    } catch {
      const xml = /<(?:Code|Message)>([^<]+)<\/(?:Code|Message)>/giu.exec(text)
      return xml ? sanitizeDetail(xml[1]) : undefined
    }
  }
  if (!value || typeof value !== 'object') return sanitizeDetail(value)
  const details: string[] = []
  const collect = (record: Record<string, unknown>, depth: number) => {
    if (depth > 3) return
    for (const [key, item] of Object.entries(record)) {
      if ((DETAIL_KEYS as readonly string[]).includes(key) && (typeof item === 'string' || typeof item === 'number')) {
        if (typeof item === 'string' && !item.trim()) continue
        details.push(String(item))
      } else if (item && typeof item === 'object' && !Array.isArray(item)) {
        collect(item as Record<string, unknown>, depth + 1)
      }
    }
  }
  collect(value as Record<string, unknown>, 0)
  return details.length ? sanitizeDetail(details.join(': ')) : undefined
}

export function sanitizeDetail(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined
  const detail = String(value)
    .replace(/https?:\/\/[^\s"'<>]+/giu, (url) => {
      const parsed = URL.parse(url)
      if (!parsed) return '[redacted-url]'
      parsed.search = ''
      parsed.hash = ''
      return parsed.href
    })
    .replace(
      /\b(authorization|cookie|token|auth[_-]?info|signature|secret|password)\s*[:=]\s*[^,\s"']+/giu,
      '$1=[redacted]',
    )
    .replace(
      /(?:__[\w-]+|sign|vcode|kps)=[^;,\s)]+(?:;\s*(?:__[\w-]+|sign|vcode|kps)=[^;,\s)]+)*/giu,
      '[redacted-cookie]',
    )
  return detail.length > 500 ? `${detail.slice(0, 500)}…` : detail
}

export function parseJson(text: string, reason: DriveError['reason']) {
  try {
    return JSON.parse(text, (_key: string, value: unknown, context?: { source?: string }) => {
      if (typeof value !== 'number' || Number.isSafeInteger(value) || !Number.isInteger(value)) return value
      if (!context?.source) throw new DriveError(reason)
      return context.source
    }) as unknown
  } catch {
    throw new DriveError(reason)
  }
}

export function openToken(value: string) {
  return checked(
    z
      .string()
      .trim()
      .regex(/^[\w~./+-]+=*$/),
    value,
    'authorization',
  )
}

export async function requestDrive(
  request: typeof fetch,
  url: URL,
  init: RequestInit,
  refused: DriveError['reason'] = 'rejected',
) {
  let response: Response
  try {
    response = await request(url, { ...init, redirect: 'manual' })
  } catch {
    throw new DriveError('unavailable')
  }
  if (init.method === 'HEAD' && init.redirect === 'manual' && response.status === 302) return response
  if (!response.ok) {
    const detail = response.status >= 400 ? upstreamDetail(await response.text().catch(() => '')) : undefined
    await response.body?.cancel().catch(() => {})
    if (response.status === 401 || response.status === 403) throw new DriveError('authorization')
    if (response.status === 409) throw new DriveError('conflict')
    throw new DriveError(response.status >= 500 ? 'unavailable' : refused, detail)
  }
  return response
}

export async function driveText(response: Response) {
  return response.text().catch(() => {
    throw new DriveError('unavailable')
  })
}

export async function driveJson(response: Response) {
  return parseJson(await driveText(response), 'invalid')
}

export function downloadUrl(value: string, domains: string[]): URL {
  const url = URL.parse(value)
  if (
    url?.protocol !== 'https:' ||
    url.port ||
    url.username ||
    url.password ||
    url.hash ||
    !domains.some((domain) => url.hostname === domain || url.hostname.endsWith(`.${domain}`))
  )
    throw new DriveError('invalid')
  return url
}

export function selectedIds(files: DriveEntry[]) {
  if (!files.length || files.some((file) => file.folder)) throw new DriveError('share')
  return files.map((file) => checked(z.string().regex(/^[1-9]\d*$/), file.id, 'share'))
}
