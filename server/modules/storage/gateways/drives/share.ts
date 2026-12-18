import type { OpenShare, ShareFile, StorageGateway } from '../../ports'
import { joinPath } from '../folder-walk'
import { type DriveClient, type DriveEntry, DriveError, type DriveFactory, type DriveShare } from './client'
import { parseShareLink } from './link'
import { driveCall, driveContext, entries, folderId, named, splitKey } from './tree'

interface Source {
  parentId: string
  item: DriveEntry
  file: ShareFile
}

async function contents(share: DriveShare) {
  const pending = [{ id: share.rootId, path: '', depth: 0 }]
  const folders = new Set<string>()
  const sources = new Map<string, Source>()
  for (const { id, path, depth } of pending) {
    if (folders.has(id) || depth > 16 || pending.length > 250) throw new DriveError('invalid')
    folders.add(id)
    for (const item of await entries(share, id)) {
      const key = joinPath(path, item.name)
      if (key.length > 1024 || sources.size >= 5000 || sources.has(key)) throw new DriveError('invalid')
      if (item.folder) {
        pending.push({ id: item.id, path: key, depth: depth + 1 })
      } else {
        const file = { id: item.id, path: key, sizeBytes: item.sizeBytes, revision: item.revision }
        sources.set(key, { parentId: id, item, file })
      }
    }
  }
  return sources
}

function session(api: DriveClient, share: DriveShare, sources: Map<string, Source>): OpenShare {
  const parents = new Map<string, string>()
  return {
    files: [...sources.values()].map(({ file }) => file),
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
        const { name, parent } = splitKey(targetKey)
        const destination = parents.get(parent) ?? (await folderId(api, parent, true))
        if (destination === null) throw new DriveError('invalid')
        parents.set(parent, destination)
        let items = await entries(api, destination)
        let progress = previous
        const original = found.item.name
        if (!progress) {
          if (named(items, name) || named(items, original)) throw new DriveError('conflict')
          await checkpoint({ phase: 'saving' })
          await share.save(found.parentId, [found.item], destination)
          items = await entries(api, destination)
          progress = { phase: 'saving' }
        }
        if (progress.phase === 'saving') {
          const copy = named(items, original)
          if (!copy) throw new DriveError('pending')
          if (copy.folder || copy.sizeBytes !== source.sizeBytes) throw new DriveError('conflict')
          progress = { phase: 'saved', id: copy.id }
          await checkpoint(progress)
        }
        const existing = named(items, name)
        if (!existing && progress.phase !== 'verified') {
          const copy = named(items, original)
          if (!copy || copy.id !== progress.id || copy.folder || copy.sizeBytes !== source.sizeBytes)
            throw new DriveError('conflict')
          await api.rename(copy, name)
          items = await entries(api, destination)
        }
        const target = named(items, name)
        if (!target) throw new DriveError('pending')
        if (target.id !== progress.id || target.folder || target.sizeBytes !== source.sizeBytes)
          throw new DriveError('conflict')
        if (progress.phase !== 'verified') await checkpoint({ phase: 'verified', id: target.id })
      }),
  }
}

export function openDriveShare(
  client: DriveFactory,
  request: typeof fetch = (input, init) => globalThis.fetch(input, init),
): NonNullable<StorageGateway['openShare']> {
  return (config, input) =>
    driveCall(async () => {
      const link = parseShareLink(input.url, input.passcode)
      if (!link || link.kind !== config.kind) throw new DriveError('share')
      const api = client(driveContext(config, request))
      const share = await api.openShare({ code: link.code, passcode: link.passcode })
      return session(api, share, await contents(share))
    })
}
