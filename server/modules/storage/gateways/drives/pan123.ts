import { z } from 'zod'
import type { DigestRequest, StorageGateway } from '../../ports'
import { type DriveContext, DriveError, type DriveFiles } from './client'
import {
  bearer,
  bytes,
  decoded,
  md5,
  nonempty,
  numericId,
  parseJson,
  read,
  requestText,
  scopedParts,
  trustedUrl,
} from './guangya-mobile-pan123-tianyi'
import { abortUpload, beginUpload, finishUpload, signPart, signParts } from './multipart'
import { download, listFiles, listFolders, locateUpload, probe } from './tree'
import type { UploadFactory } from './upload'

const origin = 'https://open-api.123pan.com'
const domains = ['123pan.com', '123pan.cn', '123624.com', 'download-cdn.cjjd19.com']
const envelope = z.object({ code: z.int(), data: z.unknown().optional() })
const tokenResponse = z.object({ accessToken: nonempty, expiredAt: z.iso.datetime({ offset: true }) })
const entry = z.object({ fileId: numericId, filename: nonempty, trashed: z.union([z.literal(0), z.literal(1)]) })
const page = z.object({
  lastFileId: z.union([z.literal(-1), numericId]),
  fileList: z.array(
    z.discriminatedUnion('type', [
      entry.extend({ type: z.literal(1) }),
      entry.extend({ type: z.literal(0), size: bytes, etag: nonempty }),
    ]),
  ),
})
const created = z.discriminatedUnion('reuse', [
  z.object({ reuse: z.literal(true), fileID: numericId }),
  z.object({ reuse: z.literal(false), preuploadID: nonempty, sliceSize: z.int().positive() }),
])
const session = z.object({ preuploadID: nonempty })
const result = z.discriminatedUnion('completed', [
  z.object({ completed: z.literal(true), fileID: numericId }),
  z.object({ completed: z.literal(false) }),
])

function numberId(value: string) {
  return (JSON as JSON & { rawJSON(value: string): unknown }).rawJSON(read(z.string().regex(/^(0|[1-9]\d*)$/u), value))
}

async function call(request: typeof fetch, path: string, body?: object, credential?: string) {
  const text = await requestText(request, origin + path, {
    method: body ? 'POST' : 'GET',
    headers: {
      'Content-Type': 'application/json',
      Platform: 'open_platform',
      ...(credential === undefined ? {} : { Authorization: bearer(credential) }),
    },
    body: JSON.stringify(body),
  })
  const { code, data } = read(envelope, parseJson(text))
  if (code === 401 || code === 403) throw new DriveError('authorization')
  if (code !== 0) throw new DriveError('rejected')
  return data
}

export async function pan123Token(
  clientId: string,
  clientSecret: string,
  request: typeof fetch,
): Promise<{ accessToken: string; expiresAt: number }> {
  const { accessToken, expiredAt } = read(
    tokenResponse,
    await call(request, '/api/v1/access_token', { clientID: clientId, clientSecret }),
  )
  const expiresAt = Date.parse(expiredAt)
  if (!Number.isFinite(expiresAt) || expiresAt <= Date.now()) throw new DriveError('invalid')
  bearer(accessToken)
  return { accessToken, expiresAt }
}

function pan(context: DriveContext) {
  return (path: string, body?: object) => call(context.fetch, path, body, context.credential)
}

function drive123(context: DriveContext): DriveFiles {
  const api = pan(context)
  return {
    rootId: '0',
    async list(parentId, cursor) {
      const query = new URLSearchParams({ parentFileId: parentId, limit: '100' })
      if (cursor !== null) query.set('lastFileId', read(numericId, cursor))
      const { fileList, lastFileId } = read(page, await api(`/api/v2/file/list?${query}`))
      if (lastFileId === cursor) throw new DriveError('invalid')
      return {
        next: lastFileId === -1 ? null : lastFileId,
        items: fileList
          .filter((file) => !file.trashed)
          .map((file) => {
            const item = { id: file.fileId, name: file.filename }
            return file.type === 1
              ? { ...item, folder: true, sizeBytes: 0 }
              : {
                  ...item,
                  folder: false,
                  sizeBytes: file.size,
                  revision: file.etag,
                  digest: { algorithm: 'md5' as const, value: file.etag },
                }
          }),
      }
    },
    async createFolder(parentId, name) {
      return read(
        z.object({ dirID: numericId }),
        await api('/upload/v1/file/mkdir', { parentID: numberId(parentId), name }),
      ).dirID
    },
    async download(file) {
      const { downloadUrl } = read(
        z.object({ downloadUrl: nonempty }),
        await api(`/api/v1/file/download_info?fileId=${read(numericId, file.id)}`),
      )
      const url = trustedUrl(downloadUrl, domains)
      if (decoded(url).includes(bearer(context.credential).slice(7))) throw new DriveError('invalid')
      return { url, headers: {}, getOnly: true }
    },
  }
}

const upload123: UploadFactory = (context) => {
  const api = pan(context)
  return {
    async start({ parentId, name, totalBytes, hashes }) {
      if (totalBytes > 10 * 1024 ** 3) throw new DriveError('rejected')
      const etag = read(md5, hashes.md5)
      const data = read(
        created,
        await api('/upload/v1/file/create', {
          parentFileID: numberId(parentId),
          filename: name,
          etag,
          size: totalBytes,
        }),
      )
      if (data.reuse) return { instant: true, state: null, fileId: data.fileID, resultEtag: etag }
      if (Math.ceil(totalBytes / data.sliceSize) > 10000) throw new DriveError('rejected')
      return { state: { preuploadID: data.preuploadID }, partSizeBytes: data.sliceSize }
    },
    async grants(state, partNumbers) {
      const task = read(session, state)
      const grants = []
      for (const partNumber of partNumbers) {
        const { presignedURL } = read(
          z.object({ presignedURL: nonempty }),
          await api('/upload/v1/file/get_upload_url', { ...task, sliceNo: partNumber }),
        )
        grants.push({
          partNumber,
          url: trustedUrl(presignedURL, domains),
          method: 'PUT' as const,
          expiresAt: Date.now() + 10 * 60_000,
        })
      }
      return scopedParts(grants, context.credential, task.preuploadID)
    },
    async complete(state) {
      const task = read(session, state)
      const response = await api('/upload/v1/file/upload_complete', task)
      if (!read(z.object({ async: z.boolean() }), response).async) {
        return { fileId: read(z.object({ fileID: numericId }), response).fileID }
      }
      for (let attempt = 0; attempt < 10; attempt++) {
        await new Promise((resolve) => setTimeout(resolve, 1000))
        const status = read(result, await api('/upload/v1/file/upload_async_result', task))
        if (status.completed) return { fileId: status.fileID }
      }
      throw new DriveError('pending')
    },
  }
}

const pan123Digests: DigestRequest = { algorithms: ['md5'] }
const pan123Parts = signParts(upload123)
export const pan123StorageGateway: StorageGateway = {
  digests: pan123Digests,
  authorizeApplication: (id, secret) => pan123Token(id, secret, fetch),
  probe: probe(drive123),
  listFolders: listFolders(drive123),
  listFiles: listFiles(drive123),
  locateUpload: locateUpload(drive123),
  createDownloadRequest: download(drive123),
  createMultipartUpload: beginUpload(drive123, upload123, pan123Digests),
  presignUploadPart: signPart(pan123Parts),
  presignUploadParts: pan123Parts,
  completeMultipartUpload: finishUpload(drive123, upload123),
  abortMultipartUpload: abortUpload(upload123),
}
