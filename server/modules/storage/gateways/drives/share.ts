import { rangeBytes, rangeHeader } from '@server/kernel/byte-range'
import type { CopyProgress, ShareFile, ShareInput, StorageConfig, StorageGateway, StoredFileRequest } from '../../ports'
import { joinPath } from '../folder-walk'
import { storedFileProxy } from '../stored-file-proxy'
import {
  type DriveClient,
  type DriveEntry,
  DriveError,
  type DriveFactory,
  type DriveShare,
  SaveUnconfirmedError,
} from './client'
import { parseShareLink } from './link'
import { checkUrl, driveCall, driveContext, entries, entryPages, folderId, named, splitKey } from './tree'

interface OpenShare {
  files: ShareFile[]
  digests(files: ShareFile[]): Promise<ShareFile[]>
  source(file: ShareFile): Promise<StoredFileRequest>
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
            ...(item.digest && { digests: [item.digest] }),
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

const SAVE_SETTLES_MS = 60 * 60_000
const SAVE_REFUSALS = new Set<DriveError['reason']>(['rejected', 'share', 'conflict', 'authorization'])

function refusedSave(error: unknown) {
  return error instanceof DriveError && !(error instanceof SaveUnconfirmedError) && SAVE_REFUSALS.has(error.reason)
}

function maySaveAgain(progress: CopyProgress | undefined, now = Date.now()) {
  return (
    progress?.phase === 'saving' &&
    (progress.refused === true || (typeof progress.at === 'number' && now - progress.at >= SAVE_SETTLES_MS))
  )
}

function session(api: DriveClient, share: DriveShare, sources: Map<string, Source>): OpenShare {
  function listed(file: ShareFile) {
    const found = sources.get(file.path)
    if (!found || found.file.id !== file.id || found.file.sizeBytes !== file.sizeBytes) throw new DriveError('share')
    return found
  }
  return {
    files: Array.from(sources.values(), ({ file }) => ({ ...file })),
    // [spec: requests/share-digest-trust]
    digests: (files) =>
      driveCall(async () => {
        const read = share.digests
        if (!read) throw new DriveError('share')
        return Promise.all(
          files.map(async (file) => {
            const found = listed(file)
            const known = new Map((found.file.digests ?? []).map((digest) => [digest.algorithm, digest]))
            for (const digest of await read(found.item)) known.set(digest.algorithm, digest)
            return { ...found.file, digests: [...known.values()] }
          }),
        )
      }),
    source: (file) =>
      driveCall(async () => {
        const { item } = listed(file)
        if (!share.source) throw new DriveError('share')
        const request = await share.source(item)
        checkUrl(request.url)
        return request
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
        const original = found.item.name
        const askAgain = maySaveAgain(progress)
        const destination = await folderId(api, parent, !progress || askAgain)
        if (destination === null) throw new DriveError('pending')
        let items = await entries(api, destination)
        let expectedId = progress && progress.phase !== 'saving' ? progress.id : undefined
        let savedWithoutReceipt = false
        let saved = false
        let save = !progress
        if (!progress) {
          if (named(items, name) || named(items, original)) throw new DriveError('conflict')
        } else if (askAgain) {
          save = !named(items, original)
          if (save && named(items, name)) throw new DriveError('conflict')
        }
        if (save) {
          await checkpoint({ phase: 'saving' })
          let receipt: Awaited<ReturnType<DriveShare['save']>> | undefined
          try {
            receipt = await share.save(found.parentId, [found.item], destination)
          } catch (error) {
            if (refusedSave(error)) await checkpoint({ phase: 'saving', refused: true })
            throw error
          }
          saved = true
          expectedId = receipt?.get(found.item.id)
          if (expectedId) await checkpoint({ phase: 'saved', id: expectedId })
          else savedWithoutReceipt = true
          items = await entries(api, destination)
        }
        if (!expectedId) {
          const copy = named(items, original)
          if (!copy)
            throw savedWithoutReceipt
              ? new DriveError('pending', undefined, {
                  cause: new Error(
                    'The drive accepted the save, but the saved copy is not listed in the destination folder.',
                  ),
                })
              : new DriveError('pending')
          const sameContent = verifyCopy(found.item, copy)
          if (progress && !saved && !sameContent) throw new DriveError('pending')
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

/** [spec: requests/share-digest-trust] */
export function readShareDigests(client: DriveFactory): NonNullable<StorageGateway['readShareDigests']> {
  const open = openDriveShare(client)
  return async (config, input) => (await open(config, input)).digests(input.files)
}

const CHECKED_BYTES_MAX = 1024 * 1024

// [spec: downloads/hash-cache/look-ups/landing-checked]
export function readShareRanges(client: DriveFactory): NonNullable<StorageGateway['readShareRanges']> {
  const open = openDriveShare(client)
  return async (config, { file, ranges, signal, ...input }) => {
    if (ranges.reduce((total, { length }) => total + length, 0) > CHECKED_BYTES_MAX) throw new DriveError('invalid')
    const request = await (await open(config, input)).source(file)
    return Promise.all(
      ranges.map((range) =>
        storedFileProxy
          .fetch(request, { method: 'GET', range: rangeHeader(range), ...(signal ? { signal } : {}) })
          .then((response) => rangeBytes(response, range, file.sizeBytes))
          .catch(() => null),
      ),
    )
  }
}

export function transferShare(client: DriveFactory): NonNullable<StorageGateway['transferShare']> {
  const open = openDriveShare(client)
  return async (config, input) => {
    const share = await open(config, input)
    return share.copy(input.source, input.targetKey, input.previous, input.checkpoint)
  }
}
