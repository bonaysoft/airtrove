import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'
import { z } from 'zod'
import type { DigestRequest, StorageGateway } from '../../ports'
import { DriveError } from './client'
import { abortUpload, beginUpload, finishUpload, signPart, signParts } from './multipart'
import { type QuarkOrUC, quarkApi, quarkDrive, ucDrive } from './quark-uc'
import { checked, driveText, md5, nonempty, requestDrive, sha1 } from './quark-uc-115-baidu'
import { listShareFiles, transferShare } from './share'
import { download, listFiles, listFolders, locateUpload, probe } from './tree'
import type { DrivePart, UploadFactory } from './upload'

const mime = 'application/octet-stream'
const prepared = z.object({
  task_id: nonempty,
  auth_info: nonempty,
  upload_id: z.string().regex(/^[\w-]+$/),
  obj_key: z
    .string()
    .regex(/^[\w.-]+(?:\/[\w.-]+)*$/)
    .refine((value) => !value.split('/').some((s) => s === '.' || s === '..')),
  bucket: z.string().regex(/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/),
  upload_url: z.string().regex(/^https?:\/\/(?:pds\.(?:quark|uc)\.cn|oss-[a-z0-9-]+\.aliyuncs\.com)\/?$/),
  callback: z.looseObject({ callbackUrl: nonempty, callbackBody: nonempty }),
})
const session = prepared.extend({ count: z.int().min(1).max(10000), md5 })
type Upload = z.infer<typeof session>

function manifest(parts: DrivePart[], count: number) {
  if (parts.length !== count) throw new DriveError('invalid')
  const entries = [...parts]
    .sort((a, b) => a.partNumber - b.partNumber)
    .map(({ partNumber, etag }, index) => {
      const match = /^(?:"([a-fA-F\d]{32})"|([a-fA-F\d]{32}))$/.exec(etag)
      if (!match || partNumber !== index + 1) throw new DriveError('invalid')
      return `<Part><PartNumber>${partNumber}</PartNumber><ETag>"${match[1] ?? match[2]}"</ETag></Part>`
    })
  return `<?xml version="1.0" encoding="UTF-8"?>\n<CompleteMultipartUpload>${entries.join('')}</CompleteMultipartUpload>`
}

function upload(kind: QuarkOrUC): UploadFactory {
  return (context) => {
    const { call, origin } = quarkApi(context, kind)
    async function sign(state: Upload, method: 'PUT' | 'POST' | 'DELETE', query: string, body?: string) {
      const host = new URL(state.upload_url).hostname
      const url = new URL(`https://${state.bucket}.${host}/${state.obj_key}?${query}`)
      const resource = `/${state.bucket}/${state.obj_key}?${query}`
      const date = new Date().toUTCString()
      const contentType = method === 'PUT' ? mime : method === 'POST' ? 'application/xml' : ''
      const digest = body ? createHash('md5').update(body).digest('base64') : ''
      const oss: Record<string, string> = { 'x-oss-date': date, 'x-oss-user-agent': 'aliyun-sdk-js/6.6.1' }
      if (body) oss['x-oss-callback'] = Buffer.from(JSON.stringify(state.callback)).toString('base64')
      const meta = [
        method,
        digest,
        contentType,
        date,
        ...Object.keys(oss)
          .sort()
          .map((key) => `${key}:${oss[key]}`),
        resource,
      ].join('\n')
      const auth = await call('file/upload/auth', {
        body: { task_id: state.task_id, auth_info: state.auth_info, auth_meta: meta },
      })
      const { data } = checked(
        z.object({ data: z.object({ auth_key: z.string().regex(/^OSS [\w-]+:[\w+/=-]+$/) }) }),
        auth,
      )
      const headers: Record<string, string> = { ...oss, Authorization: data.auth_key, Referer: `${origin}/` }
      if (contentType) headers['Content-Type'] = contentType
      if (digest) headers['Content-MD5'] = digest
      return { url, headers }
    }

    return {
      async start({ parentId, name, totalBytes, hashes }) {
        const proof = checked(z.object({ md5, sha1 }), hashes)
        const time = Date.now()
        const pre = await call('file/upload/pre', {
          body: {
            pdir_fid: parentId,
            file_name: name,
            dir_name: '',
            size: totalBytes,
            format_type: mime,
            l_created_at: time,
            l_updated_at: time,
            ccp_hash_update: true,
          },
        })
        const { task_id } = checked(z.object({ data: z.object({ task_id: nonempty }) }), pre).data
        const result = await call('file/update/hash', { body: { ...proof, task_id } })
        const { finish, fid } = checked(
          z.object({ data: z.object({ finish: z.boolean(), fid: nonempty.optional() }) }),
          result,
        ).data
        if (finish) return { instant: true, resultEtag: proof.md5, state: null, fileId: fid }
        const { data, metadata } = checked(
          z.object({ data: prepared, metadata: z.object({ part_size: z.int().positive() }) }),
          pre,
        )
        const count = Math.ceil(totalBytes / metadata.part_size)
        return { partSizeBytes: metadata.part_size, state: checked(session, { ...data, count, md5: proof.md5 }) }
      },
      async grants(raw, partNumbers) {
        const state = checked(session, raw)
        const numbers = checked(z.array(z.int().min(1).max(state.count)), partNumbers)
        return Promise.all(
          numbers.map(async (partNumber) => {
            const expiresAt = Date.now() + 12 * 60 * 1000
            const { url, headers } = await sign(state, 'PUT', `partNumber=${partNumber}&uploadId=${state.upload_id}`)
            return { partNumber, url: url.href, headers, method: 'PUT' as const, expiresAt }
          }),
        )
      },
      async complete(raw, parts) {
        const state = checked(session, raw)
        const body = manifest(parts, state.count)
        const { url, headers } = await sign(state, 'POST', `uploadId=${state.upload_id}`, body)
        const response = await requestDrive(context.fetch, url, { method: 'POST', headers, body })
        const result = await driveText(response)
        if (response.status !== 200 || /<Error\b/.test(result)) throw new DriveError('rejected')
        const reply = await call('file/upload/finish', { body: { task_id: state.task_id, obj_key: state.obj_key } })
        const { data } = checked(
          z.object({ data: z.object({ finish: z.boolean().optional(), fid: nonempty.optional() }).nullish() }),
          reply,
        )
        if (data?.finish === false) throw new DriveError('pending')
        return { resultEtag: state.md5, fileId: data?.fid }
      },
      async abort(raw) {
        const state = checked(session, raw)
        const { url, headers } = await sign(state, 'DELETE', `uploadId=${state.upload_id}`)
        const response = await requestDrive(context.fetch, url, { method: 'DELETE', headers })
        await response.body?.cancel().catch(() => {})
      },
    }
  }
}

export const quarkUpload = upload('quark')
export const ucUpload = upload('uc')

const quarkDigests: DigestRequest = { algorithms: ['md5', 'sha1'] }
const quarkParts = signParts(quarkUpload)
export const quarkStorageGateway: StorageGateway = {
  digests: quarkDigests,
  listShareFiles: listShareFiles(quarkDrive),
  transferShare: transferShare(quarkDrive),
  probe: probe(quarkDrive),
  listFolders: listFolders(quarkDrive),
  listFiles: listFiles(quarkDrive),
  locateUpload: locateUpload(quarkDrive),
  createDownloadRequest: download(quarkDrive),
  createMultipartUpload: beginUpload(quarkDrive, quarkUpload, quarkDigests),
  presignUploadPart: signPart(quarkParts),
  presignUploadParts: quarkParts,
  completeMultipartUpload: finishUpload(quarkDrive, quarkUpload),
  abortMultipartUpload: abortUpload(quarkUpload),
}

const ucDigests: DigestRequest = { algorithms: ['md5', 'sha1'] }
const ucParts = signParts(ucUpload)
export const ucStorageGateway: StorageGateway = {
  digests: ucDigests,
  listShareFiles: listShareFiles(ucDrive),
  transferShare: transferShare(ucDrive),
  probe: probe(ucDrive),
  listFolders: listFolders(ucDrive),
  listFiles: listFiles(ucDrive),
  locateUpload: locateUpload(ucDrive),
  createDownloadRequest: download(ucDrive),
  createMultipartUpload: beginUpload(ucDrive, ucUpload, ucDigests),
  presignUploadPart: signPart(ucParts),
  presignUploadParts: ucParts,
  completeMultipartUpload: finishUpload(ucDrive, ucUpload),
  abortMultipartUpload: abortUpload(ucUpload),
}
