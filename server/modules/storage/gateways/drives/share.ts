import type { OpenShare, ShareFile, StorageGateway } from '../../ports'
import { joinPath } from '../folder-walk'
import { type DriveClient, type DriveEntry, DriveError, type DriveFactory, type DriveShare } from './client'
import { parseShareLink } from './link'
import { driveCall, driveContext, entries, entryPages, folderId, named, splitKey } from './tree'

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
          const file = { id: item.id, path: key, sizeBytes: item.sizeBytes, revision: item.revision }
          sources.set(key, { parentId: id, item, file })
        }
      }
    }
  }
  return sources
}

function session(api: DriveClient, share: DriveShare, sources: Map<string, Source>): OpenShare {
  return {
    files: Array.from(sources.values(), ({ file }) => ({ ...file })),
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
        const { sizeBytes } = found.file
        const progress = previous && { ...previous }
        const { name, parent } = splitKey(targetKey)
        const destination = await folderId(api, parent, !progress)
        if (destination === null) throw new DriveError('pending')
        let items = await entries(api, destination)
        const original = found.item.name
        if (!progress) {
          if (named(items, name) || named(items, original)) throw new DriveError('conflict')
          await checkpoint({ phase: 'saving' })
          await share.save(found.parentId, [found.item], destination)
          items = await entries(api, destination)
        }
        let expectedId: string
        if (!progress || progress.phase === 'saving') {
          const copy = named(items, original)
          if (!copy) throw new DriveError('pending')
          if (copy.folder || copy.sizeBytes !== sizeBytes) throw new DriveError('conflict')
          expectedId = copy.id
          await checkpoint({ phase: 'saved', id: expectedId })
        } else expectedId = progress.id
        const verified = progress?.phase === 'verified'
        let target = named(items, name)
        if (!target && !verified) {
          const copy = named(items, original)
          if (!copy || copy.id !== expectedId || copy.folder || copy.sizeBytes !== sizeBytes)
            throw new DriveError('conflict')
          await api.rename(copy, name)
          target = named(await entries(api, destination), name)
        }
        if (!target) throw new DriveError('pending')
        if (target.id !== expectedId || target.folder || target.sizeBytes !== sizeBytes)
          throw new DriveError('conflict')
        if (!verified) await checkpoint({ phase: 'verified', id: target.id })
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
