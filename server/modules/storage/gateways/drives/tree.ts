import type { StorageConfig } from '../../ports'
import { DriveProofRequired } from '../../ports'
import { joinPath, trimPath } from '../folder-walk'
import {
  type DriveClient,
  type DriveContext,
  type DriveEntry,
  DriveError,
  type DrivePage,
  type DriveTree,
} from './client'

export function driveContext(config: StorageConfig, request: typeof fetch): DriveContext {
  return {
    credential: config.credentials.driveSession ?? '',
    bucket: config.bucket,
    session: config.session,
    fetch: (input, init) =>
      request(input, {
        ...init,
        redirect: 'manual',
        signal: init?.signal ?? AbortSignal.timeout(init?.body instanceof ReadableStream ? 180_000 : 25_000),
      }),
  }
}

export async function driveCall<T>(operation: () => Promise<T>): Promise<T> {
  try {
    return await operation()
  } catch (error) {
    if (error instanceof DriveProofRequired) throw error
    if (error instanceof DriveError) throw new DriveError(error.reason)
    throw new DriveError('unavailable')
  }
}

export function fileName(name: string) {
  if (!name.trim() || name === '.' || name === '..' || /[\\/\r\n\0]/u.test(name)) throw new DriveError('invalid')
  return name
}

export function splitKey(key: string) {
  const pieces = trimPath(key).split('/').map(fileName)
  const name = pieces.pop()
  if (!name) throw new DriveError('invalid')
  return { name, parent: pieces.join('/') }
}

export function checkPage(page: DrivePage) {
  for (const item of page.items) {
    fileName(item.name)
    if (!item.id.trim() || !Number.isSafeInteger(item.sizeBytes) || item.sizeBytes < 0) throw new DriveError('invalid')
  }
  return page
}

export async function entries(tree: DriveTree, parentId: string): Promise<DriveEntry[]> {
  let cursor: string | null = null
  const found: DriveEntry[] = []
  const seen = new Set<string>()
  do {
    const page = checkPage(await tree.list(parentId, cursor))
    found.push(...page.items)
    cursor = page.next
    if (cursor !== null) {
      if (!cursor.trim() || seen.has(cursor) || seen.size >= 500) throw new DriveError('invalid')
      seen.add(cursor)
    }
  } while (cursor !== null)
  return found
}

export function named(items: DriveEntry[], name: string) {
  const matches = items.filter((item) => item.name === name)
  if (matches.length > 1) throw new DriveError('conflict')
  return matches.at(0)
}

export async function folderId(drive: DriveClient, path: string, create = false): Promise<string | null> {
  let parent = drive.rootId
  if (!path) return parent
  for (const step of path.split('/').map(fileName)) {
    const match = named(await entries(drive, parent), step)
    if (match && !match.folder) throw new DriveError('conflict')
    if (!match && !create) return null
    if (match) {
      parent = match.id
    } else {
      try {
        parent = await drive.createFolder(parent, step)
      } catch (error) {
        if (!(error instanceof DriveError) || error.reason !== 'conflict') throw error
        const concurrent = named(await entries(drive, parent), step)
        if (!concurrent?.folder) throw error
        parent = concurrent.id
      }
      if (!parent.trim()) throw new DriveError('invalid')
    }
  }
  return parent
}

export async function findFile(drive: DriveClient, key: string) {
  const { name, parent } = splitKey(key)
  const id = await folderId(drive, parent)
  if (id === null) return null
  const match = named(await entries(drive, id), name)
  return match && !match.folder ? match : null
}

export async function listedFile(drive: DriveClient, parentId: string, name: string, size: number) {
  const file = named(await entries(drive, parentId), name)
  if (!file) throw new DriveError('pending')
  if (file.folder || file.sizeBytes !== size) throw new DriveError('conflict')
  return file
}

export async function listFolderPage(drive: DriveClient, folder: { id: string; path: string }, cursor: string | null) {
  const { items, next } = checkPage(await drive.list(folder.id, cursor))
  return {
    files: items
      .filter((item) => !item.folder)
      .map(({ id, name, sizeBytes, revision }) => ({
        key: joinPath(folder.path, name),
        objectId: id,
        name,
        sizeBytes,
        ...(revision ? { revision } : {}),
      })),
    folders: items.filter((item) => item.folder).map(({ id, name }) => ({ id, path: joinPath(folder.path, name) })),
    next,
  }
}
