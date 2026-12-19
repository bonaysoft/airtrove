import type {
  CopyProgress,
  ShareDownloadInput,
  ShareFile,
  ShareInput,
  StorageConfig,
  StorageGateway,
  StoredFileRequest,
} from '../../ports'
import { joinPath } from '../folder-walk'
import { type DriveClient, type DriveEntry, DriveError, type DriveFactory, type DriveShare } from './client'
import { parseShareLink } from './link'
import { checkUrl, driveCall, driveContext, entries, entryPages, folderId, named, splitKey } from './tree'

interface OpenShare {
  files: ShareFile[]
  download(file: ShareFile): Promise<StoredFileRequest>
  copy(
    source: ShareFile,
    targetKey: string,
    previous: CopyProgress | undefined,
    checkpoint: (next: CopyProgress) => Promise<void>,
  ): Promise<void>
}

interface Source {
  parentId: string
  item: DriveEntry
  file: ShareFile
}

async function contents(share: DriveShare) {
  const pending = [{ id: share.rootId, path: '', depth: 0 }]
  const ids = new Set<string>()
  const sources = new Map<string, Source>()
  for (const { id, path, depth } of pending) {
    const names = new Set<string>()
    for await (const items of entryPages(share, id, ids)) {
      for (const item of items) {
        const key = joinPath(path, item.name)
        if (key.length > 1024 || names.has(item.name)) throw new DriveError('invalid')
        names.add(item.name)
        if (item.folder) {
          if (item.id === share.rootId || depth >= 16 || pending.length >= 250) throw new DriveError('invalid')
          pending.push({ id: item.id, path: key, depth: depth + 1 })
        } else {
          if (sources.size >= 5000) throw new DriveError('invalid')
          const file = {
            id: item.id,
            path: key,
            sizeBytes: item.sizeBytes,
            revision: item.revision,
            ...(item.digest && { digest: item.digest }),
          }
          sources.set(key, { parentId: id, item, file })
        }
      }
    }
  }
  return sources
}

function verifyCopy(source: DriveEntry, copy: DriveEntry, id?: string) {
  if (copy.folder || copy.sizeBytes !== source.sizeBytes || (id !== undefined && copy.id !== id))
    throw new DriveError('conflict')
  const expected = source.digest
  const actual = copy.digest
  if (!expected || !actual || expected.algorithm !== actual.algorithm) return false
  if (expected.value.toLowerCase() !== actual.value.toLowerCase()) throw new DriveError('conflict')
  return true
}

function session(api: DriveClient, share: DriveShare, sources: Map<string, Source>): OpenShare {
  return {
    files: Array.from(sources.values(), ({ file }) => ({ ...file })),
    download: (file) =>
      driveCall(async () => {
        const found = Array.from(sources.values()).find(
          (source) =>
            source.file.id === file.id && source.file.path === file.path && source.file.sizeBytes === file.sizeBytes,
        )
        if (!found || !share.download) throw new DriveError('share')
        const result = await share.download(found.item)
        checkUrl(result.url)
        return result
      }),
    copy: (source, targetKey, previous, checkpoint) =>
      driveCall(async () => {
        const found = sources.get(source.path)
        if (
          !found ||
          found.file.id !== source.id ||
          found.file.sizeBytes !== source.sizeBytes ||
          found.file.revision !== source.revision
        )
          throw new DriveError('share')
        const progress = previous && { ...previous }
        const { name, parent } = splitKey(targetKey)
        const destination = await folderId(api, parent, !progress)
        if (destination === null) throw new DriveError('pending')
        let items = await entries(api, destination)
        const original = found.item.name
        let expectedId = progress && progress.phase !== 'saving' ? progress.id : undefined
        if (!progress) {
          if (named(items, name) || named(items, original)) throw new DriveError('conflict')
          await checkpoint({ phase: 'saving' })
          const receipt = await share.save(found.parentId, [found.item], destination)
          expectedId = receipt?.get(found.item.id)
          if (expectedId) await checkpoint({ phase: 'saved', id: expectedId })
          items = await entries(api, destination)
        }
        if (!expectedId) {
          const copy = named(items, original)
          if (!copy) throw new DriveError('pending')
          const sameContent = verifyCopy(found.item, copy)
          if (progress && !sameContent) throw new DriveError('pending')
          expectedId = copy.id
          await checkpoint({ phase: 'saved', id: expectedId })
        }
        const verified = progress?.phase === 'verified'
        let target = named(items, name)
        if (!target && !verified) {
          const copy = named(items, original)
          if (!copy) throw new DriveError('pending')
          verifyCopy(found.item, copy, expectedId)
          await api.rename(copy, name)
          target = named(await entries(api, destination), name)
        }
        if (!target) throw new DriveError('pending')
        verifyCopy(found.item, target, expectedId)
        if (!verified) await checkpoint({ phase: 'verified', id: target.id })
      }),
  }
}

export function openDriveShare(
  client: DriveFactory,
  request: typeof fetch = (input, init) => globalThis.fetch(input, init),
): (config: StorageConfig, input: ShareInput) => Promise<OpenShare> {
  return (config, input) =>
    driveCall(async () => {
      const link = parseShareLink(input.url, input.passcode)
      if (!link || link.kind !== config.kind) throw new DriveError('share')
      const api = client(driveContext(config, request))
      const share = await api.openShare({ code: link.code, passcode: link.passcode })
      return session(api, share, await contents(share))
    })
}

export function listShareFiles(client: DriveFactory): NonNullable<StorageGateway['listShareFiles']> {
  const open = openDriveShare(client)
  return async (config, input) => (await open(config, input)).files
}

export function readShareFile(client: DriveFactory): NonNullable<StorageGateway['createShareDownloadRequest']> {
  const open = openDriveShare(client)
  return async (config, input: ShareDownloadInput) => (await open(config, input)).download(input.file)
}

export function transferShare(client: DriveFactory): NonNullable<StorageGateway['transferShare']> {
  const open = openDriveShare(client)
  return async (config, input) => {
    const share = await open(config, input)
    return share.copy(input.source, input.targetKey, input.previous, input.checkpoint)
  }
}
