import { z } from 'zod'
import { reuseDigests } from '../../domain/digests'
import type { DigestRequest, DriveHashes, StorageConfig, StorageGateway } from '../../ports'
import { type DriveEntry, DriveError, type DriveFiles } from './client'
import {
  checkUrl,
  driveCall,
  driveContext,
  entries,
  type Files,
  files,
  folderId,
  listedFile,
  named,
  splitKey,
} from './tree'
import type { DriveReceipt, UploadFactory } from './upload'

const writer = (upload: UploadFactory, config: StorageConfig) => upload(driveContext(config, fetch))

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
  if (reuseDigests(digests).some((key) => !hashes[key])) throw new DriveError('invalid')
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

export function beginUpload(
  client: Files,
  uploader: UploadFactory,
  digests: DigestRequest,
): NonNullable<StorageGateway['createMultipartUpload']> {
  return (config, input) =>
    driveCall(async () => {
      const vault = sealer(config)
      const hashes = checkDigests(digests, input.digests, input.totalBytes)
      const api = files(client, config)
      const { name, parent } = splitKey(input.objectKey)
      const parentId = await folderId(api, parent, true)
      const existing = named(await entries(api, parentId), name)
      if (existing) {
        const same =
          digests.listsContentDigests &&
          existing.digest !== undefined &&
          existing.sizeBytes === input.totalBytes &&
          hashes[existing.digest.algorithm]?.toLowerCase() === existing.digest.value.toLowerCase()
        if (same) {
          return {
            providerUploadId: existing.id,
            instant: true,
            resultEtag: confirmReceipt(existing, { fileId: existing.id }, hashes),
          }
        }
        throw new DriveError('conflict')
      }
      const partSize =
        digests.partSizeBytes ?? Math.max(input.partSizeBytes, Math.ceil(input.totalBytes / 10000), 1024 * 1024)
      const started = await writer(uploader, config).start({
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
    })
}

export function signPart(
  grants: NonNullable<StorageGateway['presignUploadParts']>,
): NonNullable<StorageGateway['presignUploadPart']> {
  return async (config, { partNumber, ...input }) => (await grants(config, { ...input, partNumbers: [partNumber] }))[0]
}

export function finishUpload(
  client: Files,
  uploader: UploadFactory,
): NonNullable<StorageGateway['completeMultipartUpload']> {
  return (config, input) =>
    driveCall(async () => {
      const ref = await open(config, input)
      const parts = [...input.parts].sort((a, b) => a.partNumber - b.partNumber)
      if (
        parts.length !== Math.ceil(ref.totalBytes / ref.partSizeBytes) ||
        parts.some((part, i) => part.partNumber !== i + 1 || !part.etag.trim())
      )
        throw new DriveError('invalid')
      const receipt = await writer(uploader, config).complete(ref.state, parts)
      const file = await confirmedFile(files(client, config), ref.parentId, ref.name, ref.totalBytes)
      return { etag: confirmReceipt(file, receipt, ref.hashes) }
    })
}

export function abortUpload(uploader: UploadFactory): NonNullable<StorageGateway['abortMultipartUpload']> {
  return (config, input) =>
    driveCall(async () => {
      const ref = await open(config, input)
      await writer(uploader, config).abort?.(ref.state)
    })
}

export function signParts(uploader: UploadFactory): NonNullable<StorageGateway['presignUploadParts']> {
  return (config, input) =>
    driveCall(async () => {
      const ref = await open(config, input)
      const transfer = writer(uploader, config)
      if (!transfer.grants) throw new DriveError('invalid')
      const requested = new Set(input.partNumbers)
      if (
        input.totalBytes !== ref.totalBytes ||
        input.partSizeBytes !== ref.partSizeBytes ||
        requested.size !== input.partNumbers.length ||
        (input.sha1States && input.sha1States.length !== input.partNumbers.length) ||
        input.partNumbers.some(
          (n) => !Number.isSafeInteger(n) || n < 1 || n > Math.ceil(ref.totalBytes / ref.partSizeBytes),
        )
      )
        throw new DriveError('invalid')
      const parts = await transfer.grants(
        ref.state,
        input.partNumbers,
        input.sha1States ? { partSizeBytes: ref.partSizeBytes, sha1States: input.sha1States } : undefined,
      )
      for (const part of parts) {
        if (!requested.delete(part.partNumber)) throw new DriveError('invalid')
        checkUrl(part.url)
      }
      if (requested.size) throw new DriveError('invalid')
      return parts
    })
}
export function relayPart(uploader: UploadFactory): NonNullable<StorageGateway['relayPart']> {
  return async (config, input) =>
    driveCall(async () => {
      const ref = await open(config, input)
      const transfer = writer(uploader, config)
      if (!transfer.sendPart) throw new DriveError('invalid')
      return transfer.sendPart(ref.state, input.partNumber, input.body, input.size)
    })
}
