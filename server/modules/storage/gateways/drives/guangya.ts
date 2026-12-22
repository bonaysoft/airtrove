import { z } from 'zod'
import type { DigestRequest, StorageGateway } from '../../ports'
import { type DriveContext, DriveError, type DriveFactory, saveUnconfirmed } from './client'
import { checkGuangya, refreshGuangya, startGuangya } from './guangya-auth'
import {
  bearer,
  bytes,
  checkComplete,
  checkParts,
  MiB,
  md5,
  nonempty,
  parseJson,
  read,
  requestText,
  scopedParts,
  selected,
  trustedUrl,
  waitForConfirmation,
} from './guangya-mobile-pan123-tianyi'
import { abortUpload, beginUpload, finishUpload, signPart, signParts } from './multipart'
import { abortOss, completeOss, ossGrants, startOss } from './oss'
import { listShareFiles, transferShare } from './share'
import { download, driveCall, listFiles, listFolders, locateUpload, probe, readQuota } from './tree'
import type { UploadFactory } from './upload'

const api = 'https://api.guangyapan.com/userres'
const root = 'root'
const parent = (id: string) => (id === root ? '' : id)
const pageSize = 100
const response = z.object({
  code: z.int().optional(),
  msg: z.string().optional(),
  data: z.unknown().optional(),
  error: z.never().optional(),
  success: z.literal(true).optional(),
})
const files = z
  .array(
    z
      .object({
        fileId: nonempty,
        fileName: nonempty,
        utime: bytes.optional(),
        gcid: z.string().optional(),
        auditStatus: z
          .int()
          .refine((value) => value !== 3)
          .optional(),
      })
      .and(
        z.discriminatedUnion('resType', [
          z.object({ resType: z.literal(1), fileSize: bytes }),
          z.object({ resType: z.literal(2) }),
        ]),
      ),
  )
  .transform((list) =>
    list.map((file) => ({
      id: file.fileId,
      name: file.fileName,
      folder: file.resType === 2,
      sizeBytes: file.resType === 2 ? 0 : file.fileSize,
      revision: file.gcid || file.utime?.toString(),
      ...(file.gcid && { digest: { algorithm: 'gcid' as const, value: file.gcid } }),
    })),
  )
const listing = z.object({ list: files, total: bytes.optional() })
const shared = z.object({ list: files, hasMore: z.boolean().optional(), cursor: z.string().optional() })
const summary = z.object({
  shareId: nonempty,
  shareStatus: z.literal(1),
  needCode: z.boolean().optional(),
  leftTime: z.int().refine((seconds) => seconds === -1 || seconds > 0),
})
const task = z.object({ taskId: nonempty })
const taskStatus = z.object({ status: z.int(), detail: z.object({ code: z.int().optional() }).nullish() })
const fileId = z.object({ fileId: nonempty })

function guangya(context: DriveContext, base = api) {
  const device = crypto.randomUUID().replaceAll('-', '')
  return async (path: string, body: Record<string, unknown>, allowed?: number[]) => {
    const share = path.includes('share')
    const result = read(
      response,
      parseJson(
        await requestText(
          context.fetch,
          base + path,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: bearer(context.credential),
              Did: device,
              Dt: '4',
              Origin: 'https://www.guangyapan.com',
              Referer: 'https://www.guangyapan.com/',
            },
            body: JSON.stringify(body),
          },
          share,
        ),
      ),
    )
    if (result.code === 401 || result.code === 403) throw new DriveError('authorization')
    if (result.code === 159) throw new DriveError('conflict')
    if (allowed?.some((code) => result.code === code)) return result
    if (
      result.code ||
      (result.code === undefined && !result.msg) ||
      (result.msg && !/^(success|ok|成功)$/iu.test(result.msg))
    ) {
      throw new DriveError(share ? 'share' : 'rejected')
    }
    return result
  }
}

export const guangyaDrive: DriveFactory = (context) => {
  const post = guangya(context)
  const assets = guangya(context, 'https://api.guangyapan.com')
  return {
    rootId: root,
    async quota() {
      const info = read(
        z.object({ totalSpaceSize: bytes, usedSpaceSize: bytes }),
        (await assets('/nd.bizassets.s/v1/get_assets', {})).data,
      )
      if (info.totalSpaceSize <= 0) return null
      return { totalBytes: info.totalSpaceSize, usedBytes: info.usedSpaceSize }
    },
    async list(parentId, cursor) {
      const page = read(bytes, Number(cursor))
      const { list, total } = read(
        listing,
        (
          await post('/v1/file/get_file_list', {
            parentId: parent(parentId),
            page,
            pageSize,
            orderBy: 0,
            sortType: 0,
          })
        ).data,
      )
      const more = total === undefined ? list.length === pageSize : page * pageSize + list.length < total
      if (more && !list.length) throw new DriveError('invalid')
      return { items: list, next: more ? String(page + 1) : null }
    },
    async createFolder(parentId, name) {
      return read(
        fileId,
        (
          await post('/v1/file/create_dir', {
            parentId: parent(parentId),
            dirName: name,
            failIfNameExist: true,
          })
        ).data,
      ).fileId
    },
    async rename(file, name) {
      await post('/v1/file/rename', { fileId: file.id, newName: name })
    },
    async download(file) {
      const { signedURL } = read(
        z.object({ signedURL: nonempty }),
        (await post('/v1/get_res_download_url', { fileId: file.id })).data,
      )
      return {
        url: trustedUrl(signedURL, [
          'guangyapan.com',
          'guangyacdn.com',
          'aliyuncs.com',
          'myqcloud.com',
          'myhuaweicloud.com',
          'volces.com',
        ]),
        headers: {},
        getOnly: true,
      }
    },
    async openShare({ code, passcode }) {
      const info = read(summary, (await post('/v1/get_share_summary', { shareId: code })).data, 'share')
      if (info.shareId !== code || (info.needCode && !passcode)) throw new DriveError('share')
      const { accessToken } = read(
        z.object({ accessToken: nonempty }),
        (await post('/v1/get_share_access_token', { shareId: code, code: passcode ?? '' })).data,
        'share',
      )
      return {
        rootId: root,
        async list(parentId, cursor) {
          const data = read(
            shared,
            (
              await post('/v1/get_share_page_files_list', {
                accessToken,
                parentId: parent(parentId),
                pageSize,
                orderBy: 0,
                sortType: 0,
                cursor: cursor ?? undefined,
              })
            ).data,
          )
          if (!data.hasMore) return { items: data.list, next: null }
          if (!data.cursor || data.cursor === cursor || !data.list.length) throw new DriveError('invalid')
          return { items: data.list, next: data.cursor }
        },
        async save(_parentId, files, destinationId) {
          const { taskId } = read(
            task,
            (
              await post('/v1/restore_share', {
                accessToken,
                fileIds: selected(files).map((file) => file.id),
                parentId: parent(destinationId),
              })
            ).data,
          )
          await waitForConfirmation(async () => {
            const { status, detail } = read(
              taskStatus,
              (await saveUnconfirmed(post('/v1/get_task_status', { taskId }))).data,
            )
            if (status < 0 || status > 2 || detail?.code) throw new DriveError('rejected')
            return status === 2
          })
        },
      }
    },
  }
}

// [spec: cloud-drives/uploads]
const ossEndpoint = z
  .string()
  .toLowerCase()
  .refine((value) => {
    const host = value.replace(/^https?:\/\//u, '').replace(/\/$/u, '')
    return host.endsWith('.aliyuncs.com') || host === 'guangyapan.com' || host.endsWith('.guangyapan.com')
  })
const ossToken = z.object({
  provider: z.literal(1),
  endPoint: ossEndpoint,
  bucketName: nonempty,
  objectPath: nonempty,
  creds: z.object({ accessKeyID: nonempty, secretAccessKey: nonempty, sessionToken: nonempty }),
})
const upload = task.extend({ oss: z.looseObject({ endpoint: ossEndpoint }), count: z.int().positive() })
const digest = z
  .string()
  .regex(/^[\da-f]{40}$/u)
  .transform((hash) => hash.toUpperCase())
const confirmed = z.object({ canFlashUpload: z.boolean().optional(), taskId: z.string().optional() })

export const guangyaUpload: UploadFactory = (context) => {
  const post = guangya(context)
  const ossRequest: typeof fetch = async (input, init) => {
    try {
      return await context.fetch(input, { ...init, redirect: 'manual' })
    } catch {
      throw new DriveError('unavailable')
    }
  }
  async function verify(taskId: string) {
    let savedId: string | undefined
    await waitForConfirmation(async () => {
      const result = await post('/v1/file/get_info_by_task_id', { taskId }, [145, 146, 155, 163])
      if (result.code) return false
      savedId = read(fileId, result.data).fileId
      return true
    })
    return savedId
  }
  return {
    async start({ parentId, name, totalBytes, hashes }) {
      const small = totalBytes < MiB
      const proof = small ? undefined : read(z.object({ gcid: digest, cid: digest }), hashes)
      const result = await post(
        '/v2/get_res_center_token',
        {
          capacity: 2,
          parentId: parent(parentId),
          name,
          res: { fileSize: totalBytes, md5: small ? read(md5, hashes.md5) : undefined },
        },
        [156],
      )
      const { taskId } = read(task, result.data)
      if (result.code === 156) {
        return { instant: true, state: null, resultEtag: hashes.md5, fileId: await verify(taskId) }
      }
      if (proof) {
        const match = read(confirmed.optional(), (await post('/v1/check_can_flash_upload', { taskId, ...proof })).data)
        if (match?.canFlashUpload) {
          return {
            instant: true,
            state: null,
            resultEtag: proof.gcid,
            fileId: await verify(read(nonempty, match.taskId)),
          }
        }
      }
      const token = read(ossToken, result.data)
      if (Object.values(token.creds).includes(bearer(context.credential).slice(7))) throw new DriveError('invalid')
      const partSizeBytes = Math.max(8, Math.ceil(totalBytes / (10_000 * MiB))) * MiB
      const oss = await startOss(ossRequest, {
        endpoint: token.endPoint,
        bucket: token.bucketName,
        key: token.objectPath,
        accessKeyId: token.creds.accessKeyID,
        accessKeySecret: token.creds.secretAccessKey,
        securityToken: token.creds.sessionToken,
      })
      return { state: { taskId, oss, count: Math.ceil(totalBytes / partSizeBytes) }, partSizeBytes }
    },
    async grants(state, partNumbers) {
      const { oss, count } = read(upload, state)
      checkParts(count, partNumbers)
      return scopedParts(await ossGrants(oss, partNumbers), context.credential)
    },
    async complete(state, parts) {
      const { taskId, oss, count } = read(upload, state)
      checkComplete(count, parts)
      const receipt = await completeOss(ossRequest, oss, parts)
      return { ...receipt, fileId: await verify(taskId) }
    },
    async abort(state) {
      const { taskId, oss } = read(upload, state)
      await abortOss(ossRequest, oss)
      await post('/v1/file/delete_upload_task', { taskIds: [taskId] })
    },
  }
}

const guangyaDigests: DigestRequest = { algorithms: ['md5', 'gcid', 'cid'] }
const guangyaParts = signParts(guangyaUpload)
export const guangyaStorageGateway: StorageGateway = {
  deviceAuth: {
    start: (client) => driveCall(() => startGuangya(client, fetch)),
    check: (_, state) => driveCall(() => checkGuangya(state, fetch)),
    refresh: (_, token) => driveCall(() => refreshGuangya(token, fetch)),
  },
  uploadMode: 'sequential',
  digests: guangyaDigests,
  listShareFiles: listShareFiles(guangyaDrive),
  shareDigests: ['gcid'],
  transferShare: transferShare(guangyaDrive),
  probe: probe(guangyaDrive),
  readQuota: readQuota(guangyaDrive),
  listFolders: listFolders(guangyaDrive),
  listFiles: listFiles(guangyaDrive),
  locateUpload: locateUpload(guangyaDrive),
  createDownloadRequest: download(guangyaDrive),
  createMultipartUpload: beginUpload(guangyaDrive, guangyaUpload, guangyaDigests),
  presignUploadPart: signPart(guangyaParts),
  presignUploadParts: guangyaParts,
  completeMultipartUpload: finishUpload(guangyaDrive, guangyaUpload),
  abortMultipartUpload: abortUpload(guangyaUpload),
}
