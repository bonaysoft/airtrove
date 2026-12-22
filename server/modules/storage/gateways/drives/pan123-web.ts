import { Buffer } from 'node:buffer'
import { randomInt } from 'node:crypto'
import { crc32 } from 'node:zlib'
import { z } from 'zod'
import { type DriveContext, DriveError, type DriveFactory, saveUnconfirmed } from './client'
import { sanitizeDetail } from './drive-request'
import {
  bearer,
  bytes,
  checkComplete,
  checkParts,
  MiB,
  md5,
  metadataText,
  nonempty,
  numericId,
  parseJson,
  read,
  requestText,
  scopedParts,
  selected,
  trustedUrl,
  waitForConfirmation,
} from './guangya-mobile-pan123-tianyi'
import { listedFile } from './tree'
import type { UploadFactory } from './upload'

const personal = 'https://yun.123pan.cn'
const control = 'https://api.123278.com'
const shares = 'https://www.123865.com'
const domains = ['123pan.com', '123pan.cn', '123865.com', '123278.com', 'cjjd18.com', '123295.com', 'cjjd19.com']
const copy = '/restful/goapi/v1/file/copy/save'
const fileId = z.object({ FileId: numericId })
const entry = fileId.extend({ FileName: nonempty, UpdateAt: z.string().optional() })
const entries = z
  .array(
    z.discriminatedUnion('Type', [
      entry.extend({ Type: z.literal(1) }),
      entry.extend({ Type: z.literal(0), Etag: nonempty, S3KeyFlag: z.string().optional(), Size: bytes }),
    ]),
  )
  .transform((items) =>
    items.map((file) => {
      const item = { id: file.FileId, name: file.FileName }
      return file.Type === 1
        ? { ...item, folder: true, sizeBytes: 0, revision: file.UpdateAt }
        : {
            ...item,
            folder: false,
            sizeBytes: file.Size,
            revision: file.Etag,
            digest: { algorithm: 'md5' as const, value: file.Etag },
            extra: file.S3KeyFlag,
          }
    }),
  )
const page = z.object({
  InfoList: entries,
  Next: z.union([z.string(), z.int()]).transform(String),
  Total: bytes.optional(),
  Len: bytes.optional(),
})
const sharePage = page.extend({ Expired: z.literal(false), IsPaidPreview: z.literal(false).optional() })
const envelope = z.object({
  code: z.int(),
  data: z.unknown().optional(),
  success: z.literal(true).optional(),
  message: z.unknown().optional(),
})
const task = z.object({ taskID: z.union([nonempty, numericId]) })
const taskState = z.object({
  status: z.int(),
  errorCode: z.int().optional(),
  message: z.unknown().optional(),
  errorMsg: z.unknown().optional(),
  msg: z.unknown().optional(),
})
const DETAIL_LIMIT = 300
const REFUSALS = [
  {
    pattern: /空间不足|容量不足|空间已满|存储空间|space/iu,
    reason: 'rejected' as const,
    detail: '123pan: the drive is out of space.',
  },
  {
    pattern: /过大|超过.{0,12}(大小|上限|限制)|单文件|too large|size limit/iu,
    reason: 'rejected' as const,
    detail: '123pan: the file is larger than this account may save.',
  },
  {
    pattern: /过期|失效|取消分享|分享.{0,6}不存在|expired/iu,
    reason: 'share' as const,
    detail: '123pan: the share has expired or was cancelled.',
  },
] as const

function refusalMessage(value: unknown) {
  return typeof value === 'string' && value.trim() ? value.trim() : ''
}

function cleanRefusal(context: DriveContext, passcode: string | undefined, text: string) {
  let value = text
  for (const secret of [context.credential, passcode]) {
    if (secret) value = value.split(secret).join('[redacted]')
  }
  const clean = sanitizeDetail(value) ?? ''
  return clean.length > DETAIL_LIMIT ? clean.slice(0, DETAIL_LIMIT) : clean
}

function classifyRefusal(text: string) {
  return REFUSALS.find((rule) => rule.pattern.test(text)) ?? null
}

function taskRefusal(state: { message?: unknown; errorMsg?: unknown; msg?: unknown }) {
  for (const value of [state.message, state.errorMsg, state.msg]) {
    const text = refusalMessage(value)
    if (text) return text
  }
  return ''
}

type RawJsonNumber = { readonly rawJSON: string }

function numberId(value: string): RawJsonNumber {
  return (JSON as JSON & { rawJSON(value: string): RawJsonNumber }).rawJSON(
    read(z.string().regex(/^(0|[1-9]\d*)$/u), value),
  )
}

function sign(url: URL) {
  const stamp = Math.floor(Date.now() / 1000)
  const minute = new Date((stamp + 8 * 3600) * 1000).toISOString().slice(0, 16).replace(/\D/gu, '')
  const name = crc32(minute.replace(/\d/gu, (digit) => 'adefghlmyi'[Number(digit)]))
  const nonce = randomInt(10_000_000)
  const digest = crc32(
    [stamp, nonce, url.origin === shares ? url.pathname + url.search : url.pathname, 'web', 3, name].join('|'),
  )
  url.searchParams.set(String(name), `${stamp}-${nonce}-${digest}`)
  return url.href
}

function pan(context: DriveContext) {
  return async (
    path: string,
    options: { share?: boolean; passcode?: string; query?: Record<string, string>; body?: object } = {},
  ) => {
    const origin = options.share ? shares : personal
    const url = new URL((options.share ? '/api' : '/b/api') + path, options.share ? shares : control)
    url.search = new URLSearchParams(options.query).toString()
    const result = read(
      envelope,
      parseJson(
        await requestText(
          context.fetch,
          sign(url),
          {
            method: options.body ? 'POST' : 'GET',
            headers: {
              'Content-Type': 'application/json',
              Authorization: bearer(context.credential),
              'App-Version': '3',
              Platform: 'web',
              Origin: origin,
              Referer: `${origin}/`,
            },
            body: JSON.stringify(options.body),
          },
          options.share,
        ),
      ),
    )
    if (result.code === 401 || result.code === 403) throw new DriveError('authorization')
    if (result.code !== 0) {
      const message = cleanRefusal(context, options.passcode, refusalMessage(result.message))
      const classified = classifyRefusal(message)
      throw new DriveError(classified?.reason ?? (options.share ? 'share' : 'rejected'), classified?.detail, {
        cause: new Error(`123pan answered code ${result.code}${message ? `: ${message}` : ''}`),
      })
    }
    return result.data
  }
}

function nameDownloadRefusal(error: unknown): never {
  if (error instanceof DriveError && error.cause instanceof Error)
    throw new DriveError('rejected', error.cause.message, { cause: error.cause })
  throw error
}

async function resolveDownload(request: typeof fetch, raw: string) {
  const outer = URL.parse(trustedUrl(raw, domains))
  if (!outer) throw new DriveError('invalid')
  const encoded = outer.searchParams.get('params')
  const url = encoded ? trustedUrl(Buffer.from(encoded, 'base64').toString('utf8'), domains) : outer.href
  try {
    const response = await request(url, {
      headers: { Referer: `${personal}/`, Range: 'bytes=0-0' },
      redirect: 'manual',
    })
    if (response.status === 302) {
      await response.body?.cancel()
      return trustedUrl(read(nonempty, response.headers.get('Location')), domains)
    }
    if (response.ok && response.headers.get('Content-Type')?.includes('application/json')) {
      const body = read(
        z.object({ data: z.object({ redirect_url: nonempty }) }),
        parseJson(await metadataText(response)),
      )
      return trustedUrl(body.data.redirect_url, domains)
    }
    await response.body?.cancel()
    if (!response.ok) throw new DriveError('rejected', `123pan answered the download with HTTP ${response.status}`)
    if (response.headers.get('Content-Type')?.includes('text/html')) throw new DriveError('rejected')
    return url
  } catch (error) {
    if (error instanceof DriveError) throw error
    throw new DriveError('unavailable')
  }
}

export const pan123WebDrive: DriveFactory = (context) => {
  const api = pan(context)
  const list = (share?: { code: string; passcode?: string }) => async (parentId: string, cursor: string | null) => {
    const [index, next] =
      cursor === null ? ([1, '0'] as const) : read(z.tuple([z.int().positive(), nonempty]), parseJson(cursor))
    const common = {
      limit: '100',
      next: share ? next : '0',
      orderBy: 'file_id',
      orderDirection: 'desc',
      Page: String(index),
    }
    const data = share
      ? read(
          sharePage,
          await api('/share/get', {
            share: true,
            passcode: share.passcode,
            query: { ...common, shareKey: share.code, SharePwd: share.passcode ?? '', ParentFileId: parentId },
          }),
          'share',
        )
      : read(
          page,
          await api('/file/list/new', {
            query: {
              ...common,
              parentFileId: parentId,
              driveId: '0',
              trashed: 'false',
              SearchData: '',
              OnlyLookAbnormalFile: '0',
              event: 'homeListFile',
              operateType: '4',
              inDirectSpace: 'false',
            },
          }),
        )
    const final = data.Next === '-1' || (data.Next === '' && data.Len === data.InfoList.length)
    if (!final && (!data.InfoList.length || !data.Next || (index > 1 && data.Next === next)))
      throw new DriveError('invalid')
    if (data.Total && !data.InfoList.length) throw new DriveError('invalid')
    return { items: data.InfoList, next: final ? null : JSON.stringify([index + 1, data.Next]) }
  }
  return {
    rootId: '0',
    async quota() {
      const info = read(
        z.object({
          Nickname: z.string().optional(),
          Vip: z.boolean().optional(),
          SpacePermanent: z.coerce.number().nonnegative(),
          SpaceTemp: z.coerce.number().nonnegative().optional(),
          SpaceUsed: z.coerce.number().nonnegative(),
        }),
        await api('/user/info'),
      )
      const total = info.SpacePermanent + (info.SpaceTemp ?? 0)
      if (total <= 0) return null
      const name = info.Nickname?.trim() || undefined
      const tier = info.Vip === undefined ? undefined : info.Vip ? 'vip' : 'free'
      return {
        totalBytes: total,
        usedBytes: info.SpaceUsed,
        ...(name || tier ? { account: { ...(name ? { name } : {}), ...(tier ? { tier } : {}) } } : {}),
      }
    },
    list: list(),
    async createFolder(parentId, name) {
      const result = await api('/file/upload_request', {
        body: {
          driveId: 0,
          etag: '',
          fileName: name,
          parentFileId: numberId(parentId),
          size: 0,
          type: 1,
        },
      })
      const folder = read(z.union([fileId, z.object({ Info: fileId })]), result)
      return 'Info' in folder ? folder.Info.FileId : folder.FileId
    },
    async rename(file, name) {
      await api('/file/rename', { body: { driveId: 0, fileId: numberId(file.id), fileName: name } })
    },
    async remove(file) {
      await api('/file/trash', {
        body: { driveId: 0, operation: true, fileTrashInfoList: [{ FileId: numberId(file.id) }] },
      })
    },
    async download(file) {
      const result = await api('/file/download_info', {
        body: {
          driveId: 0,
          fileId: numberId(file.id),
          fileName: file.name,
          size: file.sizeBytes,
          type: 0,
          etag: read(nonempty, file.revision),
          s3keyFlag: read(z.string(), file.extra),
        },
      }).catch(nameDownloadRefusal)
      const { DownloadUrl } = read(z.object({ DownloadUrl: nonempty }), result)
      return {
        url: await resolveDownload(context.fetch, DownloadUrl),
        headers: { Referer: `${personal}/` },
        getOnly: true,
      }
    },
    async openShare(share) {
      return {
        rootId: '0',
        list: list(share),
        async save(parentId, files, destinationId) {
          const fileList = selected(files).map((file) => ({
            fileID: numberId(file.id),
            size: file.sizeBytes,
            etag: read(nonempty, file.revision),
            type: 0,
            parentFileID: numberId(destinationId),
            fileName: file.name,
            driveID: 0,
          }))
          const { taskID } = read(
            task,
            await api(copy, {
              share: true,
              passcode: share.passcode,
              body: {
                fileList,
                shareKey: share.code,
                sharePwd: share.passcode ?? null,
                currentLevel: parentId === '0' ? 0 : 1,
                superAdmin: null,
              },
            }),
          )
          let lastStatus = -1
          let checks = 0
          try {
            await waitForConfirmation(async () => {
              checks += 1
              const state = read(
                taskState,
                await saveUnconfirmed(api(`${copy}/get`, { share: true, passcode: share.passcode, query: { taskID } })),
              )
              const { status, errorCode } = state
              lastStatus = status
              if (errorCode || status < 0 || status > 2) {
                const text = cleanRefusal(context, share.passcode, taskRefusal(state))
                throw new DriveError('rejected', classifyRefusal(text)?.detail, {
                  cause: new Error(
                    `123pan copy task ${taskID} answered status ${status}, errorCode ${errorCode ?? 0}${text ? `: ${text}` : ''}`,
                  ),
                })
              }
              return status === 2
            })
          } catch (error) {
            if (error instanceof DriveError && error.reason === 'pending') {
              throw new DriveError('pending', undefined, {
                cause: new Error(`123pan copy task ${taskID} was still at status ${lastStatus} after ${checks} checks`),
              })
            }
            throw error
          }
        },
      }
    },
  }
}

const zeroOrId = z.union([numericId, z.literal(0), z.literal('0')]).transform(String)
const identity = entry.extend({ ParentFileId: zeroOrId, Type: z.literal(0), Size: bytes, Etag: nonempty })
const reuse = z.object({ FileId: zeroOrId.optional(), Key: z.string().optional(), Info: identity.nullish() })
const SLICE_SIZES = [16, 32, 64, 128, 256, 512, 1024].map((size) => size * MiB)
const chunkSize = z.number().refine((size) => SLICE_SIZES.includes(size))
const requestedSize = z.string().regex(/^\d+$/).transform(Number).pipe(chunkSize)

const transfer = fileId.extend({
  StorageNode: nonempty,
  Bucket: nonempty,
  Key: nonempty,
  UploadId: nonempty,
})
const session = transfer.extend({
  total: z.int().positive(),
  etag: md5,
  size: chunkSize,
  parentId: zeroOrId,
  name: nonempty,
})
type Target = { parentId: string; name: string; total: number; etag: string }
function checkFile(info: z.infer<typeof identity>, target: Target) {
  if (
    info.ParentFileId !== target.parentId ||
    info.FileName !== target.name ||
    info.Size !== target.total ||
    info.Etag.toLowerCase() !== target.etag
  )
    throw new DriveError('conflict')
}

async function verifyReuse(context: DriveContext, result: unknown, target: Target) {
  const { Key, Info } = read(reuse, result)
  if (Info) {
    checkFile(Info, target)
    return Info.FileId
  }
  const { FileId } = read(reuse, result)
  if (!FileId) throw new DriveError('invalid')
  if (FileId !== '0') return FileId
  read(nonempty, Key)
  const file = await listedFile(pan123WebDrive(context), target.parentId, target.name, target.total)
  if (read(nonempty, file.revision).toLowerCase() !== target.etag) throw new DriveError('conflict')
  return file.id
}

function remote({ StorageNode, Bucket, Key, UploadId }: z.infer<typeof transfer>) {
  return { StorageNode, bucket: Bucket, key: Key, uploadId: UploadId }
}

const urls = z.object({ presignedUrls: z.record(z.string(), nonempty) })

export const pan123WebUpload: UploadFactory = (context) => {
  const api = pan(context)
  return {
    async start({ parentId, name, totalBytes, hashes }) {
      const etag = read(md5, hashes.md5)
      const result = await api('/file/upload_request', {
        body: {
          RequestSource: null,
          driveId: 0,
          etag,
          fileName: name,
          parentFileId: numberId(parentId),
          size: totalBytes,
          type: 0,
        },
      })
      const target = { parentId, name, total: totalBytes, etag }
      const { Reuse } = read(z.object({ Reuse: z.boolean() }), result)
      if (Reuse) {
        const fileId = await verifyReuse(context, result, target)
        return { instant: true, state: null, resultEtag: etag, fileId }
      }
      const { SliceSize: size, ...task } = read(transfer.extend({ SliceSize: requestedSize }), result)
      if (Math.ceil(totalBytes / size) > 10_000) throw new DriveError('rejected')
      if (totalBytes > size) {
        const listed = await api('/file/s3_list_upload_parts', { body: remote(task) })
        read(z.object({ Parts: z.union([z.null(), z.array(z.unknown()).length(0)]) }), listed)
      }
      return { state: { ...task, ...target, size }, partSizeBytes: size }
    },
    async grants(state, partNumbers) {
      const task = read(session, state)
      const count = Math.ceil(task.total / task.size)
      checkParts(count, partNumbers)
      const path = count === 1 ? '/file/s3_upload_object/auth' : '/file/s3_repare_upload_parts_batch'
      const batches: number[][] = []
      for (const number of partNumbers) {
        const last = batches.at(-1)
        if (last && last.length < 10 && last[last.length - 1] + 1 === number) last.push(number)
        else batches.push([number])
      }
      const grants = []
      for (const batch of batches) {
        const result = read(
          urls,
          await api(path, {
            body: {
              ...remote(task),
              partNumberStart: batch[0],
              partNumberEnd: batch[0] + batch.length,
            },
          }),
        )
        for (const partNumber of batch) {
          const url = trustedUrl(read(nonempty, result.presignedUrls[partNumber]), domains)
          grants.push({
            partNumber,
            url,
            method: 'PUT' as const,
            headers: { Referer: `${personal}/` },
            expiresAt: Date.now() + 10 * 60_000,
          })
        }
      }
      return scopedParts(grants, context.credential)
    },
    async complete(state, parts) {
      const task = read(session, state)
      checkComplete(Math.ceil(task.total / task.size), parts)
      const result = await api('/file/upload_complete/v2', {
        body: {
          ...remote(task),
          fileId: numberId(task.FileId),
          fileSize: task.total,
          isMultipart: task.total > task.size,
        },
      })
      const info = read(z.object({ file_info: identity.optional() }).nullish(), result)?.file_info
      if (info) checkFile(info, task)
      return { resultEtag: task.etag, fileId: info?.FileId ?? task.FileId }
    },
  }
}
