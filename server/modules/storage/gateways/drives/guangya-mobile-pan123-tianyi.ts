import type { DownloadUploadPartGrant } from '@shared/types/storage'
import { z } from 'zod'
import { type DriveEntry, DriveError } from './client'
import type { DrivePart } from './upload'

export const nonempty = z.string().min(1)
export const bytes = z.int().nonnegative()
export const numericId = z.union([z.string().regex(/^[1-9]\d*$/u), z.int().positive()]).transform(String)
export const md5 = z.string().regex(/^[\da-f]{32}$/u)
export const MiB = 1024 * 1024

export function read<T>(schema: z.ZodType<T>, input: unknown, reason: DriveError['reason'] = 'invalid'): T {
  const result = schema.safeParse(input)
  if (!result.success) throw new DriveError(reason)
  return result.data
}

export function bearer(credential: string) {
  const token = read(z.string().regex(/^[\w.~+/-]+=*$/u), credential.trim().replace(/^Bearer +/iu, ''), 'authorization')
  return `Bearer ${token}`
}

export function parseJson(text: string): unknown {
  try {
    return JSON.parse(text, (_key, value: unknown, context?: { source?: string }) => {
      if (!Number.isInteger(value) || Number.isSafeInteger(value)) return value
      return read(z.object({ source: z.string().regex(/^-?\d+$/u) }), context).source
    })
  } catch {
    throw new DriveError('invalid')
  }
}

export async function requestText(request: typeof fetch, url: string, options: RequestInit, share = false) {
  try {
    const response = await request(url, { ...options, redirect: 'manual' })
    if (!response.ok) {
      await response.body?.cancel()
      if (response.status === 401 || response.status === 403) throw new DriveError('authorization')
      if (response.status === 409) throw new DriveError('conflict')
      if (response.status >= 500) throw new DriveError('unavailable')
      throw new DriveError(share ? 'share' : 'rejected')
    }
    return await metadataText(response)
  } catch (error) {
    if (error instanceof DriveError) throw error
    throw new DriveError('unavailable')
  }
}

export async function metadataText(response: Response) {
  if (!response.body) throw new DriveError('invalid')
  const decoder = new TextDecoder()
  let result = ''
  let length = 0
  for await (const value of response.body) {
    length += value.byteLength
    if (length > 4 * MiB) throw new DriveError('invalid')
    result += decoder.decode(value, { stream: true })
  }
  return result + decoder.decode()
}

export function trustedUrl(raw: string, domains: string[]) {
  const url = URL.parse(raw)
  if (
    url?.protocol !== 'https:' ||
    url.username ||
    url.password ||
    url.port ||
    url.hash ||
    !domains.some((domain) => url.hostname === domain || url.hostname.endsWith(`.${domain}`))
  )
    throw new DriveError('invalid')
  return url.href
}

export function decoded(value: string) {
  try {
    return decodeURIComponent(value)
  } catch {
    throw new DriveError('invalid')
  }
}

export function scopedParts(grants: DownloadUploadPartGrant[], credential: string, sessionKey?: string) {
  const secrets = [
    sessionKey,
    ...credential.split(';').map((field) => field.trim().replace(/^(?:Basic|Bearer) +/iu, '')),
  ]
  for (const { url, headers } of grants) {
    const location = new URL(url)
    const fields = [
      decoded(location.pathname + location.search),
      ...location.searchParams.values(),
      ...Object.values(headers ?? {}),
    ]
    if (secrets.some((secret) => secret && fields.some((value) => value.includes(secret))))
      throw new DriveError('invalid')
  }
  return grants
}

export function selected(files: DriveEntry[]) {
  if (!files.length || files.some((file) => file.folder || !file.id)) throw new DriveError('share')
  return files
}

export function checkParts(count: number, numbers: number[]) {
  if (
    !numbers.length ||
    numbers.some((n) => !Number.isInteger(n) || n < 1 || n > count) ||
    new Set(numbers).size !== numbers.length
  )
    throw new DriveError('invalid')
}

export function checkComplete(count: number, parts: DrivePart[]) {
  if (parts.length !== count) throw new DriveError('pending')
  checkParts(
    count,
    parts.map((part) => part.partNumber),
  )
}

export async function waitForConfirmation(check: () => Promise<boolean>) {
  for (let attempt = 0; attempt < 5; attempt++) {
    if (attempt) await new Promise((resolve) => setTimeout(resolve, attempt * 250))
    if (await check()) return
  }
  throw new DriveError('pending')
}
