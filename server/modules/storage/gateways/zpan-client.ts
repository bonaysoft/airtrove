import { z } from 'zod'

export interface ZpanCreateObjectUploadInput {
  name: string
  size: number
  type?: string
  parent?: string
  onConflict?: 'fail' | 'rename' | 'replace'
}

export interface ZpanObjectEntry {
  id: string
  name: string
  parent: string
  size: number
  updatedAt?: string
  isFolder: boolean
}

export interface ZpanObjectPage {
  items: ZpanObjectEntry[]
  nextPageToken: string | null
}

export interface ZpanUploadPartGrant {
  partNumber: number
  url: string
  expiresAt: string
  headers: Record<string, string>
  offset: number
  length: number
}

export interface ZpanObjectUploadSession {
  sessionId: string
  uploadId: string | null
  mode: 'single' | 'multipart'
  partSize: number
  partCount: number
  expiresAt: string
  presignedExpiresAt: string
  requiredHeaders: Record<string, string>
  parts: ZpanUploadPartGrant[]
}

export interface ZpanObjectMatter {
  id: string
  name: string
  etag?: string | null
  upload?: ZpanObjectUploadSession | null
}

export interface ZpanPresignObjectPartsResult {
  uploadId: string | null
  mode: 'single' | 'multipart'
  partSize: number
  partCount: number
  presignedExpiresAt: string
  requiredHeaders: Record<string, string>
  parts: ZpanUploadPartGrant[]
}

export interface ZpanQuota {
  quota: number
  used: number
}

export interface ZpanAccessTokens {
  accessToken(): Promise<string>
  invalidate(): void
}

const token = z.string().regex(/\S/u)
const changePage = z
  .object({
    items: z.array(
      z.object({
        id: token,
        revision: token,
        object: z
          .object({
            name: z
              .string()
              .min(1)
              .regex(/^[^/]+$/u),
            parent: z.string().regex(/^(?:[^/]+(?:\/[^/]+)*)?$/u),
            kind: z.enum(['file', 'folder']),
          })
          .nullable(),
      }),
    ),
    nextPageToken: token.nullable(),
    nextCheckpoint: token.nullable(),
  })
  .refine((page) => (page.nextPageToken === null) !== (page.nextCheckpoint === null))

export class ZpanClient {
  private readonly baseUrl: string
  private readonly tokens: ZpanAccessTokens
  private accessToken?: Promise<string>
  private readonly fetchImpl: typeof fetch

  constructor(
    endpoint: string,
    tokens: ZpanAccessTokens,
    fetchImpl: typeof fetch = (input, init) => globalThis.fetch(input, init),
  ) {
    this.baseUrl = endpoint.replace(/\/+$/, '')
    this.tokens = tokens
    this.fetchImpl = fetchImpl
  }

  async probeStorage(): Promise<void> {
    await this.objectRequest('GET', '/api/objects?pageSize=1', undefined, 'ZPan storage probe failed')
  }

  async getMyQuota(): Promise<ZpanQuota> {
    const payload = await this.objectRequest('GET', '/api/quotas/me', undefined, 'ZPan quota failed')
    return expectQuota(payload)
  }

  async objectChanges(pageToken?: string) {
    const params = new URLSearchParams({ pageSize: '100' })
    if (pageToken) params.set('pageToken', pageToken)
    const payload = await this.objectRequest('GET', `/api/object-changes?${params}`, undefined, 'ZPan changes failed', {
      omitErrorBody: true,
    })
    return changePage.parse(payload)
  }

  async listObjects(input: { parent: string; name?: string; pageToken?: string | null }): Promise<ZpanObjectPage> {
    const params = new URLSearchParams({ parent: input.parent, pageSize: '100' })
    if (input.name) params.set('name', input.name)
    if (input.pageToken) params.set('pageToken', input.pageToken)
    const payload = await this.objectRequest('GET', `/api/objects?${params}`, undefined, 'ZPan list objects failed', {
      omitErrorBody: true,
    })
    const page = expectObjectPage(payload, input.parent)
    if (page.nextPageToken && page.nextPageToken === input.pageToken) {
      throw new Error('ZPan returned a repeated page token.')
    }
    return page
  }

  async getObjectDownloadUrl(objectId: string): Promise<string> {
    const payload = await this.objectRequest(
      'GET',
      `/api/objects/${encodeURIComponent(objectId)}`,
      undefined,
      'ZPan get object failed',
    )
    if (!isRecord(payload) || typeof payload.downloadUrl !== 'string' || !payload.downloadUrl) {
      throw new Error('ZPan object response did not include a downloadUrl.')
    }
    return payload.downloadUrl
  }

  async createObjectUpload(input: ZpanCreateObjectUploadInput): Promise<ZpanObjectMatter> {
    const payload = await this.objectRequest(
      'POST',
      '/api/objects',
      {
        name: input.name,
        size: input.size,
        ...(input.type ? { type: input.type } : {}),
        parent: input.parent ?? '',
        dirtype: 0,
        onConflict: input.onConflict ?? 'replace',
      },
      'ZPan create object upload failed',
    )
    return expectObjectMatter(payload)
  }

  async createFolder(parent: string, name: string): Promise<void> {
    await this.objectRequest(
      'POST',
      '/api/objects',
      { name, type: 'folder', size: 0, parent, dirtype: 1 },
      'ZPan create folder failed',
    )
  }

  async presignObjectUploadParts(
    objectId: string,
    uploadSessionId: string,
    partNumbers: number[],
  ): Promise<ZpanPresignObjectPartsResult> {
    const payload = await this.objectRequest(
      'POST',
      `/api/objects/${encodeURIComponent(objectId)}/uploads/${encodeURIComponent(uploadSessionId)}/parts`,
      { partNumbers },
      'ZPan presign upload parts failed',
    )
    return expectPresignedParts(payload)
  }

  async completeObjectUpload(
    objectId: string,
    uploadSessionId: string,
    parts: Array<{ partNumber: number; etag: string }>,
  ): Promise<ZpanObjectMatter> {
    const payload = await this.objectRequest(
      'POST',
      `/api/objects/${encodeURIComponent(objectId)}/uploads/${encodeURIComponent(uploadSessionId)}/completions`,
      { parts },
      'ZPan complete object upload failed',
    )
    return expectObjectMatter(payload)
  }

  async abortObjectUpload(objectId: string, uploadSessionId: string): Promise<void> {
    await this.objectRequest(
      'DELETE',
      `/api/objects/${encodeURIComponent(objectId)}/uploads/${encodeURIComponent(uploadSessionId)}`,
      undefined,
      'ZPan abort object upload failed',
      { allowNotFound: true },
    )
  }

  private async objectRequest(
    method: 'GET' | 'POST' | 'DELETE',
    path: string,
    body: unknown,
    fallbackMessage: string,
    options?: { allowNotFound?: boolean; omitErrorBody?: boolean },
  ): Promise<unknown> {
    const send = async (token: Promise<string>) => {
      const headers = new Headers({ Authorization: `Bearer ${await token}` })
      if (body !== undefined) headers.set('Content-Type', 'application/json')
      return this.fetchImpl(`${this.baseUrl}${path}`, {
        method,
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined,
      })
    }
    this.accessToken ??= this.tokens.accessToken()
    const token = this.accessToken
    let response = await send(token)
    if (response.status === 401) {
      await response.body?.cancel()
      if (token === this.accessToken) {
        this.tokens.invalidate()
        this.accessToken = this.tokens.accessToken()
      }
      response = await send(this.accessToken)
    }
    if (options?.allowNotFound && response.status === 404) return null
    if (!response.ok && options?.omitErrorBody) {
      await response.body?.cancel()
      throw new Error(`${fallbackMessage} (HTTP ${response.status})`)
    }
    const text = await response.text()
    let parsed: unknown = null
    if (text) {
      try {
        parsed = JSON.parse(text)
      } catch {
        parsed = text
      }
    }
    if (!response.ok) {
      throw new Error(getErrorMessage(parsed, `${fallbackMessage} (HTTP ${response.status})`))
    }
    return parsed
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

function expectQuota(value: unknown): ZpanQuota {
  if (!isRecord(value) || typeof value.quota !== 'number' || !Number.isFinite(value.quota)) {
    throw new Error('ZPan quota response is invalid.')
  }
  const used = typeof value.used === 'number' && Number.isFinite(value.used) ? value.used : 0
  return { quota: value.quota, used }
}

function expectObjectPage(value: unknown, parent: string): ZpanObjectPage {
  if (!isRecord(value) || !Array.isArray(value.items)) throw new Error('ZPan object list response is invalid.')
  if (value.nextPageToken != null && (typeof value.nextPageToken !== 'string' || !value.nextPageToken.trim())) {
    throw new Error('ZPan object list response is invalid.')
  }
  const items = value.items.map((item) => {
    if (
      !isRecord(item) ||
      typeof item.id !== 'string' ||
      !item.id.trim() ||
      typeof item.name !== 'string' ||
      !item.name.trim() ||
      item.name.includes('/') ||
      (item.parent !== undefined && item.parent !== parent) ||
      (item.dirtype !== 0 && item.dirtype !== 1 && item.dirtype !== 2) ||
      (item.size != null && (typeof item.size !== 'number' || !Number.isSafeInteger(item.size) || item.size < 0))
    ) {
      throw new Error('ZPan object list response is invalid.')
    }
    return {
      id: item.id,
      name: item.name,
      parent,
      size: item.size ?? 0,
      updatedAt:
        typeof item.updatedAt === 'string' && Number.isFinite(Date.parse(item.updatedAt)) && item.size != null
          ? item.updatedAt
          : undefined,
      isFolder: item.dirtype !== 0,
    }
  })
  return { items, nextPageToken: value.nextPageToken ?? null }
}

function expectObjectMatter(value: unknown): ZpanObjectMatter {
  if (!isRecord(value) || typeof value.id !== 'string' || typeof value.name !== 'string') {
    throw new Error('ZPan object response is invalid.')
  }
  const upload = value.upload === undefined || value.upload === null ? null : expectObjectUploadSession(value.upload)
  const etag = typeof value.etag === 'string' ? value.etag : null
  return { id: value.id, name: value.name, etag, upload }
}

function expectObjectUploadSession(value: unknown): ZpanObjectUploadSession {
  if (
    !isRecord(value) ||
    typeof value.sessionId !== 'string' ||
    (value.mode !== 'single' && value.mode !== 'multipart') ||
    typeof value.partSize !== 'number' ||
    typeof value.partCount !== 'number' ||
    typeof value.expiresAt !== 'string' ||
    typeof value.presignedExpiresAt !== 'string' ||
    !Array.isArray(value.parts)
  ) {
    throw new Error('ZPan upload session payload is invalid.')
  }
  return {
    sessionId: value.sessionId,
    uploadId: typeof value.uploadId === 'string' ? value.uploadId : null,
    mode: value.mode,
    partSize: value.partSize,
    partCount: value.partCount,
    expiresAt: value.expiresAt,
    presignedExpiresAt: value.presignedExpiresAt,
    requiredHeaders: toStringRecord(value.requiredHeaders),
    parts: value.parts.map(expectUploadPartGrant),
  }
}

function expectPresignedParts(value: unknown): ZpanPresignObjectPartsResult {
  if (
    !isRecord(value) ||
    (value.mode !== 'single' && value.mode !== 'multipart') ||
    typeof value.partSize !== 'number' ||
    typeof value.partCount !== 'number' ||
    typeof value.presignedExpiresAt !== 'string' ||
    !Array.isArray(value.parts)
  ) {
    throw new Error('ZPan presigned parts payload is invalid.')
  }
  return {
    uploadId: typeof value.uploadId === 'string' ? value.uploadId : null,
    mode: value.mode,
    partSize: value.partSize,
    partCount: value.partCount,
    presignedExpiresAt: value.presignedExpiresAt,
    requiredHeaders: toStringRecord(value.requiredHeaders),
    parts: value.parts.map(expectUploadPartGrant),
  }
}

function expectUploadPartGrant(value: unknown): ZpanUploadPartGrant {
  if (
    !isRecord(value) ||
    typeof value.partNumber !== 'number' ||
    typeof value.url !== 'string' ||
    typeof value.expiresAt !== 'string' ||
    typeof value.offset !== 'number' ||
    typeof value.length !== 'number'
  ) {
    throw new Error('ZPan upload part grant payload is invalid.')
  }
  return {
    partNumber: value.partNumber,
    url: value.url,
    expiresAt: value.expiresAt,
    headers: toStringRecord(value.headers),
    offset: value.offset,
    length: value.length,
  }
}

function toStringRecord(value: unknown): Record<string, string> {
  if (!isRecord(value)) return {}
  const out: Record<string, string> = {}
  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry === 'string') out[key] = entry
  }
  return out
}

function getErrorMessage(error: unknown, fallbackMessage: string) {
  if (typeof error === 'string') return `${fallbackMessage}: ${error}`
  if (error instanceof Error) return `${fallbackMessage}: ${error.message}`
  const apiMessage = getApiErrorMessage(error)
  if (apiMessage) return `${fallbackMessage}: ${apiMessage}`
  return fallbackMessage
}

function getApiErrorMessage(value: unknown): string | null {
  if (typeof value !== 'object' || value === null || !('error' in value)) return null
  const { error } = value as { error: unknown }
  if (typeof error === 'object' && error !== null && 'message' in error) {
    const { message } = error as { message: unknown }
    if (typeof message === 'string') return message
  }
  return null
}
