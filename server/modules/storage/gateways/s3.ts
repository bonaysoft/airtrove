import type { DownloadUploadPartGrant } from '@shared/types/storage'
import { SaxesParser } from 'saxes'
import type { StorageConfig, StorageGateway } from '../ports'
import { listingFetch } from './folder-walk'

const SERVICE = 's3'
const ALGORITHM = 'AWS4-HMAC-SHA256'
const UNSIGNED_PAYLOAD = 'UNSIGNED-PAYLOAD'
const EMPTY_PAYLOAD_HASH = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'

export class S3StorageError extends Error {
  constructor(
    message: string,
    readonly status?: number,
    options?: ErrorOptions,
  ) {
    super(message, options)
    this.name = 'S3StorageError'
  }
}

export function createS3StorageGateway(
  fetchImpl: typeof fetch = (input, init) => globalThis.fetch(input, init),
  now: () => Date = () => new Date(),
): StorageGateway {
  return {
    async probe(config) {
      const target = buildS3Url(config, null)
      const response = await signedFetch(fetchImpl, config, 'HEAD', target, {}, '', now())
      if (!response.ok) {
        throw new S3StorageError(`S3 probe failed with HTTP ${response.status}.`, response.status)
      }
    },

    async createMultipartUpload(config, input) {
      const target = buildS3Url(config, input.objectKey)
      target.searchParams.set('uploads', '')
      const extraHeaders: Record<string, string> = {}
      if (input.contentType) extraHeaders['content-type'] = input.contentType
      const response = await signedFetch(fetchImpl, config, 'POST', target, extraHeaders, '', now())
      const body = await response.text()
      if (!response.ok) {
        throw new S3StorageError(`S3 CreateMultipartUpload failed with HTTP ${response.status}.`, response.status)
      }
      const providerUploadId = extractXmlTag(body, 'UploadId')
      if (!providerUploadId) {
        throw new S3StorageError('S3 CreateMultipartUpload response did not contain UploadId.')
      }
      return { providerUploadId }
    },

    async presignUploadPart(config, input): Promise<DownloadUploadPartGrant> {
      const issuedAt = now()
      const expiresIn = Math.max(60, Math.min(3600, Math.trunc(input.expiresInSeconds)))
      const target = buildS3Url(config, input.objectKey)
      target.searchParams.set('partNumber', String(input.partNumber))
      target.searchParams.set('uploadId', input.providerUploadId)
      const signedUrl = await presignRequest(config, 'PUT', target, expiresIn, issuedAt)
      return {
        partNumber: input.partNumber,
        url: signedUrl,
        method: 'PUT',
        expiresAt: issuedAt.getTime() + expiresIn * 1000,
      }
    },

    async completeMultipartUpload(config, input) {
      const target = buildS3Url(config, input.objectKey)
      target.searchParams.set('uploadId', input.providerUploadId)
      const sortedParts = [...input.parts].sort((a, b) => a.partNumber - b.partNumber)
      const xmlBody =
        '<CompleteMultipartUpload>' +
        sortedParts
          .map(
            (part) =>
              `<Part><PartNumber>${part.partNumber}</PartNumber><ETag>${escapeXml(normalizeEtag(part.etag))}</ETag></Part>`,
          )
          .join('') +
        '</CompleteMultipartUpload>'
      const response = await signedFetch(
        fetchImpl,
        config,
        'POST',
        target,
        { 'content-type': 'application/xml' },
        xmlBody,
        now(),
      )
      const body = await response.text()
      if (!response.ok) {
        throw new S3StorageError(`S3 CompleteMultipartUpload failed with HTTP ${response.status}.`, response.status)
      }
      const etag = extractXmlTag(body, 'ETag') ?? response.headers.get('ETag')
      return { etag: etag ? decodeXmlEntities(etag) : null }
    },

    async createDownloadLink(config, input) {
      const expiresIn = Math.max(60, Math.min(3600, Math.trunc(input.expiresInSeconds)))
      return presignRequest(config, 'GET', buildS3Url(config, input.objectKey), expiresIn, now())
    },

    async abortMultipartUpload(config, input) {
      const target = buildS3Url(config, input.objectKey)
      target.searchParams.set('uploadId', input.providerUploadId)
      const response = await signedFetch(fetchImpl, config, 'DELETE', target, {}, '', now())
      if (!response.ok && response.status !== 404) {
        throw new S3StorageError(`S3 AbortMultipartUpload failed with HTTP ${response.status}.`, response.status)
      }
    },

    async listFiles(config, input) {
      const target = buildS3Url(config, null)
      target.searchParams.set('list-type', '2')
      const prefix = input.path.replace(/^\/+|\/+$/gu, '')
      if (prefix) target.searchParams.set('prefix', `${prefix}/`)
      if (input.cursor) target.searchParams.set('continuation-token', input.cursor)
      target.searchParams.set('max-keys', '200')
      const response = await signedFetch(listingFetch(fetchImpl), config, 'GET', target, {}, '', now())
      if (!response.ok) {
        throw new S3StorageError(`S3 ListObjectsV2 failed with HTTP ${response.status}.`, response.status)
      }
      return parseListing(await response.text(), prefix ? `${prefix}/` : '', input.cursor)
    },

    async locateUpload(config, objectKey) {
      const response = await signedFetch(fetchImpl, config, 'HEAD', buildS3Url(config, objectKey), {}, '', now())
      if (response.status === 404) return null
      if (!response.ok) {
        throw new S3StorageError(`S3 HeadObject failed with HTTP ${response.status}.`, response.status)
      }
      return objectKey
    },

    // [spec: storages/stored-file-removed]
    async removeFile(config, file) {
      if ('fileId' in file) {
        throw new S3StorageError('S3 cannot delete a file by remote id; use its object key and size.')
      }
      const target = buildS3Url(config, file.objectKey)
      const head = await signedFetch(fetchImpl, config, 'HEAD', target, {}, '', now())
      if (head.status === 404) return
      if (!head.ok) {
        throw new S3StorageError(`S3 HeadObject failed with HTTP ${head.status}.`, head.status)
      }
      const length = head.headers.get('Content-Length')?.trim()
      if (!length || !/^\d+$/u.test(length) || !Number.isSafeInteger(Number(length))) {
        throw new S3StorageError('S3 HeadObject response did not report a usable Content-Length.')
      }
      if (Number(length) !== file.sizeBytes) return
      const deletion = await signedFetch(fetchImpl, config, 'DELETE', buildS3Url(config, file.objectKey), {}, '', now())
      if (!deletion.ok && deletion.status !== 404) {
        throw new S3StorageError(`S3 DeleteObject failed with HTTP ${deletion.status}.`, deletion.status)
      }
    },
  }
}

export const s3StorageGateway: StorageGateway = createS3StorageGateway()

function incompleteListing(): never {
  throw new S3StorageError('S3 returned an incomplete object listing.')
}

interface ListingElement {
  name: string
  text: string
  children: ListingElement[]
}

const listingMetadata = new Set([
  'Name',
  'Prefix',
  'Delimiter',
  'MaxKeys',
  'KeyCount',
  'IsTruncated',
  'ContinuationToken',
  'NextContinuationToken',
  'StartAfter',
  'EncodingType',
])

function listingField(element: ListingElement, name: string) {
  const fields = element.children.filter((child) => child.name === name)
  if (fields.length > 1 || fields[0]?.children.length) incompleteListing()
  return fields[0]?.text
}

function parseListing(xml: string, prefix: string, cursor: string | null) {
  const parser = new SaxesParser({ xmlns: true })
  const document: ListingElement = { name: '', text: '', children: [] }
  const stack = [document]
  parser.on('error', incompleteListing)
  parser.on('doctype', incompleteListing)
  parser.on('opentag', ({ local }) => {
    const element = { name: local, text: '', children: [] }
    stack[stack.length - 1].children.push(element)
    stack.push(element)
  })
  const append = (text: string) => {
    stack[stack.length - 1].text += text
  }
  parser.on('text', append)
  parser.on('cdata', append)
  parser.on('closetag', () => stack.pop())
  parser.write(xml).close()

  const root = document.children[0]
  if (root?.name !== 'ListBucketResult' || root.text.trim()) incompleteListing()
  const contents = root.children.filter((child) => child.name === 'Contents')
  const count = listingField(root, 'KeyCount')?.trim()
  const truncated = listingField(root, 'IsTruncated')?.trim()
  const next = listingField(root, 'NextContinuationToken')
  const echoedPrefix = listingField(root, 'Prefix')
  const echoedCursor = listingField(root, 'ContinuationToken')
  if (
    root.children.some(
      (child) => child.name !== 'Contents' && (child.children.length || !listingMetadata.has(child.name)),
    ) ||
    (echoedPrefix !== undefined && echoedPrefix !== prefix) ||
    (echoedCursor !== undefined && echoedCursor !== (cursor ?? '')) ||
    listingField(root, 'EncodingType') ||
    (count !== undefined && (!/^\d+$/u.test(count) || Number(count) !== contents.length)) ||
    (truncated !== 'true' && truncated !== 'false') ||
    (truncated === 'true' ? !next?.trim() || next === cursor : next !== undefined)
  )
    incompleteListing()

  const files = contents.flatMap((entry) => {
    const key = listingField(entry, 'Key')
    const size = listingField(entry, 'Size')?.trim()
    if (
      !key?.trim() ||
      !key.startsWith(prefix) ||
      entry.text.trim() ||
      !size ||
      !/^\d+$/u.test(size) ||
      !Number.isSafeInteger(Number(size))
    ) {
      incompleteListing()
    }
    if (key.endsWith('/')) return []
    const etag = listingField(entry, 'ETag')?.trim()
    return [
      {
        key,
        name: key.slice(key.lastIndexOf('/') + 1),
        sizeBytes: Number(size),
        ...(etag && etag !== '""' && !etag.startsWith('W/') ? { revision: `s3:${etag}` } : {}),
      },
    ]
  })
  return { files, cursor: next ?? null }
}

function buildS3Url(config: StorageConfig, objectKey: string | null): URL {
  const endpoint = URL.parse(config.endpoint)
  if (!endpoint) throw new S3StorageError('S3 endpoint is not a valid URL.')
  const basePath = endpoint.pathname.replace(/\/+$/u, '')
  const encodedBucket = encodeRfc3986(config.bucket)
  const encodedKey = objectKey
    ? objectKey
        .replace(/^\/+/u, '')
        .split('/')
        .map((segment) => encodeRfc3986(segment))
        .join('/')
    : ''

  if (config.options.forcePathStyle === false) {
    endpoint.hostname = `${config.bucket}.${endpoint.hostname}`
    endpoint.pathname = encodedKey ? `${basePath}/${encodedKey}` : `${basePath}/`
  } else {
    endpoint.pathname = encodedKey ? `${basePath}/${encodedBucket}/${encodedKey}` : `${basePath}/${encodedBucket}`
  }
  endpoint.search = ''
  endpoint.hash = ''
  return endpoint
}

async function signedFetch(
  fetchImpl: typeof fetch,
  config: StorageConfig,
  method: string,
  url: URL,
  extraHeaders: Record<string, string>,
  body: string,
  date: Date,
): Promise<Response> {
  const credentials = requireS3Credentials(config)
  const { amzDate, dateStamp } = formatAmzDate(date)
  const region = config.region || 'auto'
  const payloadHash = body ? await sha256Hex(body) : EMPTY_PAYLOAD_HASH
  const headersMap: Record<string, string> = {
    host: url.host,
    'x-amz-content-sha256': payloadHash,
    'x-amz-date': amzDate,
  }
  if (credentials.sessionToken) {
    headersMap['x-amz-security-token'] = credentials.sessionToken
  }
  for (const [key, value] of Object.entries(extraHeaders)) {
    headersMap[key.toLowerCase()] = value.trim()
  }

  const sortedHeaderKeys = Object.keys(headersMap).sort()
  const canonicalHeaders = `${sortedHeaderKeys.map((key) => `${key}:${headersMap[key]}`).join('\n')}\n`
  const signedHeaders = sortedHeaderKeys.join(';')
  const canonicalRequest = [
    method.toUpperCase(),
    canonicalUri(url.pathname),
    canonicalQueryString(url.searchParams),
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join('\n')

  const scope = `${dateStamp}/${region}/${SERVICE}/aws4_request`
  const stringToSign = [ALGORITHM, amzDate, scope, await sha256Hex(canonicalRequest)].join('\n')
  const signingKey = await deriveSigningKey(credentials.secretAccessKey, dateStamp, region, SERVICE)
  const signature = toHex(await hmacSha256(signingKey, stringToSign))

  const requestHeaders = new Headers()
  for (const [key, value] of Object.entries(headersMap)) {
    if (key !== 'host') requestHeaders.set(key, value)
  }
  requestHeaders.set(
    'Authorization',
    `${ALGORITHM} Credential=${credentials.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
  )

  return fetchImpl(url.toString(), {
    method,
    headers: requestHeaders,
    body: body || undefined,
  })
}

async function presignRequest(
  config: StorageConfig,
  method: string,
  url: URL,
  expiresInSeconds: number,
  date: Date,
): Promise<string> {
  const credentials = requireS3Credentials(config)
  const { amzDate, dateStamp } = formatAmzDate(date)
  const region = config.region || 'auto'
  const scope = `${dateStamp}/${region}/${SERVICE}/aws4_request`

  const signedUrl = URL.parse(url.toString())
  if (!signedUrl) throw new S3StorageError('S3 signing URL is not a valid URL.')
  signedUrl.searchParams.set('X-Amz-Algorithm', ALGORITHM)
  signedUrl.searchParams.set('X-Amz-Credential', `${credentials.accessKeyId}/${scope}`)
  signedUrl.searchParams.set('X-Amz-Date', amzDate)
  signedUrl.searchParams.set('X-Amz-Expires', String(expiresInSeconds))
  signedUrl.searchParams.set('X-Amz-SignedHeaders', 'host')
  if (credentials.sessionToken) {
    signedUrl.searchParams.set('X-Amz-Security-Token', credentials.sessionToken)
  }

  const canonicalHeaders = `host:${signedUrl.host}\n`
  const canonicalRequest = [
    method.toUpperCase(),
    canonicalUri(signedUrl.pathname),
    canonicalQueryString(signedUrl.searchParams),
    canonicalHeaders,
    'host',
    UNSIGNED_PAYLOAD,
  ].join('\n')

  const stringToSign = [ALGORITHM, amzDate, scope, await sha256Hex(canonicalRequest)].join('\n')
  const signingKey = await deriveSigningKey(credentials.secretAccessKey, dateStamp, region, SERVICE)
  const signature = toHex(await hmacSha256(signingKey, stringToSign))
  signedUrl.searchParams.set('X-Amz-Signature', signature)
  return signedUrl.toString()
}

function requireS3Credentials(config: StorageConfig): {
  accessKeyId: string
  secretAccessKey: string
  sessionToken?: string
} {
  const accessKeyId = config.credentials.accessKeyId?.trim()
  const secretAccessKey = config.credentials.secretAccessKey?.trim()
  if (!accessKeyId || !secretAccessKey) {
    throw new S3StorageError('S3 credentials require accessKeyId and secretAccessKey.')
  }
  return {
    accessKeyId,
    secretAccessKey,
    ...(config.credentials.sessionToken?.trim() ? { sessionToken: config.credentials.sessionToken.trim() } : {}),
  }
}

function formatAmzDate(date: Date): { amzDate: string; dateStamp: string } {
  const iso = date
    .toISOString()
    .replace(/[-:]/gu, '')
    .replace(/\.\d{3}Z$/u, 'Z')
  return { amzDate: iso, dateStamp: iso.slice(0, 8) }
}

function canonicalUri(pathname: string): string {
  if (!pathname) return '/'
  return pathname
    .split('/')
    .map((segment) => encodeRfc3986(decodeURIComponent(segment)))
    .join('/')
}

function canonicalQueryString(params: URLSearchParams): string {
  const pairs: Array<[string, string]> = []
  params.forEach((value, key) => {
    pairs.push([encodeRfc3986(key), encodeRfc3986(value)])
  })
  pairs.sort(([aKey, aVal], [bKey, bVal]) =>
    aKey !== bKey ? (aKey < bKey ? -1 : 1) : aVal < bVal ? -1 : aVal > bVal ? 1 : 0,
  )
  return pairs.map(([key, value]) => `${key}=${value}`).join('&')
}

function encodeRfc3986(value: string): string {
  return encodeURIComponent(value).replace(/[!'()*]/gu, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`)
}

async function deriveSigningKey(
  secretAccessKey: string,
  dateStamp: string,
  region: string,
  service: string,
): Promise<Uint8Array> {
  const kDate = await hmacSha256(new TextEncoder().encode(`AWS4${secretAccessKey}`), dateStamp)
  const kRegion = await hmacSha256(kDate, region)
  const kService = await hmacSha256(kRegion, service)
  return hmacSha256(kService, 'aws4_request')
}

async function hmacSha256(keyBytes: Uint8Array, message: string): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey('raw', keyBytes as BufferSource, { name: 'HMAC', hash: 'SHA-256' }, false, [
    'sign',
  ])
  const signature = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(message))
  return new Uint8Array(signature)
}

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))
  return toHex(new Uint8Array(digest))
}

function toHex(bytes: Uint8Array): string {
  let out = ''
  for (const byte of bytes) out += byte.toString(16).padStart(2, '0')
  return out
}

function extractXmlTag(xml: string, tag: string): string | null {
  const match = xml.match(new RegExp(`<${tag}>([^<]+)</${tag}>`, 'u'))
  return match?.[1]?.trim() ?? null
}

function normalizeEtag(etag: string): string {
  const trimmed = etag.trim()
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) return trimmed
  return `"${trimmed.replaceAll('"', '')}"`
}

function escapeXml(value: string): string {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;')
}

function decodeXmlEntities(value: string): string {
  return value.replaceAll('&quot;', '"').replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&amp;', '&')
}
