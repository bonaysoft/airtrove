import { z } from 'zod'
import type { DigestRequest, DriveHashes, PresignUploadPartInput, StorageConfig, StorageGateway } from '../../ports'
import { joinPath, trimPath, walkFolders } from '../folder-walk'
import { type DriveContext, type DriveEntry, DriveError, type DriveFiles } from './client'
import {
  checkPage,
  driveCall,
  driveContext,
  entries,
  findFile,
  folderId,
  listedFile,
  listFolderPage,
  named,
  splitKey,
} from './tree'
import type { DriveReceipt, UploadFactory } from './upload'

interface DriveOptions {
  client: (context: DriveContext) => DriveFiles
  uploader: UploadFactory
  digests: DigestRequest
  uploadMode?: 'sequential'
  rangeProof?: true
  relay?: true
  openShare?: StorageGateway['openShare']
}

const upload = z.object({
  purpose: z.literal('drive-upload'),
  storageId: z.string(),
  kind: z.string(),
  objectKey: z.string(),
  parentId: z.string(),
  name: z.string(),
  totalBytes: z.number().int().positive(),
  partSizeBytes: z.number().int().positive(),
  hashes: z.object({
    md5: z.string().optional(),
    sha1: z.string().optional(),
    sha256: z.string().optional(),
    gcid: z.string().optional(),
  }),
  state: z.unknown(),
})

function sealer(config: StorageConfig) {
  if (!config.uploadState) throw new DriveError('invalid')
  return config.uploadState
}

async function open(config: StorageConfig, input: { objectKey: string; providerUploadId: string }) {
  const vault = sealer(config)
  const value = upload.safeParse(await vault.open(input.providerUploadId))
  if (
    !value.success ||
    value.data.storageId !== vault.storageId ||
    value.data.kind !== config.kind ||
    value.data.objectKey !== input.objectKey
  )
    throw new DriveError('invalid')
  return value.data
}

function checkDigests(digests: DigestRequest, hashes: DriveHashes | undefined, totalBytes: number) {
  if (!hashes) throw new DriveError('invalid')
  if (
    digests.partSizeBytes &&
    (hashes.partSizeBytes !== digests.partSizeBytes ||
      hashes.partMd5?.length !== Math.ceil(totalBytes / digests.partSizeBytes))
  )
    throw new DriveError('invalid')
  if (digests.algorithms.some((key) => !hashes[key])) throw new DriveError('invalid')
  return hashes
}

function confirmReceipt(file: DriveEntry, receipt: DriveReceipt, hashes: DriveHashes) {
  if (receipt.fileId !== undefined && receipt.fileId !== file.id) throw new DriveError('conflict')
  if (file.digest) {
    const expected = hashes[file.digest.algorithm]
    if (expected && expected.toLowerCase() !== file.digest.value.toLowerCase()) throw new DriveError('conflict')
  }
  return receipt.resultEtag ?? file.revision ?? null
}

function checkUrl(value: string) {
  const url = new URL(value)
  if (url.protocol !== 'https:' || url.username || url.password) throw new DriveError('invalid')
}

async function confirmedFile(api: DriveFiles, parent: string, name: string, size: number) {
  for (const delay of [250, 750, 1500]) {
    try {
      return await listedFile(api, parent, name, size)
    } catch (error) {
      if (!(error instanceof DriveError) || error.reason !== 'pending') throw error
      await new Promise((resolve) => setTimeout(resolve, delay))
    }
  }
  return listedFile(api, parent, name, size)
}

type Batch = Omit<PresignUploadPartInput, 'partNumber'> & { partNumbers: number[] }

export function createDriveStorageGateway(
  { client, uploader, digests, uploadMode, rangeProof, relay, openShare }: DriveOptions,
  request: typeof fetch = (input, init) => globalThis.fetch(input, init),
): StorageGateway {
  const drive = (config: StorageConfig) => client(driveContext(config, request))
  const writer = (config: StorageConfig) => uploader(driveContext(config, request))
  const grants = (config: StorageConfig, input: Batch) =>
    driveCall(async () => {
      const ref = await open(config, input)
      const transfer = writer(config)
      if (!transfer.grants || relay) throw new DriveError('invalid')
      const requested = new Set(input.partNumbers)
      if (
        input.totalBytes !== ref.totalBytes ||
        input.partSizeBytes !== ref.partSizeBytes ||
        requested.size !== input.partNumbers.length ||
        input.partNumbers.some(
          (n) => !Number.isSafeInteger(n) || n < 1 || n > Math.ceil(ref.totalBytes / ref.partSizeBytes),
        )
      )
        throw new DriveError('invalid')
      const parts = await transfer.grants(ref.state, input.partNumbers)
      for (const part of parts) {
        if (!requested.delete(part.partNumber)) throw new DriveError('invalid')
        checkUrl(part.url)
      }
      if (requested.size) throw new DriveError('invalid')
      return parts
    })
  return {
    digests,
    openShare,
    uploadMode,
    rangeProof,
    ...(relay
      ? {
          relayPart: async (config, input) =>
            driveCall(async () => {
              const ref = await open(config, input)
              const transfer = writer(config)
              if (!transfer.sendPart) throw new DriveError('invalid')
              return transfer.sendPart(ref.state, input.partNumber, input.body, input.size)
            }),
        }
      : {}),
    probe: (config) =>
      driveCall(async () => {
        const api = drive(config)
        checkPage(await api.list(api.rootId, null))
      }),
    listFolders: (config, { parent }) =>
      driveCall(async () => {
        const api = drive(config)
        const path = trimPath(parent)
        const id = await folderId(api, path)
        if (id === null) throw new DriveError('invalid')
        return (await entries(api, id))
          .filter((entry) => entry.folder)
          .map(({ name }) => ({ name, locator: joinPath(path, name) }))
      }),
    listFiles: (config, input) =>
      driveCall(async () => {
        const api = drive(config)
        const path = trimPath(input.path)
        const id = input.cursor ? api.rootId : await folderId(api, path)
        if (id === null) return { files: [], cursor: null }
        return walkFolders({ id, path }, input.cursor, (folder, page) => listFolderPage(api, folder, page))
      }),
    locateUpload: (config, key) => driveCall(async () => ((await findFile(drive(config), key)) ? key : null)),
    createDownloadRequest: (config, { objectKey }) =>
      driveCall(async () => {
        const api = drive(config)
        const entry = await findFile(api, objectKey)
        if (!entry) throw new DriveError('invalid')
        const result = await api.download(entry)
        checkUrl(result.url)
        return result
      }),
    createMultipartUpload: (config, input) =>
      driveCall(async () => {
        const vault = sealer(config)
        const hashes = checkDigests(digests, input.digests, input.totalBytes)
        const api = drive(config)
        const { name, parent } = splitKey(input.objectKey)
        const parentId = await folderId(api, parent, true)
        if (named(await entries(api, parentId), name)) throw new DriveError('conflict')
        const partSize =
          digests.partSizeBytes ?? Math.max(input.partSizeBytes, Math.ceil(input.totalBytes / 10000), 1024 * 1024)
        const started = await writer(config).start({
          parentId,
          name,
          objectKey: input.objectKey,
          totalBytes: input.totalBytes,
          partSizeBytes: partSize,
          hashes,
        })
        if (started.instant) {
          const file = await confirmedFile(api, parentId, name, input.totalBytes)
          return { providerUploadId: file.id, instant: true, resultEtag: confirmReceipt(file, started, hashes) }
        }
        const partSizeBytes = started.partSizeBytes ?? partSize
        if (
          !Number.isSafeInteger(partSizeBytes) ||
          partSizeBytes <= 0 ||
          (digests.partSizeBytes && digests.partSizeBytes !== partSizeBytes)
        )
          throw new DriveError('invalid')
        const providerUploadId = await vault.seal({
          purpose: 'drive-upload',
          storageId: vault.storageId,
          kind: config.kind,
          objectKey: input.objectKey,
          parentId,
          name,
          totalBytes: input.totalBytes,
          partSizeBytes,
          hashes: { md5: hashes.md5, sha1: hashes.sha1, sha256: hashes.sha256, gcid: hashes.gcid },
          state: started.state,
        })
        return {
          providerUploadId,
          partSizeBytes,
          ...(started.uploadedParts?.length ? { uploadedParts: started.uploadedParts } : {}),
        }
      }),
    presignUploadPart: async (config, { partNumber, ...input }) =>
      (await grants(config, { ...input, partNumbers: [partNumber] }))[0],
    presignUploadParts: grants,
    completeMultipartUpload: (config, input) =>
      driveCall(async () => {
        const ref = await open(config, input)
        const parts = [...input.parts].sort((a, b) => a.partNumber - b.partNumber)
        if (
          parts.length !== Math.ceil(ref.totalBytes / ref.partSizeBytes) ||
          parts.some((part, i) => part.partNumber !== i + 1 || !part.etag.trim())
        )
          throw new DriveError('invalid')
        const receipt = await writer(config).complete(ref.state, parts)
        const file = await confirmedFile(drive(config), ref.parentId, ref.name, ref.totalBytes)
        return { etag: confirmReceipt(file, receipt, ref.hashes) }
      }),
    abortMultipartUpload: (config, input) =>
      driveCall(async () => {
        const ref = await open(config, input)
        await writer(config).abort?.(ref.state)
      }),
  }
}
