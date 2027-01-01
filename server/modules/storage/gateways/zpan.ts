import type { DownloadUploadPartGrant } from '@shared/types/storage'
import type { StorageChange, StorageConfig, StorageFolder, StorageGateway, StoredFile } from '../ports'
import { baseName, joinPath, listingFetch, trimPath, walkFolders } from './folder-walk'
import { ZpanClient, type ZpanObjectEntry, type ZpanUploadPartGrant } from './zpan-client'

const DEFAULT_GRANT_TTL_MS = 15 * 60 * 1000

export class ZpanStorageError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'ZpanStorageError'
  }
}

interface ZpanProviderUploadRef {
  objectId: string
  sessionId: string | null
  instant?: boolean
}

export function createZpanStorageGateway(
  fetchImpl: typeof fetch = (input, init) => globalThis.fetch(input, init),
  now: () => Date = () => new Date(),
): StorageGateway {
  const clientFor = (config: StorageConfig, request = fetchImpl) => {
    if (!config.session) {
      throw new ZpanStorageError('The ZPan storage is not authorized; authorize it again in Admin › Storages.')
    }
    return new ZpanClient(config.endpoint, config.session, request)
  }

  return {
    async probe(config) {
      await clientFor(config).probeStorage()
    },

    async readQuota(config) {
      const { quota, used } = await clientFor(config).getMyQuota()
      if (!(quota > 0)) return null
      return { totalBytes: quota, usedBytes: Math.max(0, used) }
    },

    async createMultipartUpload(config, input) {
      const client = clientFor(config)
      const key = trimPath(input.objectKey)
      const name = baseName(key)
      const parent = parentPath(key, name)
      await ensureFolder(client, parent)
      const created = await client.createObjectUpload({
        name,
        size: input.totalBytes,
        type: input.contentType ?? undefined,
        parent,
        onConflict: 'replace',
      })

      if (!created.upload) {
        return {
          providerUploadId: encodeUploadRef({ objectId: created.id, sessionId: null, instant: true }),
          partCount: 1,
          instant: true,
          resultEtag: created.etag ?? created.id,
        }
      }

      const initialParts = created.upload.parts.map((part) =>
        toPartGrant(part, created.upload?.requiredHeaders ?? {}, now()),
      )
      return {
        providerUploadId: encodeUploadRef({
          objectId: created.id,
          sessionId: created.upload.sessionId,
          instant: false,
        }),
        partSizeBytes: created.upload.partSize,
        partCount: created.upload.partCount,
        initialParts,
        expiresAt: parseTimestampMs(created.upload.expiresAt, now().getTime() + 24 * 60 * 60 * 1000),
      }
    },

    async presignUploadPart(config, input): Promise<DownloadUploadPartGrant> {
      const grants = await presignParts(clientFor(config), input.providerUploadId, [input.partNumber], now())
      const match = grants.find((grant) => grant.partNumber === input.partNumber)
      if (!match) {
        throw new ZpanStorageError(`ZPan did not return a presigned grant for part ${input.partNumber}.`)
      }
      return match
    },

    async presignUploadParts(config, input): Promise<DownloadUploadPartGrant[]> {
      return presignParts(clientFor(config), input.providerUploadId, input.partNumbers, now())
    },

    async completeMultipartUpload(config, input) {
      const ref = decodeUploadRef(input.providerUploadId)
      if (ref.instant || !ref.sessionId) {
        return { etag: ref.objectId }
      }
      const completed = await clientFor(config).completeObjectUpload(ref.objectId, ref.sessionId, input.parts)
      return { etag: completed.etag ?? completed.id }
    },

    async abortMultipartUpload(config, input) {
      const ref = decodeUploadRef(input.providerUploadId)
      if (ref.instant || !ref.sessionId) return
      await clientFor(config).abortObjectUpload(ref.objectId, ref.sessionId)
    },

    async createDownloadLink(config, input) {
      const client = clientFor(config)
      const id = await findFileId(client, input.objectKey)
      if (!id) throw new ZpanStorageError(`ZPan file not found: ${input.objectKey}`)
      return client.getObjectDownloadUrl(id)
    },

    async startChanges(config) {
      try {
        const page = await clientFor(config, listingFetch(fetchImpl)).objectChanges()
        return page.items.length === 0 && page.nextCheckpoint ? page.nextCheckpoint : ''
      } catch {
        return ''
      }
    },

    async readChanges(config, root, checkpoint) {
      try {
        return await readChanges(clientFor(config, listingFetch(fetchImpl)), trimPath(root), checkpoint)
      } catch {
        return null
      }
    },

    async listFiles(config, input) {
      const client = clientFor(config, listingFetch(fetchImpl))
      const folders: { id: string; path: string }[] = []
      const batch = await walkFolders(
        trimPath(input.path),
        input.cursor,
        async (parent, page) => {
          if (input.checkpoint && !page) folders.push({ id: folderId(parent), path: parent })
          const result = await client.listObjects({ parent, pageToken: page })
          return {
            files: result.items.filter((item) => !item.isFolder).map((item) => storedFile(item, !!input.checkpoint)),
            folders: result.items.filter((item) => item.isFolder).map((item) => joinPath(parent, item.name)),
            next: result.nextPageToken,
          }
        },
        now,
      )
      return input.checkpoint ? { ...batch, folders } : batch
    },

    async locateUpload(config, objectKey) {
      const key = trimPath(objectKey)
      return (await findFileId(clientFor(config), key)) ? key : null
    },

    async listFolders(config, input): Promise<StorageFolder[]> {
      const client = clientFor(config)
      const parent = trimPath(input.parent)
      const folders: StorageFolder[] = []
      let pageToken: string | null = null
      do {
        const result = await client.listObjects({ parent, pageToken })
        for (const item of result.items) {
          if (item.isFolder) folders.push({ name: item.name, locator: joinPath(parent, item.name) })
        }
        pageToken = result.nextPageToken
      } while (pageToken)
      return folders
    },
  }
}

export const zpanStorageGateway: StorageGateway = createZpanStorageGateway()

function folderId(path: string) {
  return `folder:${path}`
}

function storedFile(item: ZpanObjectEntry, indexed: boolean): StoredFile {
  return {
    key: joinPath(item.parent, item.name),
    name: item.name,
    sizeBytes: item.size,
    ...(indexed && { objectId: item.id }),
    ...(item.updatedAt && { revision: JSON.stringify([item.id, item.updatedAt, item.size]) }),
  }
}

async function readChanges(client: ZpanClient, root: string, checkpoint: string) {
  const seen = new Set<string>()
  const latest = new Map<string, Awaited<ReturnType<ZpanClient['objectChanges']>>['items'][number]['object']>()
  let token = checkpoint
  while (true) {
    if (seen.has(token) || seen.size >= 10) return null
    seen.add(token)
    const page = await client.objectChanges(token)
    for (const { id, object } of page.items) latest.set(id, object)
    if (page.nextCheckpoint) {
      checkpoint = page.nextCheckpoint
      break
    }
    token = page.nextPageToken!
  }
  const changes: StorageChange[] = []
  let lookups = 0
  for (const [id, object] of latest) {
    if (!object || object.kind === 'folder') return null
    const { parent, name } = object
    if (root && parent !== root && !parent.startsWith(`${root}/`)) {
      changes.push({ id, removed: true })
      continue
    }
    if (++lookups > 30) return null
    const { items, nextPageToken } = await client.listObjects({ parent, name })
    const item = items[0]
    if (nextPageToken || items.length !== 1 || !item || item.id !== id || item.name !== name || item.isFolder)
      return null
    changes.push({
      id,
      removed: false,
      parentId: folderId(parent),
      inScope: true,
      name,
      folder: false,
      file: storedFile(item, true),
    })
  }
  return { checkpoint, changes }
}

async function findFileId(client: ZpanClient, key: string): Promise<string | null> {
  const path = trimPath(key)
  const name = baseName(path)
  const result = await client.listObjects({ parent: parentPath(path, name), name })
  return result.items.find((item) => !item.isFolder)?.id ?? null
}

async function ensureFolder(client: ZpanClient, path: string): Promise<void> {
  let parent = ''
  for (const name of path ? path.split('/') : []) {
    const existing = await client.listObjects({ parent, name })
    if (!existing.items.some((item) => item.isFolder)) await client.createFolder(parent, name)
    parent = joinPath(parent, name)
  }
}

function parentPath(key: string, name: string): string {
  return key.slice(0, Math.max(0, key.length - name.length - 1))
}

async function presignParts(
  client: ZpanClient,
  providerUploadId: string,
  partNumbers: number[],
  now: Date,
): Promise<DownloadUploadPartGrant[]> {
  const ref = decodeUploadRef(providerUploadId)
  if (ref.instant || !ref.sessionId) return []
  const result = await client.presignObjectUploadParts(ref.objectId, ref.sessionId, partNumbers)
  return result.parts.map((part) => toPartGrant(part, result.requiredHeaders, now))
}

function toPartGrant(
  part: ZpanUploadPartGrant,
  requiredHeaders: Record<string, string>,
  now: Date,
): DownloadUploadPartGrant {
  const mergedHeaders = { ...requiredHeaders, ...part.headers }
  return {
    partNumber: part.partNumber,
    url: part.url,
    method: 'PUT',
    expiresAt: parseTimestampMs(part.expiresAt, now.getTime() + DEFAULT_GRANT_TTL_MS),
    ...(Object.keys(mergedHeaders).length > 0 ? { headers: mergedHeaders } : {}),
    offset: part.offset,
    length: part.length,
  }
}

function parseTimestampMs(raw: string, fallbackMs: number): number {
  const parsed = Date.parse(raw)
  return Number.isNaN(parsed) ? fallbackMs : parsed
}

function encodeUploadRef(ref: ZpanProviderUploadRef): string {
  return JSON.stringify(ref)
}

function decodeUploadRef(raw: string): ZpanProviderUploadRef {
  let parsed: Partial<ZpanProviderUploadRef> | null = null
  try {
    parsed = JSON.parse(raw) as Partial<ZpanProviderUploadRef>
  } catch {
    parsed = null
  }
  if (parsed && typeof parsed.objectId === 'string' && parsed.objectId) {
    return {
      objectId: parsed.objectId,
      sessionId: typeof parsed.sessionId === 'string' ? parsed.sessionId : null,
      instant: parsed.instant === true,
    }
  }
  throw new ZpanStorageError('Invalid ZPan upload session reference.')
}
