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

export function openAndWeb(credential: string) {
  const value = credential.trim()
  return checked(
    z.object({
      accessToken: z
        .string()
        .trim()
        .regex(/^[\w~./+-]+=*$/),
      cookie: cookie.optional(),
    }),
    value.startsWith('{') ? parseJson(value, 'authorization') : { accessToken: value },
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
    await response.body?.cancel().catch(() => {})
    if (response.status === 401 || response.status === 403) throw new DriveError('authorization')
    if (response.status === 409) throw new DriveError('conflict')
    throw new DriveError(response.status >= 500 ? 'unavailable' : refused)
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
