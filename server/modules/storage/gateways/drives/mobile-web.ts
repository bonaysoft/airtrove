import { Buffer } from 'node:buffer'
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto'
import { z } from 'zod'
import { type DriveContext, DriveError, type DriveFactory, saveUnconfirmed } from './client'
import {
  bytes,
  checkComplete,
  checkParts,
  MiB,
  nonempty,
  parseJson,
  read,
  requestText,
  scopedParts,
  selected,
  trustedUrl,
  waitForConfirmation,
} from './guangya-mobile-pan123-tianyi'
import type { UploadFactory } from './upload'

const personal = 'https://personal-kd-njs.yun.139.com/hcy/file/'
const recycle = 'https://personal-kd-njs.yun.139.com/hcy/recyclebin/'
const share = 'https://share-kd-njs.yun.139.com/yun-share/richlifeApp/devapp/'
const domains = ['yun.139.com', 'mcloud.139.com', 'cmecloud.cn']
const origin = { Origin: 'https://yun.139.com', Referer: 'https://yun.139.com/' }
const contentType = 'application/octet-stream'
const pageSize = 100
const device = '||9|7.14.0|chrome|120.0.0.0|||windows 10||zh-CN|||'
const protocolKey = Buffer.from('PVGDwmcvfs1uV3d1')
const code = z.union([nonempty, z.int()]).transform(String)
const envelope = z.object({
  success: z.boolean(),
  code: code.optional(),
  resultCode: code.optional(),
  data: z.unknown().optional(),
})
const item = z.object({
  name: nonempty,
  updatedAt: z.string().optional(),
  fileId: nonempty.optional(),
  catalogId: nonempty.optional(),
  catalogID: nonempty.optional(),
})
const fileSize = z.union([bytes, z.string().regex(/^\d+$/u).transform(Number).pipe(bytes)])
const listing = z.object({
  items: z.array(
    z.discriminatedUnion('type', [
      item.extend({ type: z.literal('folder') }),
      item.extend({ type: z.literal('file'), size: fileSize }),
    ]),
  ),
  nextPageCursor: z.string().nullish(),
})
const created = z.object({ fileId: nonempty, fileName: nonempty.optional() })
const download = z.object({
  url: z.string().nullish(),
  cdnSwitch: z.boolean().nullish(),
  cdnUrl: z.string().nullish(),
})
const shareItem = z.object({
  path: nonempty.optional(),
  illegalResult: z.literal(1),
  illegalType: z.literal(1),
  udTime: z.string().optional(),
})
const shared = z.object({
  expireTime: z.string().refine((value) => {
    if (!value) return true
    const stamp = /^(\d{4})(\d\d)(\d\d)(\d\d)(\d\d)(\d\d)$/u.exec(value)
    if (!stamp) return false
    const [, y, m, d, h, min, s] = stamp
    return Date.parse(`${y}-${m}-${d}T${h}:${min}:${s}+08:00`) > Date.now()
  }),
  nodNum: bytes,
  caLst: z.array(shareItem.extend({ caID: nonempty, caName: nonempty })).nullish(),
  coLst: z
    .array(shareItem.extend({ coID: nonempty, coName: nonempty, coSize: fileSize, coPath: nonempty.optional() }))
    .nullish(),
})
const task = z.object({ taskID: nonempty })
const taskDetail = z.object({ batchOprTask: z.object({ taskStatus: z.int(), taskResultCode: z.int().optional() }) })
const taskId = z.union([
  task,
  z.object({ taskId: nonempty }).transform(({ taskId }) => ({ taskID: taskId })),
  z.object({ createBatchOprTaskRes: task }).transform((value) => value.createBatchOprTaskRes),
])
const taskStatus = z.union([
  taskDetail,
  z.object({ queryBatchOprTaskDetailRes: taskDetail }).transform((value) => value.queryBatchOprTaskDetailRes),
])

function sign(body: string) {
  const stamp = new Date(Date.now() + 8 * 3_600_000).toISOString().slice(0, 19).replace('T', ' ')
  const nonce = randomBytes(8).toString('hex')
  const md5 = (text: string) => createHash('md5').update(text).digest('hex')
  const sorted = Buffer.from([...encodeURIComponent(body)].sort().join('')).toString('base64')
  const signature = md5(md5(sorted) + md5(`${stamp}:${nonce}`)).toUpperCase()
  return `${stamp},${nonce},${signature}`
}

function encodeMessage(text: string) {
  const iv = randomBytes(16)
  const cipher = createCipheriv('aes-128-cbc', protocolKey, iv)
  return JSON.stringify(Buffer.concat([iv, cipher.update(Buffer.from(text)), cipher.final()]).toString('base64'))
}

function decodeMessage(text: string) {
  const raw = Buffer.from(read(z.base64(), text.trim()), 'base64')
  try {
    const decipher = createDecipheriv('aes-128-cbc', protocolKey, raw.subarray(0, 16))
    return Buffer.concat([decipher.update(raw.subarray(16)), decipher.final()])
  } catch {
    throw new DriveError('invalid')
  }
}

function mobile(context: DriveContext) {
  const authorization = read(z.base64(), context.credential.trim().replace(/^Basic +/iu, ''), 'authorization')
  const [, account] = read(
    z.string().regex(/^[^:\s]+:[^:\s]+:.+$/u),
    Buffer.from(authorization, 'base64').toString('utf8'),
    'authorization',
  ).split(':')
  const commonAccountInfo = { account, accountType: 1 }
  const id = crypto.randomUUID().replaceAll('-', '')
  async function post(path: string, request: object, encrypted = false) {
    const body = JSON.stringify(request)
    const headers: Record<string, string> = encrypted
      ? { 'hcy-cool-flag': '1', 'X-DeviceInfo': `||3|12.27.0|||${id}||||||` }
      : {
          'Mcloud-Sign': sign(body),
          'Mcloud-Channel': '1000101',
          'Mcloud-Client': '10701',
          'Mcloud-Route': '001',
          'Mcloud-Version': '7.14.0',
          'X-DeviceInfo': device,
          'Cms-Device': 'default',
          Caller: 'web',
          'X-huawei-channelSrc': '10000034',
          'X-inner-ntwk': '2',
          'X-m4c-caller': 'PC',
          'X-m4c-src': '10002',
          'X-SvcType': '1',
          'X-Yun-Api-Version': 'v1',
          'X-Yun-App-Channel': '10000034',
          'X-Yun-Channel-Source': '10000034',
          'X-Yun-Client-Info': `${device}dW5kZWZpbmVk||`,
          'X-Yun-Module-Type': '100',
          'X-Yun-Svc-Type': '1',
        }
    const targetUrl = path.startsWith('https://') ? path : (encrypted ? share : personal) + path
    const text = await requestText(
      context.fetch,
      targetUrl,
      {
        method: 'POST',
        headers: {
          ...origin,
          ...headers,
          Accept: 'application/json, text/plain, */*',
          Authorization: `Basic ${authorization}`,
          'Content-Type': 'application/json',
        },
        body: encrypted ? encodeMessage(body) : body,
      },
      encrypted,
    )
    const result = read(envelope, parseJson(encrypted ? decodeMessage(text).toString('utf8') : text))
    const codes = [result.code, result.resultCode]
    if (codes.some((c) => c && /^(401|403|9100|200000401|20000100[123])$/u.test(c))) {
      throw new DriveError('authorization')
    }
    if (!result.success || codes.some((c) => c && !/^0+$/u.test(c)))
      throw new DriveError(encrypted ? 'share' : 'rejected')
    return result.data
  }
  return { post, commonAccountInfo, account }
}

function ensureName(file: z.infer<typeof created>, name: string) {
  if (file.fileName !== undefined && file.fileName !== name) throw new DriveError('conflict')
}

export const mobileWebDrive: DriveFactory = (context) => {
  const { post, account, commonAccountInfo } = mobile(context)
  return {
    rootId: '/',
    async quota() {
      const detail = read(
        z.object({
          diskSize: z.coerce.number().nonnegative(),
          freeDiskSize: z.coerce.number().nonnegative(),
        }),
        await post('https://user-njs.yun.139.com/user/disk/quota/detail', {}),
      )
      if (detail.diskSize <= 0) return null
      let name: string | undefined
      try {
        const info = await post('https://yun.139.com/orchestration/personalCloud/user/v1.0/qryUserExternInfo', {
          qryUserExternInfoReq: { commonAccountInfo },
        })
        const parsed = z
          .object({ qryUserExternInfoRsp: z.object({ nickName: z.string().optional() }).optional() })
          .safeParse(info)
        if (parsed.success && parsed.data.qryUserExternInfoRsp?.nickName?.trim()) {
          name = parsed.data.qryUserExternInfoRsp.nickName.trim()
        }
      } catch {
        name = undefined
      }
      if (!name && account) {
        name = /^1\d{10}$/u.test(account) ? `${account.slice(0, 3)}****${account.slice(-4)}` : account
      }
      const totalBytes = Math.round(detail.diskSize * MiB)
      const usedBytes = Math.max(0, Math.round((detail.diskSize - detail.freeDiskSize) * MiB))
      return { totalBytes, usedBytes, ...(name ? { account: { name } } : {}) }
    },
    async list(parentId, cursor) {
      const page = read(
        listing,
        await post('list', {
          parentFileId: parentId,
          pageInfo: { pageCursor: cursor ?? '', pageSize },
          orderBy: 'updated_at',
          orderDirection: 'DESC',
          imageThumbnailStyleList: ['Small', 'Large'],
        }),
      )
      if (page.nextPageCursor && (!page.items.length || page.nextPageCursor === cursor)) throw new DriveError('invalid')
      return {
        items: page.items.map((file) => ({
          id: read(nonempty, file.fileId ?? file.catalogId ?? file.catalogID),
          name: file.name,
          folder: file.type === 'folder',
          sizeBytes: file.type === 'folder' ? 0 : file.size,
          revision: file.updatedAt,
        })),
        next: page.nextPageCursor || null,
      }
    },
    async createFolder(parentFileId, name) {
      const folder = read(
        created,
        await post('create', {
          name,
          parentFileId,
          description: '',
          type: 'folder',
          fileRenameMode: 'force_rename',
        }),
      )
      ensureName(folder, name)
      return folder.fileId
    },
    async rename(file, name) {
      await post('update', { fileId: file.id, name, description: '' })
    },
    async remove(file) {
      await post(`${recycle}batchTrash`, { fileIds: [file.id] })
    },
    async download(file) {
      const data = read(download, await post('getDownloadUrl', { fileId: file.id }))
      const url = read(nonempty, (data.cdnSwitch && data.cdnUrl) || data.url || data.cdnUrl)
      return { url: trustedUrl(url, domains), headers: { ...origin }, getOnly: true }
    },
    async openShare({ code, passcode }) {
      return {
        rootId: 'root',
        async list(parentId, cursor) {
          const start = cursor === null ? 1 : read(z.int().positive(), Number(cursor))
          const page = read(
            shared,
            await post(
              'IOutLink/getOutLinkInfoV6',
              {
                getOutLinkInfoReq: {
                  account,
                  linkID: code,
                  passwd: passcode ?? '',
                  caSrt: 1,
                  coSrt: 1,
                  srtDr: 0,
                  pCaID: parentId,
                  bNum: start,
                  eNum: start + pageSize - 1,
                },
                commonAccountInfo,
              },
              true,
            ),
            'share',
          )
          const items = [
            ...(page.caLst ?? []).map((f) => ({
              id: f.path ?? f.caID,
              name: f.caName,
              folder: true,
              sizeBytes: 0,
              revision: f.udTime,
            })),
            ...(page.coLst ?? []).map((f) => ({
              id: f.path ?? f.coPath ?? f.coID,
              name: f.coName,
              folder: false,
              sizeBytes: f.coSize,
              revision: f.udTime,
            })),
          ]
          if (page.nodNum && !items.length) throw new DriveError('share')
          const next = start + items.length
          return { items, next: next <= page.nodNum ? String(next) : null }
        },
        async save(_parentId, files, destinationId) {
          const needPassword = Boolean(passcode)
          const { taskID } = read(
            taskId,
            await post(
              'IBatchOprTask/createOuterLinkBatchOprTask',
              {
                createOuterLinkBatchOprTaskReq: {
                  msisdn: account,
                  ownerAccount: '',
                  taskType: 1,
                  linkID: code,
                  needPassword,
                  taskInfo: {
                    linkID: code,
                    needPassword,
                    contentInfoList: selected(files).map((f) => f.id),
                    catalogInfoList: [],
                    newCatalogID: destinationId,
                    newCatalogName: '全部',
                  },
                },
                commonAccountInfo,
              },
              true,
            ),
          )
          await waitForConfirmation(async () => {
            const { batchOprTask } = read(
              taskStatus,
              await saveUnconfirmed(
                post(
                  'IBatchOprTask/queryBatchOprTaskDetail',
                  {
                    queryBatchOprTaskDetailReq: { taskID, msisdn: account, commonAccountInfo },
                  },
                  true,
                ),
              ),
            )
            if ([0, 1, 5].includes(batchOprTask.taskStatus)) return false
            if (batchOprTask.taskStatus !== 2 || batchOprTask.taskResultCode !== 1) throw new DriveError('rejected')
            return true
          })
        },
      }
    },
  }
}

const hash = z.string().regex(/^[\da-f]{64}$/u)
const createResult = created.extend({ exist: z.boolean().nullish(), rapidUpload: z.boolean().nullish() })
const session = z.object({
  fileId: nonempty,
  uploadId: nonempty,
  contentHash: hash,
  total: z.int().positive(),
  size: z.int().positive(),
})
const grantResult = z.object({
  fileId: nonempty.optional(),
  uploadId: nonempty.optional(),
  partInfos: z.array(z.object({ partNumber: z.int().positive(), uploadUrl: nonempty })),
})

function partInfos(total: number, size: number, numbers: number[]) {
  return numbers.map((partNumber) => {
    const partOffset = (partNumber - 1) * size
    return { partNumber, partSize: Math.min(total - partOffset, size), parallelHashCtx: { partOffset } }
  })
}

export const mobileWebUpload: UploadFactory = (context) => {
  const { post, commonAccountInfo } = mobile(context)
  return {
    async start({ parentId, name, totalBytes: total, hashes }) {
      const size = total > 30 * 1024 * MiB ? 512 * MiB : 100 * MiB
      const count = Math.min(100, Math.ceil(total / size))
      const contentHash = read(hash, hashes.sha256)
      const result = await post('create', {
        contentHash,
        contentHashAlgorithm: 'SHA256',
        contentType,
        parallelUpload: false,
        partInfos: partInfos(
          total,
          size,
          Array.from({ length: count }, (_, i) => i + 1),
        ),
        size: total,
        parentFileId: parentId,
        name,
        type: 'file',
        fileRenameMode: 'auto_rename',
      })
      const file = read(createResult, result)
      ensureName(file, name)
      if (file.exist || file.rapidUpload)
        return { state: null, instant: true, resultEtag: contentHash, fileId: file.fileId }
      const { uploadId } = read(z.object({ uploadId: nonempty }), result)
      return { state: { fileId: file.fileId, uploadId, contentHash, total, size }, partSizeBytes: size }
    },
    async grants(state, partNumbers) {
      const { fileId, uploadId, total, size } = read(session, state)
      checkParts(Math.ceil(total / size), partNumbers)
      const grants = []
      for (let i = 0; i < partNumbers.length; i += 100) {
        const batch = partNumbers.slice(i, i + 100)
        const response = read(
          grantResult,
          await post('getUploadUrl', {
            fileId,
            uploadId,
            partInfos: partInfos(total, size, batch),
            commonAccountInfo,
          }),
        )
        if ((response.fileId && response.fileId !== fileId) || (response.uploadId && response.uploadId !== uploadId)) {
          throw new DriveError('invalid')
        }
        for (const partNumber of batch) {
          const item = response.partInfos.find((part) => part.partNumber === partNumber)
          const url = trustedUrl(read(nonempty, item?.uploadUrl), domains)
          grants.push({
            partNumber,
            url,
            method: 'PUT' as const,
            headers: { ...origin, 'Content-Type': contentType },
            expiresAt: Date.now() + 10 * 60_000,
          })
        }
      }
      return scopedParts(grants, context.credential)
    },
    async complete(state, parts) {
      const { fileId, uploadId, total, size, contentHash } = read(session, state)
      checkComplete(Math.ceil(total / size), parts)
      await post('complete', { fileId, uploadId, contentHash, contentHashAlgorithm: 'SHA256' })
      return { resultEtag: contentHash, fileId }
    },
  }
}
