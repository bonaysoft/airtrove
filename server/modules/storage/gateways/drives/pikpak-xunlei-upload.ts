import { z } from 'zod'
import type { DigestRequest, StorageGateway } from '../../ports'
import { DriveError } from './client'
import { abortUpload, beginUpload, finishUpload, signPart, signParts } from './multipart'
import { abortOss, completeOss, ossGrants, startOss } from './oss'
import {
  confirmDriveV1,
  type DriveV1Provider,
  driveV1,
  driveV1Entry,
  driveV1Parent,
  driveV1Size,
  pikpakDrive,
  xunleiDrive,
} from './pikpak-xunlei'
import { listShareFiles, transferShare } from './share'
import { download, listFiles, listFolders, locateUpload, probe } from './tree'
import type { UploadFactory } from './upload'

const field = z.string().regex(/\S/u)
const gcid = z.string().regex(/^[a-f0-9]{40}$/iu)
const file = driveV1Entry.extend({
  kind: z.literal('drive#file'),
  phase: field,
  parent_id: z.string().optional(),
  size: driveV1Size,
  trashed: z.literal(false).optional(),
})
const parameters = z.object({
  endpoint: field,
  bucket: field,
  key: field,
  access_key_id: field,
  access_key_secret: field,
  security_token: field,
  part_size: driveV1Size.optional(),
  expiration: z.string().datetime({ offset: true }).optional(),
})
const created = z.object({
  file,
  upload_type: z.string().optional(),
  resumable: z.object({ provider: z.literal('PROVIDER_ALIYUN'), params: parameters }).nullish(),
})
const state = z.object({
  provider: z.enum(['pikpak', 'xunlei']),
  fileId: file.shape.id,
  parentId: z.string(),
  name: field,
  totalBytes: z.number().int().nonnegative(),
  hash: gcid,
  partCount: z.number().int().positive().max(10000),
  expiresAt: z.number().optional(),
  oss: z.unknown(),
})

function endpoint(provider: DriveV1Provider, params: z.infer<typeof parameters>) {
  let host = params.endpoint
    .toLowerCase()
    .replace(/^https:\/\//u, '')
    .replace(/\/$/u, '')
  if (host.startsWith(`${params.bucket}.`)) host = host.slice(params.bucket.length + 1)
  if (provider === 'pikpak' && /^(?:upload-[\w-]+\.)?mypikpak\.(?:net|com)$/u.test(host)) return 'https://mypikpak.com'
  const oss = /^oss[-.][a-z0-9-]+\.aliyuncs\.com$/u.exec(host)
  if (!oss) throw new DriveError('invalid')
  return `https://${oss[0]}`
}

function validUntil(expiresAt?: number) {
  const deadline = expiresAt ?? Number.POSITIVE_INFINITY
  if (deadline <= Date.now()) throw new DriveError('authorization')
  return deadline
}

function verify(
  item: z.infer<typeof file>,
  target: { name: string; parentId: string; totalBytes: number; hash: string },
) {
  if (item.name !== target.name || (item.parent_id !== undefined && item.parent_id !== target.parentId))
    throw new DriveError('conflict')
  if (item.size !== target.totalBytes || (item.hash && item.hash.toLowerCase() !== target.hash))
    throw new DriveError('invalid')
  if (item.phase === 'PHASE_TYPE_COMPLETE') return true
  if (!['PHASE_TYPE_RUNNING', 'PHASE_TYPE_PENDING'].includes(item.phase)) throw new DriveError('rejected')
  return false
}

async function control<T>(action: () => Promise<T>) {
  try {
    return await action()
  } catch (error) {
    if (error instanceof DriveError) throw error
    throw new DriveError('unavailable')
  }
}

function upload(provider: DriveV1Provider): UploadFactory {
  return (context) => {
    const api = driveV1(context, provider)
    function read(value: unknown) {
      const ref = state.safeParse(value)
      if (!ref.success || ref.data.provider !== provider) throw new DriveError('invalid')
      return ref.data
    }
    return {
      async start({ parentId: folder, name, totalBytes, partSizeBytes, hashes }) {
        const digest = gcid.safeParse(hashes.gcid)
        if (!digest.success) throw new DriveError('invalid')
        const parentId = driveV1Parent(folder)
        const hash = digest.data.toLowerCase()
        const target = { parentId, name, totalBytes, hash }
        const response = await api('files', created, {
          body: {
            name,
            kind: 'drive#file',
            parent_id: parentId,
            upload_type: 'UPLOAD_TYPE_RESUMABLE',
            ...(provider === 'pikpak'
              ? {
                  size: String(totalBytes),
                  hash: hash.toUpperCase(),
                  id: '',
                  folder_type: 'NORMAL',
                  resumable: { provider: 'PROVIDER_ALIYUN' },
                }
              : { size: totalBytes, hash, space: '', resumable: { supported_providers: ['PROVIDER_ALIYUN'] } }),
          },
        })
        if (verify(response.file, target)) {
          if (response.resumable) throw new DriveError('invalid')
          return { state: null, instant: true, resultEtag: hash, fileId: response.file.id }
        }
        if (response.upload_type !== 'UPLOAD_TYPE_RESUMABLE' || !response.resumable) throw new DriveError('invalid')
        const params = response.resumable.params
        const expiresAt = params.expiration ? Date.parse(params.expiration) : undefined
        validUntil(expiresAt)
        const bytes = Math.max(params.part_size || partSizeBytes, 100 * 1024, Math.ceil(totalBytes / 10000))
        const partCount = Math.max(1, Math.ceil(totalBytes / bytes))
        const oss = await control(() =>
          startOss(context.fetch, {
            endpoint: endpoint(provider, params),
            bucket: params.bucket,
            key: params.key,
            accessKeyId: params.access_key_id,
            accessKeySecret: params.access_key_secret,
            securityToken: params.security_token,
          }),
        )
        return {
          state: { provider, ...target, fileId: response.file.id, partCount, expiresAt, oss },
          partSizeBytes: bytes,
        }
      },
      async grants(value, numbers) {
        const ref = read(value)
        if (numbers.some((n) => !Number.isInteger(n) || n < 1 || n > ref.partCount)) throw new DriveError('invalid')
        const expiry = validUntil(ref.expiresAt)
        const grants = await control(() => ossGrants(ref.oss, numbers))
        return grants.map((grant) => ({ ...grant, expiresAt: Math.min(grant.expiresAt, expiry) }))
      },
      async complete(value, parts) {
        const ref = read(value)
        if (parts.length !== ref.partCount) throw new DriveError('invalid')
        const receipt = await control(() => completeOss(context.fetch, ref.oss, parts))
        await confirmDriveV1(async () => {
          const item = await api(`files/${encodeURIComponent(ref.fileId)}`, file)
          if (item.id !== ref.fileId) throw new DriveError('invalid')
          return verify(item, ref)
        })
        return { ...receipt, fileId: ref.fileId }
      },
      async abort(value) {
        if (value !== null) await control(() => abortOss(context.fetch, read(value).oss))
      },
    }
  }
}

export const pikpakUpload = upload('pikpak')
export const xunleiUpload = upload('xunlei')

const pikpakDigests: DigestRequest = { algorithms: ['gcid'] }
const pikpakParts = signParts(pikpakUpload)
export const pikpakStorageGateway: StorageGateway = {
  digests: pikpakDigests,
  listShareFiles: listShareFiles(pikpakDrive),
  transferShare: transferShare(pikpakDrive),
  probe: probe(pikpakDrive),
  listFolders: listFolders(pikpakDrive),
  listFiles: listFiles(pikpakDrive),
  locateUpload: locateUpload(pikpakDrive),
  createDownloadRequest: download(pikpakDrive),
  createMultipartUpload: beginUpload(pikpakDrive, pikpakUpload, pikpakDigests),
  presignUploadPart: signPart(pikpakParts),
  presignUploadParts: pikpakParts,
  completeMultipartUpload: finishUpload(pikpakDrive, pikpakUpload),
  abortMultipartUpload: abortUpload(pikpakUpload),
}

const xunleiDigests: DigestRequest = { algorithms: ['gcid'] }
const xunleiParts = signParts(xunleiUpload)
export const xunleiStorageGateway: StorageGateway = {
  digests: xunleiDigests,
  listShareFiles: listShareFiles(xunleiDrive),
  transferShare: transferShare(xunleiDrive),
  probe: probe(xunleiDrive),
  listFolders: listFolders(xunleiDrive),
  listFiles: listFiles(xunleiDrive),
  locateUpload: locateUpload(xunleiDrive),
  createDownloadRequest: download(xunleiDrive),
  createMultipartUpload: beginUpload(xunleiDrive, xunleiUpload, xunleiDigests),
  presignUploadPart: signPart(xunleiParts),
  presignUploadParts: xunleiParts,
  completeMultipartUpload: finishUpload(xunleiDrive, xunleiUpload),
  abortMultipartUpload: abortUpload(xunleiUpload),
}
