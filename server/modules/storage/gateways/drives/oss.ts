import { Buffer } from 'node:buffer'
import { createHmac } from 'node:crypto'
import type { DownloadUploadPartGrant } from '@shared/types/storage'
import { z } from 'zod'
import { DriveError } from './client'
import type { DrivePart } from './upload'

const field = z
  .string()
  .min(1)
  .regex(/^[^\r\n]+$/u)
const access = z.object({
  endpoint: field,
  bucket: z.string().regex(/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/u),
  key: field,
  accessKeyId: field,
  accessKeySecret: field,
  securityToken: field,
  sequential: z.boolean().optional(),
  callback: field.optional(),
  callbackVar: field.optional(),
})
const session = access.extend({ uploadId: z.string().regex(/^[\w-]+$/u) })
type OssAccess = z.infer<typeof access>
export type OssState = z.infer<typeof session>

function decode<T>(schema: z.ZodType<T>, input: unknown): T {
  const parsed = schema.safeParse(input)
  if (!parsed.success) throw new DriveError('invalid')
  return parsed.data
}

function target(auth: OssAccess, query: string) {
  let host = auth.endpoint
    .replace(/^https?:\/\//iu, '')
    .replace(/\/$/u, '')
    .toLowerCase()
  if (host.startsWith(`${auth.bucket}.`)) host = host.slice(auth.bucket.length + 1)
  if (!/^(?:oss[-.][a-z0-9.-]+\.aliyuncs\.com|mypikpak\.(?:com|net))$/u.test(host)) {
    throw new DriveError('invalid')
  }
  const segments = auth.key.replace(/^\//u, '').split('/')
  if (segments.some((s) => !s || s === '.' || s === '..' || s.includes('\\'))) throw new DriveError('invalid')
  return {
    url: `https://${auth.bucket}.${host}/${segments.map(encodeURIComponent).join('/')}?${query}`,
    resource: `/${auth.bucket}/${segments.join('/')}?${query}`,
  }
}

function signed(auth: OssAccess, method: 'POST' | 'PUT' | 'DELETE', query: string, finish = false) {
  const { url, resource } = target(auth, query)
  const date = new Date().toUTCString()
  const headers: Record<string, string> = { 'x-oss-security-token': auth.securityToken }
  if (finish && auth.callback) headers['x-oss-callback'] = Buffer.from(auth.callback).toString('base64')
  if (finish && auth.callbackVar) headers['x-oss-callback-var'] = Buffer.from(auth.callbackVar).toString('base64')
  const canonical = Object.keys(headers)
    .sort()
    .map((key) => `${key}:${headers[key]}\n`)
    .join('')
  const mime = finish ? 'application/xml' : 'application/octet-stream'
  const value = [method, '', mime, date, canonical + resource].join('\n')
  const signature = createHmac('sha1', auth.accessKeySecret).update(value).digest('base64')
  return {
    url,
    headers: { ...headers, 'Content-Type': mime, Date: date, Authorization: `OSS ${auth.accessKeyId}:${signature}` },
  }
}

async function send(request: typeof fetch, auth: OssAccess, query: string, method: 'POST' | 'DELETE', body?: string) {
  const { url, headers } = signed(auth, method, query, body !== undefined)
  const response = await request(url, { method, headers, body, redirect: 'manual' })
  if (method === 'DELETE' && response.status === 404) return response.text()
  if (!response.ok) throw new DriveError('rejected')
  const result = await response.text()
  if (/<Error\b/u.test(result)) throw new DriveError('rejected')
  return result
}

export async function startOss(request: typeof fetch, input: OssAccess): Promise<OssState> {
  const auth = decode(access, input)
  const xml = await send(request, auth, auth.sequential ? 'sequential&uploads' : 'uploads', 'POST')
  const uploadId = /<UploadId>([^<]+)<\/UploadId>/u.exec(xml)?.[1]
  return decode(session, { ...auth, uploadId })
}

export async function ossGrants(state: unknown, partNumbers: number[]): Promise<DownloadUploadPartGrant[]> {
  const auth = decode(session, state)
  return partNumbers.map((partNumber) => ({
    ...signed(auth, 'PUT', `partNumber=${partNumber}&uploadId=${auth.uploadId}`),
    partNumber,
    method: 'PUT',
    expiresAt: Date.now() + 12 * 60 * 1000,
  }))
}

export async function completeOss(request: typeof fetch, state: unknown, parts: DrivePart[]): Promise<string | null> {
  const auth = decode(session, state)
  const items = [...parts]
    .sort((a, b) => a.partNumber - b.partNumber)
    .map(({ partNumber, etag }, index) => {
      const value = etag.replace(/^"|"$/gu, '')
      if (partNumber !== index + 1 || !/^[A-Za-z0-9._-]+$/u.test(value)) throw new DriveError('invalid')
      return `<Part><PartNumber>${partNumber}</PartNumber><ETag>"${value}"</ETag></Part>`
    })
  if (!items.length) throw new DriveError('invalid')
  const result = await send(
    request,
    auth,
    `uploadId=${auth.uploadId}`,
    'POST',
    `<CompleteMultipartUpload>${items.join('')}</CompleteMultipartUpload>`,
  )
  if (auth.callback) {
    const response = decode(z.object({ state: z.boolean() }), JSON.parse(result))
    if (!response.state) throw new DriveError('rejected')
    return null
  }
  const etag = /<ETag>([^<]+)<\/ETag>/u.exec(result)?.[1]
  if (!etag) throw new DriveError('invalid')
  return etag.replaceAll('&quot;', '"')
}

export async function abortOss(request: typeof fetch, state: unknown): Promise<void> {
  const auth = decode(session, state)
  await send(request, auth, `uploadId=${auth.uploadId}`, 'DELETE')
}
