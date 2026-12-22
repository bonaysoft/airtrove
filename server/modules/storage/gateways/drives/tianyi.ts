import { Buffer } from 'node:buffer'
import { constants, createCipheriv, createHash, createHmac, publicEncrypt } from 'node:crypto'
import { z } from 'zod'
import type { DigestRequest, StorageGateway } from '../../ports'
import { type DriveContext, DriveError, type DriveFactory, saveUnconfirmed } from './client'
import {
  bytes,
  checkComplete,
  checkParts,
  decoded,
  MiB,
  md5,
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
import { abortUpload, beginUpload, finishUpload, signPart, signParts } from './multipart'
import { listShareFiles, transferShare } from './share'
import { download, listFiles, listFolders, locateUpload, probe, readQuota, removeFile } from './tree'
import type { UploadFactory } from './upload'

const origin = 'https://cloud.189.cn'
const uploadOrigin = 'https://upload.cloud.189.cn'
const domains = ['cloud.189.cn', 'ctyun.cn', 'ctyunapi.cn', 'ctyunxs.cn']
const accept = 'application/json;charset=UTF-8'
const pageSize = 60
const sliceSize = 10 * MiB
const folderId = z.union([
  numericId,
  z
    .union([z.string(), z.int()])
    .transform(String)
    .pipe(z.string().regex(/^(?:0|-1[1-6])$/u)),
])
const status = z.object({
  res_code: z.int().optional(),
  success: z.boolean().optional(),
  errorCode: z.string().optional(),
})
const success = z.object({ res_code: z.literal(0) })
const folder = z.object({ id: folderId, name: nonempty, lastOpTime: z.string().optional() })
const file = folder.extend({ id: numericId, size: bytes, md5: z.string().optional() })
const directory = success.extend({
  fileListAO: z.object({ count: bytes, fileList: z.array(file).optional(), folderList: z.array(folder).optional() }),
})
// [spec: cloud-drives/providers]
const unexpired = ({ expireTime, expireType }: { expireTime: number; expireType?: number }) =>
  expireType === 1 ? expireTime > 0 : expireTime === 0 || expireTime > Date.now()
const expiry = { expireTime: bytes, expireType: z.int().optional() }
const summary = success
  .extend({
    shareId: numericId,
    fileId: numericId,
    shareMode: z.int(),
    isFolder: z.boolean(),
    ...expiry,
    reviewStatus: z.literal(1),
    needAccessCode: z.union([z.literal(0), z.literal(1)]),
    accessCode: z.string().optional(),
  })
  .refine(unexpired)
const sharePage = directory.extend(expiry).refine(unexpired)
const task = success.extend({ taskId: z.union([nonempty, numericId]) })
const taskStatus = success.extend({
  taskStatus: z.int(),
  failedCount: bytes.optional(),
  successedCount: bytes.optional(),
  subTaskCount: bytes.optional(),
})
const urls = success.extend({ fileDownloadUrl: z.string().optional(), downloadUrl: z.string().optional() })
const authorizationErrors = ['InvalidSessionKey', 'SessionKeyExpired', 'InvalidAccessToken', 'UserNotLogin']

function tianyi(context: DriveContext) {
  const cookie = read(z.string().regex(/^[^\s;=]+=[^\r\n]+$/u), context.credential.trim(), 'authorization')
  async function call(path: string, input: Record<string, string> = {}, post = false) {
    const isShare = path.startsWith('/api/open/share/')
    const url = new URL(`${path}.action`, origin)
    url.searchParams.set('noCache', crypto.randomUUID())
    const headers: Record<string, string> = { Accept: accept, Cookie: cookie, Referer: `${origin}/` }
    if (isShare) headers['Sign-Type'] = '1'
    const params = new URLSearchParams(input)
    if (post) headers['Content-Type'] = 'application/x-www-form-urlencoded;charset=UTF-8'
    else for (const [name, value] of params) url.searchParams.set(name, value)
    const data = parseJson(
      await requestText(
        context.fetch,
        url.href,
        {
          method: post ? 'POST' : 'GET',
          headers,
          body: post ? params.toString() : undefined,
        },
        isShare,
      ),
    )
    const result = read(status, data)
    if (result.res_code === 401 || authorizationErrors.some((code) => code === result.errorCode)) {
      throw new DriveError('authorization')
    }
    if (result.errorCode || result.res_code || result.success === false)
      throw new DriveError(isShare ? 'share' : 'rejected')
    return data
  }
  return { call, cookie }
}

function page(cursor: string | null) {
  return { pageNum: String(cursor === null ? 1 : read(z.int().positive(), Number(cursor))), pageSize: String(pageSize) }
}

function entries({ fileListAO }: z.infer<typeof directory>, cursor: string) {
  const items = [
    ...(fileListAO.folderList ?? []).map((f) => ({
      id: f.id,
      name: f.name,
      folder: true,
      sizeBytes: 0,
      revision: f.lastOpTime,
    })),
    ...(fileListAO.fileList ?? []).map((f) => ({
      id: f.id,
      name: f.name,
      folder: false,
      sizeBytes: f.size,
      revision: f.md5 || f.lastOpTime,
      ...(f.md5 && { digest: { algorithm: 'md5' as const, value: f.md5 } }),
    })),
  ]
  const total = Math.max(fileListAO.count, fileListAO.folderList?.length ?? 0, fileListAO.fileList?.length ?? 0)
  if ((fileListAO.count && !items.length) || items.length > total) throw new DriveError('invalid')
  const n = Number(cursor)
  const more = items.length === pageSize || (n - 1) * pageSize + items.length < fileListAO.count
  return { items, next: more ? String(n + 1) : null }
}

function downloadUrl(raw: string) {
  return trustedUrl(raw.startsWith('//') ? `https:${raw}` : raw.replace(/^http:\/\//iu, 'https://'), domains)
}

async function resolveDownload(request: typeof fetch, cookie: string, initial: string) {
  let url = downloadUrl(initial)
  for (let hop = 0; hop < 4; hop++) {
    const parsed = URL.parse(url)
    if (!parsed) throw new DriveError('invalid')
    const accountOrigin = parsed.origin === origin
    if (!accountOrigin && !parsed.hostname.endsWith('.cloud.189.cn')) return url
    try {
      const response = await request(url, {
        redirect: 'manual',
        headers: {
          ...(accountOrigin ? { Cookie: cookie } : {}),
          Referer: `${origin}/`,
          Range: 'bytes=0-0',
        },
      })
      await response.body?.cancel()
      if (response.status === 401 || response.status === 403) throw new DriveError('authorization')
      if (response.ok && !response.headers.get('Content-Type')?.includes('text/html')) return url
      if (response.status !== 302) throw new DriveError('rejected')
      const next = downloadUrl(read(nonempty, response.headers.get('Location')))
      if (next === url) throw new DriveError('rejected')
      url = next
    } catch (error) {
      if (error instanceof DriveError) throw error
      throw new DriveError('unavailable')
    }
  }
  throw new DriveError('rejected')
}

export const tianyiDrive: DriveFactory = (context) => {
  const { call, cookie } = tianyi(context)
  return {
    rootId: '-11',
    async quota() {
      const info = read(
        z.object({
          loginName: z.string().optional(),
          userExtResp: z.object({ nickName: z.string().optional() }).optional(),
          available: z.coerce.number().nonnegative().optional(),
          capacity: z.coerce.number().nonnegative().optional(),
          usedSize: z.coerce.number().nonnegative().optional(),
          cloudCapacityInfo: z
            .object({
              totalSize: z.coerce.number().nonnegative(),
              usedSize: z.coerce.number().nonnegative(),
            })
            .optional(),
        }),
        await call('/api/open/user/getUserInfoForPortal'),
      )
      const total = info.cloudCapacityInfo?.totalSize ?? info.capacity ?? 0
      if (total <= 0) return null
      const used =
        info.cloudCapacityInfo?.usedSize ??
        info.usedSize ??
        (info.available !== undefined ? Math.max(0, total - info.available) : 0)
      const name = info.userExtResp?.nickName?.trim() || info.loginName?.trim() || undefined
      return { totalBytes: total, usedBytes: used, ...(name ? { account: { name } } : {}) }
    },
    async list(folderId, cursor) {
      const pagination = page(cursor)
      return entries(
        read(
          directory,
          await call('/api/open/file/listFiles', {
            ...pagination,
            folderId,
            mediaType: '0',
            iconOption: '5',
            orderBy: 'lastOpTime',
            descending: 'true',
          }),
        ),
        pagination.pageNum,
      )
    },
    async createFolder(parentFolderId, folderName) {
      const created = read(
        success.extend({ id: numericId, name: nonempty.optional() }),
        await call('/api/open/file/createFolder', { parentFolderId, folderName }, true),
      )
      if (created.name && created.name !== folderName) throw new DriveError('conflict')
      return created.id
    },
    async rename(file, name) {
      read(
        success,
        file.folder
          ? await call('/api/open/file/renameFolder', { folderId: file.id, destFolderName: name }, true)
          : await call('/api/open/file/renameFile', { fileId: file.id, destFileName: name }, true),
      )
    },
    async remove(file) {
      const type = 'DELETE'
      const taskInfos = JSON.stringify([{ fileId: file.id, fileName: file.name, isFolder: 0 }])
      const { taskId } = read(
        task,
        await call('/api/open/batch/createBatchTask', { type, targetFolderId: '', taskInfos }, true),
      )
      await waitForConfirmation(async () => {
        const result = read(taskStatus, await call('/api/open/batch/checkBatchTask', { type, taskId }, true))
        if (result.taskStatus === 1 || result.taskStatus === 3) return false
        if (result.taskStatus !== 4 || result.failedCount) throw new DriveError('rejected')
        return true
      })
    },
    async download(file) {
      const data = read(urls, await call('/api/portal/getFileInfo', { fileId: file.id }))
      const url = await resolveDownload(context.fetch, cookie, read(nonempty, data.fileDownloadUrl || data.downloadUrl))
      return { url, headers: { Referer: `${origin}/` }, getOnly: true }
    },
    async openShare({ code, passcode }) {
      const info = read(
        summary,
        await call('/api/open/share/getShareInfoByCodeV2', {
          shareCode: passcode ? `${code}（访问码：${passcode}）` : code,
        }),
        'share',
      )
      if (info.needAccessCode && (!passcode || info.accessCode !== passcode)) throw new DriveError('share')
      return {
        rootId: info.fileId,
        async list(fileId, cursor) {
          const pagination = page(cursor)
          const data = read(
            sharePage,
            await call('/api/open/share/listShareDir', {
              ...pagination,
              fileId,
              shareId: info.shareId,
              shareMode: String(info.shareMode),
              isFolder: String(info.isFolder),
              accessCode: passcode ?? '',
            }),
            'share',
          )
          return entries(data, pagination.pageNum)
        },
        async save(parentId, files, targetFolderId) {
          const selectedFiles = selected(files).map((f) => ({
            fileId: f.id,
            fileName: f.name,
            isFolder: 0,
            srcParentId: parentId,
          }))
          const type = 'SHARE_SAVE'
          const { taskId } = read(
            task,
            await call(
              '/api/open/batch/createBatchTask',
              {
                type,
                targetFolderId,
                shareId: info.shareId,
                taskInfos: JSON.stringify(selectedFiles),
              },
              true,
            ),
          )
          await waitForConfirmation(async () => {
            const result = read(
              taskStatus,
              await saveUnconfirmed(call('/api/open/batch/checkBatchTask', { type, taskId }, true)),
            )
            if (result.taskStatus === 2) throw new DriveError('conflict')
            if (result.taskStatus === 1 || result.taskStatus === 3) return false
            if (
              result.taskStatus !== 4 ||
              result.failedCount ||
              (result.successedCount !== undefined && result.successedCount !== selectedFiles.length) ||
              (result.subTaskCount !== undefined && result.subTaskCount !== selectedFiles.length)
            ) {
              throw new DriveError('rejected')
            }
            return true
          })
        },
      }
    },
  }
}

const header = z.string().regex(/^[^\s\r\n]+$/u)
const brief = z.object({ sessionKey: header })
const rsa = z.object({ pkId: header, pubKey: z.base64().min(1) })
const uploadId = z.string().regex(/^[\w.~+/=-]+$/u)
const session = z.object({ uploadFileId: uploadId, fileMd5: md5, sliceMd5: md5, partMd5: z.array(md5).min(1) })
const init = z.object({
  data: z.object({
    uploadFileId: uploadId,
    fileDataExists: z.union([z.literal('1'), z.literal(1), z.literal('0'), z.literal(0)]).transform(String),
  }),
})
const uploadUrls = z.object({
  uploadUrls: z.record(z.string(), z.object({ requestURL: nonempty, requestHeader: nonempty })),
})

function sealRequest(path: string, input: Record<string, string>, sessionKey: string, key: z.infer<typeof rsa>) {
  const date = String(Date.now())
  const secret = crypto.randomUUID().replaceAll('-', '').slice(0, 24)
  const payload = Object.keys(input)
    .sort()
    .map((k) => `${k}=${input[k]}`)
    .join('&')
  try {
    const cipher = createCipheriv('aes-128-ecb', Buffer.from(secret.slice(0, 16)), Buffer.alloc(0))
    const params = Buffer.concat([cipher.update(Buffer.from(payload)), cipher.final()]).toString('hex')
    const sign = `SessionKey=${sessionKey}&Operate=GET&RequestURI=${path}&Date=${date}&params=${params}`
    const encrypted = publicEncrypt(
      {
        key: `-----BEGIN PUBLIC KEY-----\n${key.pubKey}\n-----END PUBLIC KEY-----`,
        padding: constants.RSA_PKCS1_PADDING,
      },
      Buffer.from(secret),
    )
    return {
      url: `${uploadOrigin}${path}?params=${params}`,
      headers: {
        Accept: accept,
        SessionKey: sessionKey,
        Signature: createHmac('sha1', secret).update(sign).digest('hex'),
        'X-Request-Date': date,
        'X-Request-ID': crypto.randomUUID(),
        EncryptionText: encrypted.toString('base64'),
        PkId: key.pkId,
      },
    }
  } catch {
    throw new DriveError('invalid')
  }
}

function partHeaders(raw: string) {
  const headers: Record<string, string> = {}
  for (const field of decoded(raw).split('&')) {
    const [name, ...parts] = field.split('=')
    const value = parts.join('=')
    if (
      !/^(?:Content-(?:Type|MD5)|Date|Authorization|X-(?:Amz|Oss|Ctyun)-[\w-]+)$/iu.test(name) ||
      !value ||
      /[\r\n]/u.test(value) ||
      (name.toLowerCase() === 'authorization' && !/^(?:AWS(?:4-HMAC-SHA256)?|OSS|CTYUN) /u.test(value))
    ) {
      throw new DriveError('invalid')
    }
    headers[name] = value
  }
  return headers
}

export const tianyiUpload: UploadFactory = (context) => {
  const { call, cookie } = tianyi(context)
  async function credentials() {
    const { sessionKey } = read(brief, await call('/v2/getUserBriefInfo'), 'authorization')
    const key = read(rsa, await call('/api/security/generateRsaKey'))
    return { sessionKey, key }
  }
  let auth: ReturnType<typeof credentials> | undefined
  const authorization = () => (auth ??= credentials())
  async function upload(operation: string, input: Record<string, string>) {
    const { sessionKey, key } = await authorization()
    const { url, headers } = sealRequest(`/person/${operation}`, input, sessionKey, key)
    const result = parseJson(await requestText(context.fetch, url, { headers }))
    const { code } = read(z.object({ code: nonempty }), result)
    if (code === 'InvalidSessionKey') throw new DriveError('authorization')
    if (code !== 'SUCCESS') throw new DriveError('rejected')
    return result
  }
  async function commit({ uploadFileId, fileMd5, sliceMd5 }: z.infer<typeof session>, reuse = false) {
    const reply = await upload(
      'commitMultiUploadFile',
      reuse
        ? { uploadFileId, fileMd5, sliceMd5, opertype: '3' }
        : { uploadFileId, fileMd5, sliceMd5, lazyCheck: '1', opertype: '1' },
    )
    const { data } = read(z.object({ data: z.object({ fileId: numericId.optional() }).nullish() }), reply)
    return { resultEtag: fileMd5, fileId: data?.fileId }
  }
  return {
    async start({ parentId, name, totalBytes, hashes }) {
      const fileMd5 = read(md5, hashes.md5)
      const partMd5 = read(
        z
          .array(md5)
          .min(1)
          .length(Math.ceil(totalBytes / sliceSize)),
        hashes.partMd5,
      )
      if (hashes.partSizeBytes !== sliceSize || (partMd5.length === 1 && partMd5[0] !== fileMd5)) {
        throw new DriveError('invalid')
      }
      const sliceMd5 =
        partMd5.length === 1 ? fileMd5 : createHash('md5').update(partMd5.join('\n').toUpperCase()).digest('hex')
      const parentFolderId = read(folderId, parentId)
      const fileName = encodeURIComponent(name).replaceAll('%20', '+')
      const initialize = (extra: Record<string, string>) =>
        upload('initMultiUpload', {
          parentFolderId,
          fileName,
          fileSize: String(totalBytes),
          sliceSize: String(sliceSize),
          ...extra,
        }).then((response) => read(init, response))
      const first = await initialize({ fileMd5, sliceMd5 })
      let state = { uploadFileId: first.data.uploadFileId, fileMd5, sliceMd5, partMd5 }
      if (first.data.fileDataExists === '1') {
        // [spec: cloud-drives/instant]
        const reused = await commit(state, true).catch((error: unknown) => {
          if (error instanceof DriveError && error.reason === 'rejected') return null
          throw error
        })
        if (reused) return { instant: true, state: null, ...reused }
        const plain = await initialize({ lazyCheck: '1' })
        state = { ...state, uploadFileId: plain.data.uploadFileId }
      }
      return { state, partSizeBytes: sliceSize }
    },
    async grants(state, partNumbers) {
      const { uploadFileId, partMd5 } = read(session, state)
      checkParts(partMd5.length, partNumbers)
      const grants = []
      for (let start = 0; start < partNumbers.length; start += 20) {
        const batch = partNumbers.slice(start, start + 20)
        const partInfo = batch.map((n) => `${n}-${Buffer.from(partMd5[n - 1], 'hex').toString('base64')}`).join(',')
        const result = read(uploadUrls, await upload('getMultiUploadUrls', { uploadFileId, partInfo }))
        for (const partNumber of batch) {
          const part = result.uploadUrls[`partNumber_${partNumber}`]
          if (!part) throw new DriveError('invalid')
          grants.push({
            partNumber,
            url: trustedUrl(part.requestURL, domains),
            method: 'PUT' as const,
            headers: partHeaders(part.requestHeader),
            expiresAt: Date.now() + 10 * 60_000,
          })
        }
      }
      return scopedParts(grants, cookie, (await authorization()).sessionKey)
    },
    async complete(state, parts) {
      const item = read(session, state)
      checkComplete(item.partMd5.length, parts)
      return commit(item)
    },
  }
}

const tianyiDigests: DigestRequest = { algorithms: ['md5', 'partMd5'], partSizeBytes: sliceSize }
const tianyiParts = signParts(tianyiUpload)
export const tianyiStorageGateway: StorageGateway = {
  digests: tianyiDigests,
  lookedUpHashes: () => ['md5', 'part10mMd5'],
  removeFile: removeFile(tianyiDrive),
  listShareFiles: listShareFiles(tianyiDrive),
  shareDigests: ['md5'],
  transferShare: transferShare(tianyiDrive),
  probe: probe(tianyiDrive),
  readQuota: readQuota(tianyiDrive),
  listFolders: listFolders(tianyiDrive),
  listFiles: listFiles(tianyiDrive),
  locateUpload: locateUpload(tianyiDrive),
  createDownloadRequest: download(tianyiDrive),
  createMultipartUpload: beginUpload(tianyiDrive, tianyiUpload, tianyiDigests),
  presignUploadPart: signPart(tianyiParts),
  presignUploadParts: tianyiParts,
  completeMultipartUpload: finishUpload(tianyiDrive, tianyiUpload),
  abortMultipartUpload: abortUpload(tianyiUpload),
}
