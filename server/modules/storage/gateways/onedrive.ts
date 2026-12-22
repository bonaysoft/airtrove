import type { DownloadUploadPartGrant, StorageScanFileMedia } from '@shared/types/storage'
import { z } from 'zod'
import type { StorageChange, StorageConfig, StorageFolder, StorageGateway } from '../ports'
import { joinPath, listingFetch, trimPath, walkFolders } from './folder-walk'

const DEFAULT_GRAPH_ENDPOINT = 'https://graph.microsoft.com'
const DEFAULT_TENANT_ID = 'common'
const GRAPH_SCOPES = 'https://graph.microsoft.com/Files.ReadWrite offline_access'

const graphItem = z
  .object({
    id: z.string().regex(/\S/u),
    name: z
      .string()
      .regex(/\S/u)
      .refine((name) => !name.includes('/') && name !== '.' && name !== '..'),
    size: z.number().int().nonnegative().nullish(),
    folder: z.object({}).nullish(),
    file: z.object({}).nullish(),
    video: z
      .object({
        width: z.number().nullish(),
        height: z.number().nullish(),
        duration: z.number().nullish(),
        fourCC: z.string().nullish(),
        audioFormat: z.string().nullish(),
        audioChannels: z.number().nullish(),
      })
      .nullish(),
    eTag: z.string().nullish(),
    cTag: z.string().nullish(),
  })
  .refine((item) => Boolean(item.folder) !== Boolean(item.file))
const graphListing = z.object({ value: z.array(graphItem), '@odata.nextLink': z.unknown().optional() })

export class OneDriveStorageError extends Error {
  constructor(
    message: string,
    readonly status?: number,
    options?: ErrorOptions,
  ) {
    super(message, options)
    this.name = 'OneDriveStorageError'
  }
}

export function createOneDriveStorageGateway(
  fetchImpl: typeof fetch = (input, init) => globalThis.fetch(input, init),
  now: () => Date = () => new Date(),
): StorageGateway {
  return {
    uploadMode: 'content_range',
    async probe(config) {
      const accessToken = await exchangeRefreshToken(fetchImpl, config)
      const base = graphBaseUrl(config)
      const drivePath = resolveDrivePath(config.bucket)
      const response = await fetchImpl(`${base}/v1.0/${drivePath}?$select=id,driveType`, {
        method: 'GET',
        headers: { Authorization: `Bearer ${accessToken}` },
      })
      if (!response.ok) {
        throw new OneDriveStorageError(`OneDrive probe failed with HTTP ${response.status}.`, response.status)
      }
    },

    async readQuota(config) {
      const accessToken = await exchangeRefreshToken(fetchImpl, config)
      const drive = await graphJson<{ quota?: { total?: number; used?: number } }>(
        fetchImpl,
        accessToken,
        `${graphBaseUrl(config)}/v1.0/${resolveDrivePath(config.bucket)}?$select=quota`,
        'OneDrive quota',
      )
      if (!drive.quota?.total) return null
      return { totalBytes: drive.quota.total, usedBytes: drive.quota.used ?? 0 }
    },

    async createMultipartUpload(config, input) {
      const accessToken = await exchangeRefreshToken(fetchImpl, config)
      const base = graphBaseUrl(config)
      const drivePath = resolveDrivePath(config.bucket)
      const encodedPath = encodeGraphItemPath(input.objectKey)
      const response = await fetchImpl(`${base}/v1.0/${drivePath}/root:/${encodedPath}:/createUploadSession`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          item: {
            '@microsoft.graph.conflictBehavior': 'replace',
            name: input.fileName,
          },
        }),
      })
      if (!response.ok) {
        throw new OneDriveStorageError(
          `OneDrive createUploadSession failed with HTTP ${response.status}.`,
          response.status,
        )
      }
      const payload = (await response.json()) as { uploadUrl?: unknown; expirationDateTime?: unknown }
      if (typeof payload.uploadUrl !== 'string' || !payload.uploadUrl.trim()) {
        throw new OneDriveStorageError('OneDrive createUploadSession response did not include uploadUrl.')
      }
      const expiresAt =
        typeof payload.expirationDateTime === 'string' && !Number.isNaN(Date.parse(payload.expirationDateTime))
          ? Date.parse(payload.expirationDateTime)
          : undefined
      return {
        providerUploadId: payload.uploadUrl.trim(),
        ...(expiresAt ? { expiresAt } : {}),
      }
    },

    async presignUploadPart(_config, input): Promise<DownloadUploadPartGrant> {
      const issuedAt = now()
      const expiresIn = Math.max(60, Math.min(3600, Math.trunc(input.expiresInSeconds)))
      const { start, end, length } = byteRangeForPart(input.partNumber, input.partSizeBytes, input.totalBytes)
      return {
        partNumber: input.partNumber,
        url: input.providerUploadId,
        method: 'PUT',
        expiresAt: issuedAt.getTime() + expiresIn * 1000,
        headers: {
          'Content-Range': `bytes ${start}-${end}/${input.totalBytes}`,
        },
        offset: start,
        length,
      }
    },

    async completeMultipartUpload(_config, input) {
      const sorted = [...input.parts].sort((a, b) => a.partNumber - b.partNumber)
      const last = sorted.at(-1)
      return { etag: last?.etag ?? null }
    },

    async abortMultipartUpload(_config, input) {
      const response = await fetchImpl(input.providerUploadId, { method: 'DELETE' })
      if (!response.ok && response.status !== 404 && response.status !== 410) {
        throw new OneDriveStorageError(
          `OneDrive abort upload session failed with HTTP ${response.status}.`,
          response.status,
        )
      }
    },

    async createDownloadLink(config, input) {
      const accessToken = await exchangeRefreshToken(fetchImpl, config)
      const drive = `${graphBaseUrl(config)}/v1.0/${resolveDrivePath(config.bucket)}`
      const payload = await graphJson<{ '@microsoft.graph.downloadUrl'?: string }>(
        fetchImpl,
        accessToken,
        `${drive}/root:/${encodeGraphItemPath(input.objectKey)}?$select=id,@microsoft.graph.downloadUrl`,
        'OneDrive get item',
      )
      const url = payload['@microsoft.graph.downloadUrl']
      if (!url) throw new OneDriveStorageError('OneDrive item response did not include a download URL.')
      return url
    },

    async startChanges(config, root) {
      const graph = await deltaSession(fetchImpl, config, root)
      const page = await graph.page(`${graph.drive}/root/delta?token=latest`)
      if (page.value.length || !page['@odata.deltaLink'] || page['@odata.nextLink'])
        throw new OneDriveStorageError('OneDrive returned an invalid starting checkpoint.')
      return JSON.stringify({ ...graph.scope, link: graphPage(page['@odata.deltaLink'], graph.drive) })
    },

    async readChanges(config, root, checkpoint) {
      try {
        const saved = checkpointSchema.parse(JSON.parse(checkpoint))
        const graph = await deltaSession(fetchImpl, config, root)
        if (
          saved.driveId !== graph.scope.driveId ||
          saved.rootId !== graph.scope.rootId ||
          saved.path !== graph.scope.path
        )
          return null
        let url = graphPage(saved.link, graph.drive)
        const seen = new Set<string>()
        const changes = new Map<string, StorageChange>()
        let total = 0
        while (url && !seen.has(url) && seen.size < 10) {
          seen.add(url)
          const page = await graph.page(url)
          total += page.value.length
          if (total > 1000) return null
          for (const item of page.value) {
            if (item.id === saved.rootId) return null
            if (item.deleted) {
              changes.set(item.id, { id: item.id, removed: true })
              continue
            }
            const parsed = graphItem.parse(item)
            const parent = item.parentReference
            if (!parent?.id || (parent.driveId && parent.driveId !== saved.driveId) || item.remoteItem) return null
            changes.set(item.id, {
              id: item.id,
              removed: false,
              name: parsed.name,
              parentId: parent.id,
              folder: Boolean(parsed.folder),
              ...(parsed.file && { file: graphFile(parsed, '') }),
            })
          }
          const next = graphPage(page['@odata.nextLink'], graph.drive)
          const link = graphPage(page['@odata.deltaLink'], graph.drive)
          if (link) {
            if (next || (total && seen.has(link))) return null
            return { checkpoint: JSON.stringify({ ...graph.scope, link }), changes: [...changes.values()] }
          }
          url = next
        }
        return null
      } catch {
        return null
      }
    },

    async listFiles(config, input) {
      const fetchPage = listingFetch(fetchImpl)
      const accessToken = await exchangeRefreshToken(fetchPage, config)
      const drive = `${graphBaseUrl(config)}/v1.0/${resolveDrivePath(config.bucket)}`
      const folders: { id: string; path: string }[] = []
      if (!input.cursor && input.checkpoint) {
        let saved: z.infer<typeof checkpointSchema>
        try {
          saved = checkpointSchema.parse(JSON.parse(input.checkpoint))
        } catch (cause) {
          throw new OneDriveStorageError('OneDrive checkpoint is invalid.', undefined, { cause })
        }
        folders.push({ id: saved.rootId, path: trimPath(input.path) })
      }
      const batch = await walkFolders(
        trimPath(input.path),
        input.cursor,
        async (folder, page) => {
          const children = folder ? `root:/${encodeGraphItemPath(folder)}:/children` : 'root/children'
          const url =
            graphPage(page, drive) ?? `${drive}/${children}?$select=id,name,size,folder,file,video,eTag,cTag&$top=100`
          const payload = graphListing.safeParse(await graphJson(fetchPage, accessToken, url, 'OneDrive list children'))
          if (!payload.success) throw new OneDriveStorageError('OneDrive returned an invalid file listing.')
          const items = payload.data.value
          const childrenFolders = items
            .filter((item) => item.folder)
            .map((item) => ({ id: item.id, path: joinPath(folder, item.name) }))
          folders.push(...childrenFolders)
          return {
            files: items.filter((item) => item.file).map((item) => graphFile(item, folder)),
            folders: childrenFolders.map((child) => child.path),
            next: graphPage(payload.data['@odata.nextLink'], drive),
          }
        },
        now,
      )
      return { ...batch, folders }
    },

    async listFolders(config, input) {
      const accessToken = await exchangeRefreshToken(fetchImpl, config)
      const drive = `${graphBaseUrl(config)}/v1.0/${resolveDrivePath(config.bucket)}`
      const parent = trimPath(input.parent)
      const first = `${drive}/${parent ? `root:/${encodeGraphItemPath(parent)}:/children` : 'root/children'}?$select=id,name,folder&$top=200`
      const folders: StorageFolder[] = []
      let url: string | null = first
      while (url) {
        const payload: { value?: Array<{ name: string; folder?: unknown }>; '@odata.nextLink'?: string } =
          await graphJson(fetchImpl, accessToken, url, 'OneDrive list folders')
        for (const item of payload.value ?? []) {
          if (item.folder) folders.push({ name: item.name, locator: joinPath(parent, item.name) })
        }
        const next = graphPage(payload['@odata.nextLink'], drive)
        if (next === url) throw new OneDriveStorageError('OneDrive returned a repeated pagination URL.')
        url = next
      }
      return folders
    },

    async locateUpload(config, objectKey) {
      const accessToken = await exchangeRefreshToken(fetchImpl, config)
      const drive = `${graphBaseUrl(config)}/v1.0/${resolveDrivePath(config.bucket)}`
      const response = await fetchImpl(`${drive}/root:/${encodeGraphItemPath(objectKey)}?$select=id`, {
        headers: { Authorization: `Bearer ${accessToken}` },
      })
      if (response.status === 404) return null
      if (!response.ok) {
        throw new OneDriveStorageError(`OneDrive get item failed with HTTP ${response.status}.`, response.status)
      }
      return objectKey
    },

    // [spec: storages/stored-file-removed]
    async removeFile(config, file) {
      const accessToken = await exchangeRefreshToken(fetchImpl, config)
      const drive = `${graphBaseUrl(config)}/v1.0/${resolveDrivePath(config.bucket)}`
      const response = await fetchImpl(
        `${drive}/root:/${encodeGraphItemPath(file.objectKey)}?$select=id,size,file,folder`,
        { headers: { Authorization: `Bearer ${accessToken}` } },
      )
      if (response.status === 404) return
      if (!response.ok) {
        throw new OneDriveStorageError(`OneDrive get item failed with HTTP ${response.status}.`, response.status)
      }
      let item: { id?: unknown; size?: unknown; file?: unknown; folder?: unknown }
      try {
        item = (await response.json()) as typeof item
      } catch (cause) {
        throw new OneDriveStorageError('OneDrive get item response was not valid JSON.', response.status, { cause })
      }
      if (typeof item.id !== 'string' || !item.id.trim()) {
        throw new OneDriveStorageError('OneDrive get item response did not include an id.')
      }
      if (!item.file) return
      const isTheFile = 'fileId' in file ? item.id === file.fileId : item.size === file.sizeBytes
      if (!isTheFile) return
      const deletion = await fetchImpl(`${drive}/items/${encodeURIComponent(item.id)}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${accessToken}` },
      })
      if (!deletion.ok && deletion.status !== 404) {
        throw new OneDriveStorageError(`OneDrive delete item failed with HTTP ${deletion.status}.`, deletion.status)
      }
    },
  }
}

function graphPage(page: unknown, drive: string): string | null {
  if (page == null) return null
  if (typeof page === 'string' && z.url().safeParse(page).success) {
    const url = URL.parse(page)
    const base = URL.parse(drive)
    if (
      url &&
      base &&
      url.protocol === base.protocol &&
      url.origin === base.origin &&
      !url.username &&
      !url.password &&
      !url.hash
    )
      return page
  }
  throw new OneDriveStorageError('OneDrive returned an invalid pagination URL.')
}

async function graphJson<T>(fetchImpl: typeof fetch, accessToken: string, url: string, operation: string): Promise<T> {
  const response = await fetchImpl(url, { headers: { Authorization: `Bearer ${accessToken}` } })
  if (!response.ok) {
    throw new OneDriveStorageError(`${operation} failed with HTTP ${response.status}.`, response.status)
  }
  try {
    return (await response.json()) as T
  } catch (cause) {
    throw new OneDriveStorageError(`${operation} returned invalid JSON.`, response.status, { cause })
  }
}

export const oneDriveStorageGateway: StorageGateway = createOneDriveStorageGateway()

async function exchangeRefreshToken(fetchImpl: typeof fetch, config: StorageConfig): Promise<string> {
  const clientId = config.credentials.clientId?.trim()
  const refreshToken = config.credentials.refreshToken?.trim()
  if (!clientId || !refreshToken) {
    throw new OneDriveStorageError('OneDrive credentials require clientId and refreshToken.')
  }
  const tenantId = config.credentials.tenantId?.trim() || DEFAULT_TENANT_ID
  const tokenEndpoint =
    config.credentials.tokenEndpoint?.trim() ||
    `https://login.microsoftonline.com/${encodeURIComponent(tenantId)}/oauth2/v2.0/token`
  const form = new URLSearchParams({
    grant_type: 'refresh_token',
    client_id: clientId,
    refresh_token: refreshToken,
    scope: GRAPH_SCOPES,
  })
  if (config.credentials.clientSecret?.trim()) {
    form.set('client_secret', config.credentials.clientSecret.trim())
  }
  const response = await fetchImpl(tokenEndpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: form.toString(),
  })
  if (!response.ok) {
    throw new OneDriveStorageError(
      `Microsoft Graph OAuth token exchange failed with HTTP ${response.status}.`,
      response.status,
    )
  }
  const payload = (await response.json()) as { access_token?: unknown }
  if (typeof payload.access_token !== 'string' || !payload.access_token.trim()) {
    throw new OneDriveStorageError('Microsoft Graph OAuth token response did not include access_token.')
  }
  return payload.access_token.trim()
}

function graphBaseUrl(config: StorageConfig): string {
  return (config.endpoint || DEFAULT_GRAPH_ENDPOINT).trim().replace(/\/+$/u, '')
}

function resolveDrivePath(bucket: string): string {
  const trimmed = bucket.trim().replace(/^\/+|\/+$/gu, '')
  if (!trimmed || trimmed === 'me/drive' || trimmed === 'default') return 'me/drive'
  if (trimmed.startsWith('drives/') || trimmed.startsWith('users/') || trimmed.startsWith('sites/')) {
    return trimmed
  }
  return `drives/${encodeURIComponent(trimmed)}`
}

function encodeGraphItemPath(objectKey: string): string {
  return objectKey
    .replace(/^\/+|\/+$/gu, '')
    .split('/')
    .filter(Boolean)
    .map((segment) => encodeURIComponent(segment))
    .join('/')
}

function byteRangeForPart(
  partNumber: number,
  partSizeBytes: number,
  totalBytes: number,
): { start: number; end: number; length: number } {
  const start = (partNumber - 1) * partSizeBytes
  const end = Math.min(partNumber * partSizeBytes, totalBytes) - 1
  if (start < 0 || end < start) {
    throw new OneDriveStorageError(`Part ${partNumber} is outside totalBytes (${totalBytes}).`)
  }
  return { start, end, length: end - start + 1 }
}

function graphRevision(item: z.infer<typeof graphItem>) {
  const tag = item.eTag?.trim() ? item.eTag : item.cTag
  if (!tag?.trim()) return {}
  const field = tag !== item.eTag ? 'cTag' : 'eTag'
  return { revision: JSON.stringify(['onedrive', item.id, field, tag]) }
}

function graphMedia(video: NonNullable<z.infer<typeof graphItem>['video']>): StorageScanFileMedia {
  return {
    width: video.width || null,
    height: video.height || null,
    durationSeconds: video.duration ? Math.round(video.duration / 1000) : null,
    videoCodec: video.fourCC?.trim() || null,
    audioCodec: video.audioFormat?.trim() || null,
    audioChannels: video.audioChannels || null,
  }
}

const identifier = z.string().regex(/\S/u)
const checkpointSchema = z.object({ driveId: identifier, rootId: identifier, path: z.string(), link: identifier })
const deltaPage = z.object({
  value: z.array(
    z
      .object({
        id: identifier,
        deleted: z.object({}).nullish(),
        parentReference: z.object({ id: identifier.optional(), driveId: identifier.optional() }).nullish(),
        remoteItem: z.unknown().optional(),
      })
      .passthrough(),
  ),
  '@odata.nextLink': identifier.optional(),
  '@odata.deltaLink': identifier.optional(),
})

async function deltaSession(fetchImpl: typeof fetch, config: StorageConfig, root: string) {
  const request = listingFetch(fetchImpl)
  const token = await exchangeRefreshToken(request, config)
  const drive = `${graphBaseUrl(config)}/v1.0/${resolveDrivePath(config.bucket)}`
  const path = trimPath(root)
  const target = path ? `root:/${encodeGraphItemPath(path)}` : 'root'
  const folder = z
    .object({ id: identifier, folder: z.object({}), parentReference: z.object({ driveId: identifier }).optional() })
    .parse(
      await graphJson(request, token, `${drive}/${target}?$select=id,folder,parentReference`, 'OneDrive scan root'),
    )
  const driveId =
    folder.parentReference?.driveId ??
    z.object({ id: identifier }).parse(await graphJson(request, token, `${drive}?$select=id`, 'OneDrive drive')).id
  return {
    drive,
    scope: { driveId, rootId: folder.id, path },
    async page(url: string) {
      const response = await request(url, {
        headers: { Authorization: `Bearer ${token}`, deltaExcludeParent: 'true' },
        redirect: 'manual',
      })
      if (!response.ok)
        throw new OneDriveStorageError(`OneDrive delta failed with HTTP ${response.status}.`, response.status)
      try {
        return deltaPage.parse(await response.json())
      } catch (cause) {
        throw new OneDriveStorageError('OneDrive returned an invalid change page.', response.status, { cause })
      }
    },
  }
}

function graphFile(item: z.infer<typeof graphItem>, folder: string) {
  return {
    objectId: item.id,
    key: joinPath(folder, item.name),
    name: item.name,
    sizeBytes: item.size ?? 0,
    ...graphRevision(item),
    ...(item.video ? { media: graphMedia(item.video) } : {}),
  }
}
