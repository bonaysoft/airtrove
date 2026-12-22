import type { DownloadUploadPartGrant } from '@shared/types/storage'
import { splitLibraryKey } from '../domain/library-root'
import type { StorageConfig, StorageFolder, StorageGateway, StoredFile } from '../ports'
import { baseName, joinPath, listingFetch, trimPath, walkFolders } from './folder-walk'
import {
  changeParams,
  type DriveFile,
  type DriveScope,
  driveAccount,
  driveRoot,
  FILE_FIELDS,
  FOLDER_MIME_TYPE,
  identifier,
  readDriveChanges,
  scanFile,
  storedFile,
} from './google-drive-scan'

const DEFAULT_API_ENDPOINT = 'https://www.googleapis.com'
const DEFAULT_TOKEN_ENDPOINT = 'https://oauth2.googleapis.com/token'

export class GoogleDriveStorageError extends Error {
  constructor(
    message: string,
    readonly status?: number,
    options?: ErrorOptions,
  ) {
    super(message, options)
    this.name = 'GoogleDriveStorageError'
  }
}

export function createGoogleDriveStorageGateway(
  fetchImpl: typeof fetch = (input, init) => globalThis.fetch(input, init),
  now: () => Date = () => new Date(),
): StorageGateway {
  async function scanDrive(config: StorageConfig) {
    const fetchPage = listingFetch(fetchImpl)
    const accessToken = await exchangeRefreshToken(fetchPage, config)
    return new DriveFiles(fetchPage, apiBaseUrl(config), accessToken)
  }

  return {
    uploadMode: 'content_range',
    async probe(config) {
      const accessToken = await exchangeRefreshToken(fetchImpl, config)
      const base = apiBaseUrl(config)
      const aboutResponse = await fetchImpl(`${base}/drive/v3/about?fields=user,storageQuota`, {
        method: 'GET',
        headers: { Authorization: `Bearer ${accessToken}` },
      })
      if (!aboutResponse.ok) {
        throw new GoogleDriveStorageError(
          `Google Drive probe failed with HTTP ${aboutResponse.status}.`,
          aboutResponse.status,
        )
      }

      const folderId = targetFolderId(config)
      if (folderId && folderId !== 'root') {
        const folderResponse = await fetchImpl(
          `${base}/drive/v3/files/${encodeURIComponent(folderId)}?fields=id,mimeType,trashed&supportsAllDrives=true`,
          {
            method: 'GET',
            headers: { Authorization: `Bearer ${accessToken}` },
          },
        )
        if (!folderResponse.ok) {
          throw new GoogleDriveStorageError(
            `Google Drive folder probe failed with HTTP ${folderResponse.status}.`,
            folderResponse.status,
          )
        }
        const folder = (await folderResponse.json()) as { mimeType?: string; trashed?: boolean }
        if (folder.trashed) {
          throw new GoogleDriveStorageError('Google Drive target folder is in trash.')
        }
        if (folder.mimeType && folder.mimeType !== FOLDER_MIME_TYPE) {
          throw new GoogleDriveStorageError('Google Drive target is not a folder.')
        }
      }
    },

    async readQuota(config) {
      const accessToken = await exchangeRefreshToken(fetchImpl, config)
      const response = await fetchImpl(`${apiBaseUrl(config)}/drive/v3/about?fields=storageQuota`, {
        method: 'GET',
        headers: { Authorization: `Bearer ${accessToken}` },
      })
      if (!response.ok) {
        throw new GoogleDriveStorageError(`Google Drive quota failed with HTTP ${response.status}.`, response.status)
      }
      const { storageQuota } = (await response.json()) as { storageQuota?: { limit?: string; usage?: string } }
      if (!storageQuota?.limit) return null
      return { totalBytes: Number(storageQuota.limit), usedBytes: Number(storageQuota.usage ?? 0) }
    },

    async createMultipartUpload(config, input) {
      const accessToken = await exchangeRefreshToken(fetchImpl, config)
      const base = apiBaseUrl(config)
      const { folderId, path } = drivePath(config, input.objectKey)
      const name = baseName(path)
      const drive = new DriveFiles(fetchImpl, base, accessToken)
      const folder = await drive.ensureFolder(folderId, parentPath(path, name))
      const existing = await drive.findFile(folder.id, name)
      const resource = existing ? `files/${encodeURIComponent(existing.id)}` : 'files'
      const metadata = existing ? {} : { name, ...(folder.id !== 'root' ? { parents: [folder.id] } : {}) }

      const response = await fetchImpl(
        `${base}/upload/drive/v3/${resource}?uploadType=resumable&supportsAllDrives=true`,
        {
          method: existing ? 'PATCH' : 'POST',
          headers: {
            Authorization: `Bearer ${accessToken}`,
            'Content-Type': 'application/json; charset=UTF-8',
            'X-Upload-Content-Type': input.contentType || 'application/octet-stream',
            'X-Upload-Content-Length': String(input.totalBytes),
          },
          body: JSON.stringify(metadata),
        },
      )
      if (!response.ok) {
        throw new GoogleDriveStorageError(
          `Google Drive initiate resumable upload failed with HTTP ${response.status}.`,
          response.status,
        )
      }
      const locationUri = response.headers.get('Location')?.trim()
      if (!locationUri) {
        throw new GoogleDriveStorageError('Google Drive resumable upload response did not include a Location URI.')
      }
      return { providerUploadId: locationUri }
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
        throw new GoogleDriveStorageError(
          `Google Drive abort resumable upload failed with HTTP ${response.status}.`,
          response.status,
        )
      }
    },

    async startChanges(config, root) {
      const drive = await scanDrive(config)
      const target = drivePath(config, root)
      const scope = await drive.scope(target.folderId, target.path)
      const result = (await drive.get('changes/startPageToken', changeParams(scope, 'startPageToken'))) as {
        startPageToken?: unknown
      } | null
      const token = identifier.safeParse(result?.startPageToken)
      if (!token.success) throw new GoogleDriveStorageError('Google Drive returned an invalid start page token.')
      return JSON.stringify({ ...scope, pageToken: token.data })
    },

    async readChanges(config, root, checkpoint) {
      try {
        const drive = await scanDrive(config)
        const target = drivePath(config, root)
        const scope = await drive.scope(target.folderId, target.path)
        return await readDriveChanges(scope, checkpoint, (params) => drive.get('changes', params))
      } catch {
        return null
      }
    },

    async listFiles(config, input) {
      const drive = await scanDrive(config)
      let root: { id: string; path: string }
      if (input.cursor) {
        root = { id: '', path: '' }
      } else {
        const trimmed = trimPath(input.path)
        const { folderId, path } = splitLibraryKey(trimmed)
        const resolved = await drive.resolveFolder(folderId ?? targetFolderId(config), path, true)
        root = { id: resolved.id, path: folderId ? [`folder-id:${folderId}`, path].filter(Boolean).join('/') : path }
      }
      if (root.id === 'root') root.id = (await drive.folderInfo(root.id)).id
      const locations = new Map<string, string>()
      const batch = await walkFolders(
        root,
        input.cursor,
        async (folder, page) => {
          locations.set(folder.id, folder.path)
          const result = await drive.list(`'${escapeQueryValue(folder.id)}' in parents and trashed = false`, page, 100)
          const files: StoredFile[] = []
          const folders: { id: string; path: string }[] = []
          for (const file of result.files) {
            verifyScanEntry(file)
            if (file.mimeType === FOLDER_MIME_TYPE) {
              const path = joinPath(folder.path, file.name)
              const previous = locations.get(file.id)
              if (previous === path) continue
              if (previous !== undefined)
                throw new GoogleDriveStorageError('Google Drive returned conflicting folder paths.')
              locations.set(file.id, path)
              folders.push({ id: file.id, path })
            } else {
              files.push(storedFile(file, folder.path))
            }
          }
          return { files, folders, next: result.nextPageToken }
        },
        now,
      )
      return { ...batch, folders: Array.from(locations, ([id, path]) => ({ id, path })) }
    },

    async listFolders(config, input) {
      const accessToken = await exchangeRefreshToken(fetchImpl, config)
      const drive = new DriveFiles(fetchImpl, apiBaseUrl(config), accessToken)
      const parent = input.parent.trim() || 'root'
      const folders: StorageFolder[] = []
      let page: string | null = null
      do {
        const result = await drive.list(
          `'${escapeQueryValue(parent)}' in parents and mimeType = '${FOLDER_MIME_TYPE}' and trashed = false`,
          page,
        )
        for (const file of result.files) {
          if (file.mimeType === FOLDER_MIME_TYPE) folders.push({ name: file.name, locator: file.id })
        }
        page = result.nextPageToken
      } while (page)
      return folders
    },

    async createDownloadRequest(config, input) {
      const accessToken = await exchangeRefreshToken(fetchImpl, config)
      const base = apiBaseUrl(config)
      const drive = new DriveFiles(fetchImpl, base, accessToken)
      const { folderId, path } = drivePath(config, input.objectKey)
      const name = baseName(path)
      const folder = await drive.resolveFolder(folderId, parentPath(path, name))
      const file = await drive.findFile(folder.id, name)
      if (!file) throw new GoogleDriveStorageError(`Google Drive file not found: ${path}`, 404)
      return {
        url: `${base}/drive/v3/files/${encodeURIComponent(file.id)}?alt=media&supportsAllDrives=true`,
        headers: { Authorization: `Bearer ${accessToken}` },
      }
    },

    async locateUpload(config, objectKey) {
      const accessToken = await exchangeRefreshToken(fetchImpl, config)
      const drive = new DriveFiles(fetchImpl, apiBaseUrl(config), accessToken)
      const key = trimPath(objectKey)
      const { folderId, path } = drivePath(config, key)
      const name = baseName(path)
      const folder = await drive.resolveFolder(folderId, parentPath(path, name)).catch((error: unknown) => {
        if (error instanceof GoogleDriveStorageError && error.status === 404) return null
        throw error
      })
      return folder && (await drive.findFile(folder.id, name)) ? key : null
    },

    // [spec: storages/stored-file-removed]
    async removeFile(config, file) {
      const accessToken = await exchangeRefreshToken(fetchImpl, config)
      const base = apiBaseUrl(config)
      const drive = new DriveFiles(fetchImpl, base, accessToken)
      const key = trimPath(file.objectKey)
      const { folderId, path } = drivePath(config, key)
      const name = baseName(path)
      const folder = await drive.resolveFolderForRemoval(folderId, parentPath(path, name))
      if (!folder) return
      const query = `name = '${escapeQueryValue(name)}' and '${escapeQueryValue(folder.id)}' in parents and mimeType != '${FOLDER_MIME_TYPE}' and trashed = false`
      const matches = (await drive.listAll(query)).filter((entry) => entry.name === name)
      if (matches.length === 0) return
      if (matches.length > 1) {
        throw new GoogleDriveStorageError('Google Drive has more than one file at that path; refusing to delete.')
      }
      const match = matches[0]
      const isTheFile =
        'fileId' in file ? match.id === file.fileId : match.size !== undefined && Number(match.size) === file.sizeBytes
      if (!isTheFile) return
      const response = await fetchImpl(
        `${base}/drive/v3/files/${encodeURIComponent(match.id)}?supportsAllDrives=true`,
        {
          method: 'PATCH',
          headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json; charset=UTF-8' },
          body: JSON.stringify({ trashed: true }),
        },
      )
      if (!response.ok) {
        throw new GoogleDriveStorageError(
          `Google Drive trash file failed with HTTP ${response.status}.`,
          response.status,
        )
      }
    },
  }
}

function verifyScanEntry(file: DriveFile) {
  if (!scanFile.safeParse(file).success)
    throw new GoogleDriveStorageError('Google Drive returned an incomplete file entry.')
}

class DriveFiles {
  constructor(
    private readonly fetchImpl: typeof fetch,
    private readonly base: string,
    private readonly accessToken: string,
  ) {}

  async get(resource: string, params: URLSearchParams): Promise<unknown> {
    const response = await this.fetchImpl(`${this.base}/drive/v3/${resource}?${params}`, {
      headers: { Authorization: `Bearer ${this.accessToken}` },
    })
    if (response.status !== 200) {
      throw new GoogleDriveStorageError(
        `Google Drive metadata request failed with HTTP ${response.status}.`,
        response.status,
      )
    }
    return response.json()
  }

  async folderInfo(id: string) {
    const result = driveRoot.safeParse(
      await this.get(
        `files/${encodeURIComponent(id)}`,
        new URLSearchParams({
          fields: 'id,driveId,mimeType,trashed',
          supportsAllDrives: 'true',
        }),
      ),
    )
    if (!result.success || (id !== 'root' && result.data.id !== id)) {
      throw new GoogleDriveStorageError('Google Drive could not verify the scan root.')
    }
    return result.data
  }

  async scope(rootId: string, path: string): Promise<DriveScope> {
    const folder = await this.resolveFolder(rootId, path, true)
    const root = await this.folderInfo(folder.id)
    const account = driveAccount.safeParse(
      await this.get('about', new URLSearchParams({ fields: 'user(permissionId)' })),
    )
    if (!account.success) throw new GoogleDriveStorageError('Google Drive could not verify the account.')
    return { rootId: root.id, driveId: root.driveId ?? null, permissionId: account.data.user.permissionId }
  }

  async list(query: string, pageToken: string | null, pageSize = 200) {
    const params = new URLSearchParams({
      q: query,
      fields: `nextPageToken,incompleteSearch,files(${FILE_FIELDS})`,
      pageSize: String(pageSize),
      supportsAllDrives: 'true',
      includeItemsFromAllDrives: 'true',
    })
    if (pageToken) params.set('pageToken', pageToken)
    const response = await this.fetchImpl(`${this.base}/drive/v3/files?${params}`, {
      headers: { Authorization: `Bearer ${this.accessToken}` },
    })
    if (!response.ok) {
      throw new GoogleDriveStorageError(`Google Drive list files failed with HTTP ${response.status}.`, response.status)
    }
    const payload = (await response.json()) as {
      files?: DriveFile[]
      nextPageToken?: string
      incompleteSearch?: boolean
    }
    if (!payload || payload.incompleteSearch || !Array.isArray(payload.files)) {
      throw new GoogleDriveStorageError('Google Drive returned an incomplete file listing.')
    }
    return { files: payload.files, nextPageToken: payload.nextPageToken ?? null }
  }

  async listAll(query: string): Promise<DriveFile[]> {
    const files: DriveFile[] = []
    let page: string | null = null
    do {
      const result = await this.list(query, page)
      files.push(...result.files)
      page = result.nextPageToken
    } while (page)
    return files
  }

  async resolveFolderForRemoval(rootId: string, path: string): Promise<{ id: string; path: string } | null> {
    let id = rootId
    for (const name of path ? path.split('/') : []) {
      const matches = (
        await this.listAll(
          `name = '${escapeQueryValue(name)}' and '${escapeQueryValue(id)}' in parents and mimeType = '${FOLDER_MIME_TYPE}' and trashed = false`,
        )
      ).filter((entry) => entry.name === name)
      if (matches.length === 0) return null
      if (matches.length > 1) {
        throw new GoogleDriveStorageError('Google Drive folder path is ambiguous; refusing to delete.')
      }
      id = matches[0].id
    }
    return { id, path }
  }

  async findFile(folderId: string, name: string): Promise<DriveFile | null> {
    const query = `name = '${escapeQueryValue(name)}' and '${escapeQueryValue(folderId)}' in parents and mimeType != '${FOLDER_MIME_TYPE}' and trashed = false`
    let page: string | null = null
    let found: DriveFile | null = null
    do {
      const result = await this.list(query, page)
      for (const file of result.files) {
        if (!found || file.id < found.id) found = file
      }
      page = result.nextPageToken
    } while (page)
    return found
  }

  async ensureFolder(rootId: string, path: string): Promise<{ id: string }> {
    let id = rootId
    for (const name of path ? path.split('/') : []) {
      const result = await this.list(
        `name = '${escapeQueryValue(name)}' and '${id}' in parents and mimeType = '${FOLDER_MIME_TYPE}' and trashed = false`,
        null,
      )
      id = result.files[0]?.id ?? (await this.createFolder(id, name))
    }
    return { id }
  }

  private async createFolder(parentId: string, name: string): Promise<string> {
    const response = await this.fetchImpl(`${this.base}/drive/v3/files?fields=id&supportsAllDrives=true`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${this.accessToken}`, 'Content-Type': 'application/json; charset=UTF-8' },
      body: JSON.stringify({ name, mimeType: FOLDER_MIME_TYPE, parents: [parentId] }),
    })
    if (!response.ok) {
      throw new GoogleDriveStorageError(
        `Google Drive create folder failed with HTTP ${response.status}.`,
        response.status,
      )
    }
    const payload = (await response.json()) as { id?: string }
    if (!payload.id) throw new GoogleDriveStorageError('Google Drive create folder response did not include an id.')
    return payload.id
  }

  async resolveFolder(rootId: string, path: string, scan = false): Promise<{ id: string; path: string }> {
    let id = rootId
    for (const name of path ? path.split('/') : []) {
      const result = await this.list(
        `name = '${escapeQueryValue(name)}' and '${id}' in parents and mimeType = '${FOLDER_MIME_TYPE}' and trashed = false`,
        null,
      )
      if (scan) {
        if (result.files.length > 1 || result.nextPageToken !== null)
          throw new GoogleDriveStorageError('Google Drive scan folder is ambiguous.')
        for (const entry of result.files) {
          verifyScanEntry(entry)
          if (entry.mimeType !== FOLDER_MIME_TYPE || entry.name !== name) {
            throw new GoogleDriveStorageError('Google Drive returned an unexpected scan folder.')
          }
        }
      }
      const folder = result.files[0]
      if (!folder) throw new GoogleDriveStorageError(`Google Drive folder not found: ${path}`, 404)
      id = folder.id
    }
    return { id, path }
  }
}

function drivePath(config: StorageConfig, value: string): { folderId: string; path: string } {
  const { folderId, path } = splitLibraryKey(trimPath(value))
  return { folderId: folderId ?? targetFolderId(config), path }
}

function parentPath(key: string, name: string): string {
  return key.slice(0, Math.max(0, key.length - name.length - 1))
}

function escapeQueryValue(value: string): string {
  return value.replaceAll('\\', '\\\\').replaceAll("'", "\\'")
}

export const googleDriveStorageGateway: StorageGateway = createGoogleDriveStorageGateway()

async function exchangeRefreshToken(fetchImpl: typeof fetch, config: StorageConfig): Promise<string> {
  const clientId = config.credentials.clientId?.trim()
  const clientSecret = config.credentials.clientSecret?.trim()
  const refreshToken = config.credentials.refreshToken?.trim()
  if (!clientId || !clientSecret || !refreshToken) {
    throw new GoogleDriveStorageError('Google Drive credentials require clientId, clientSecret, and refreshToken.')
  }
  const tokenEndpoint = config.credentials.tokenEndpoint?.trim() || DEFAULT_TOKEN_ENDPOINT
  const form = new URLSearchParams({
    grant_type: 'refresh_token',
    client_id: clientId,
    client_secret: clientSecret,
    refresh_token: refreshToken,
  })
  const response = await fetchImpl(tokenEndpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: form.toString(),
  })
  if (!response.ok) {
    throw new GoogleDriveStorageError(
      `Google OAuth token exchange failed with HTTP ${response.status}.`,
      response.status,
    )
  }
  const payload = (await response.json()) as { access_token?: unknown }
  if (typeof payload.access_token !== 'string' || !payload.access_token.trim()) {
    throw new GoogleDriveStorageError('Google OAuth token response did not include access_token.')
  }
  return payload.access_token.trim()
}

function apiBaseUrl(config: StorageConfig): string {
  return (config.endpoint || DEFAULT_API_ENDPOINT).trim().replace(/\/+$/u, '')
}

function targetFolderId(config: StorageConfig): string {
  return config.bucket.trim() || 'root'
}

function byteRangeForPart(
  partNumber: number,
  partSizeBytes: number,
  totalBytes: number,
): { start: number; end: number; length: number } {
  const start = (partNumber - 1) * partSizeBytes
  const end = Math.min(partNumber * partSizeBytes, totalBytes) - 1
  if (start < 0 || end < start) {
    throw new GoogleDriveStorageError(`Part ${partNumber} is outside totalBytes (${totalBytes}).`)
  }
  return { start, end, length: end - start + 1 }
}
