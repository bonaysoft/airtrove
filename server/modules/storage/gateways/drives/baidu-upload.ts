import { createHash } from 'node:crypto'
import { z } from 'zod'
import type { DigestRequest, StorageGateway } from '../../ports'
import { baiduApi, baiduDrive, baiduPath, baiduResult, pathFor } from './baidu'
import { type DriveContext, DriveError } from './client'
import { baiduAuth } from './device-auth'
import { checked, decimal, driveJson, md5, nonempty, requestDrive, sizeBytes } from './drive-request'
import { trustedUrl } from './guangya-mobile-pan123-tianyi'
import { abortUpload, beginUpload, finishUpload, relayPart, signPart, signParts } from './multipart'
import { listShareFiles, transferShare } from './share'
import { download, listFiles, listFolders, locateUpload, probe, readQuota, removeFile } from './tree'

import type { UploadFactory } from './upload'

const partSize = 4 * 1024 * 1024
const evidence = z.object({ md5, prefixMd5: md5, partSizeBytes: z.literal(partSize), partMd5: z.array(md5).nonempty() })
const session = z.object({
  path: baiduPath,
  totalBytes: z.int().positive(),
  uploadId: nonempty,
  md5,
  manifest: z.string().regex(/^[a-f\d]{64}$/),
  required: z.array(z.int().nonnegative()).optional(),
  server: z.string().optional(),
})
type Session = z.infer<typeof session>
const fallbackServer = 'https://d.pcs.baidu.com'
const located = z.object({
  error_code: z.int().optional(),
  servers: z.array(z.object({ server: nonempty })).optional(),
  bak_servers: z.array(z.object({ server: nonempty })).optional(),
})

async function uploadServer(context: DriveContext, path: string, uploadId: string) {
  try {
    const url = new URL(`${fallbackServer}/rest/2.0/pcs/file`)
    url.search = new URLSearchParams({
      method: 'locateupload',
      appid: '250528',
      path,
      uploadid: uploadId,
      upload_version: '2.0',
    }).toString()
    const response = await requestDrive(context.fetch, url, { method: 'GET', headers: { Accept: 'application/json' } })
    const reply = checked(located, await driveJson(response))
    if (reply.error_code) return fallbackServer
    for (const candidate of [...(reply.servers ?? []), ...(reply.bak_servers ?? [])]) {
      try {
        return new URL(trustedUrl(candidate.server, ['pcs.baidu.com'])).origin
      } catch {}
    }
  } catch {
    return fallbackServer
  }
  return fallbackServer
}

function manifest(blocks: string[]) {
  return createHash('sha256').update(blocks.join('')).digest('hex')
}

function multipart(body: ReadableStream<Uint8Array>, size: number) {
  const boundary = crypto.randomUUID()
  const encoder = new TextEncoder()
  const start = encoder.encode(
    `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="file"\r\nContent-Type: application/octet-stream\r\n\r\n`,
  )
  const end = encoder.encode(`\r\n--${boundary}--\r\n`)
  const { readable, writable } = new FixedLengthStream(start.byteLength + size + end.byteLength)
  const framed = body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      start(controller) {
        controller.enqueue(start)
      },
      flush(controller) {
        controller.enqueue(end)
      },
    }),
  )
  return {
    body: readable,
    headers: { 'Content-Type': `multipart/form-data; boundary=${boundary}` },
    sent: framed.pipeTo(writable),
  }
}

export const baiduUpload: UploadFactory = (context) => {
  const { xpan, accessToken } = baiduApi(context)
  async function create(state: Session, blocks: string[]) {
    if (manifest(blocks) !== state.manifest) throw new DriveError('invalid')
    const reply = await xpan(
      'create',
      {},
      {
        path: state.path,
        size: String(state.totalBytes),
        isdir: '0',
        rtype: '0',
        uploadid: state.uploadId,
        block_list: JSON.stringify(blocks),
      },
    )
    const result = checked(
      z.object({ fs_id: decimal, path: z.literal(state.path), size: sizeBytes, isdir: z.literal(0) }),
      reply,
    )
    if (result.size !== state.totalBytes) throw new DriveError('invalid')
    return { resultEtag: state.md5, fileId: result.fs_id }
  }
  return {
    async start({ parentId, name, hashes, totalBytes }) {
      const hash = checked(evidence, hashes)
      const count = Math.ceil(checked(z.int().positive(), totalBytes) / partSize)
      if (hash.partMd5.length !== count) throw new DriveError('invalid')
      const path = pathFor(parentId, name)
      const pre = await xpan(
        'precreate',
        {},
        {
          path,
          size: String(totalBytes),
          isdir: '0',
          rtype: '0',
          autoinit: '1',
          block_list: JSON.stringify(hash.partMd5),
          'content-md5': hash.md5,
          'slice-md5': hash.prefixMd5,
        },
      )
      const { return_type } = checked(z.object({ return_type: z.union([z.literal(1), z.literal(2)]) }), pre)
      const instant = { instant: true, resultEtag: hash.md5, state: null }
      if (return_type === 2) {
        const { info, fs_id } = checked(
          z.object({ info: z.object({ fs_id: decimal.optional() }).nullish(), fs_id: decimal.optional() }),
          pre,
        )
        return { ...instant, fileId: info?.fs_id ?? fs_id }
      }
      const { uploadid, block_list } = checked(
        z.object({
          uploadid: nonempty,
          block_list: z.array(
            z
              .int()
              .min(0)
              .max(count - 1),
          ),
        }),
        pre,
      )
      const missing = new Set(block_list)
      if (missing.size !== block_list.length) throw new DriveError('invalid')
      const state: Session = {
        path,
        totalBytes,
        uploadId: uploadid,
        md5: hash.md5,
        manifest: manifest(hash.partMd5),
        ...(block_list.length !== count && { required: block_list }),
      }
      if (!block_list.length) {
        return { ...instant, ...(await create(state, hash.partMd5)) }
      }
      const server = await uploadServer(context, path, uploadid)
      state.server = server
      if (missing.size === count) return { state, partSizeBytes: partSize }
      const uploadedParts = hash.partMd5.flatMap((value, index) =>
        missing.has(index) ? [] : [{ partNumber: index + 1, etag: `"${value}"` }],
      )
      return { state, partSizeBytes: partSize, uploadedParts }
    },
    async sendPart(raw, partNumber, body, size) {
      const state = checked(session, raw)
      const index =
        checked(
          z
            .int()
            .min(1)
            .max(Math.ceil(state.totalBytes / partSize)),
          partNumber,
        ) - 1
      if (size !== Math.min(state.totalBytes - index * partSize, partSize)) throw new DriveError('invalid')
      if (state.required && !state.required.includes(index)) throw new DriveError('invalid')
      const digest = createHash('md5')
      let remaining = size
      const stream = body.pipeThrough(
        new TransformStream<Uint8Array, Uint8Array>({
          transform(chunk, controller) {
            remaining -= chunk.byteLength
            if (remaining < 0) throw new DriveError('invalid')
            digest.update(chunk)
            controller.enqueue(chunk)
          },
          flush() {
            if (remaining) throw new DriveError('invalid')
          },
        }),
      )
      const url = new URL('/rest/2.0/pcs/superfile2', trustedUrl(state.server ?? fallbackServer, ['pcs.baidu.com']))
      url.search = new URLSearchParams({
        access_token: accessToken,
        method: 'upload',
        type: 'tmpfile',
        path: state.path,
        uploadid: state.uploadId,
        partseq: String(index),
      }).toString()
      const part = multipart(stream, size)
      const receipt = requestDrive(context.fetch, url, {
        method: 'POST',
        body: part.body,
        headers: part.headers,
        ...({ duplex: 'half' } as Record<string, unknown>),
      })
        .then((response) => baiduResult(response, 'part'))
        .then((reply) => checked(z.object({ md5 }), reply))
      try {
        const [result] = await Promise.all([receipt, part.sent])
        if (result.md5 !== digest.digest('hex')) throw new DriveError('rejected')
        return result.md5
      } catch (error) {
        await part.body.cancel().catch(() => {})
        if (error instanceof DriveError) throw error
        throw new DriveError('unavailable')
      }
    },
    async complete(raw, parts) {
      const state = checked(session, raw)
      if (parts.length !== Math.ceil(state.totalBytes / partSize)) throw new DriveError('invalid')
      const blocks = [...parts]
        .sort((a, b) => a.partNumber - b.partNumber)
        .map(({ partNumber, etag }, index) => {
          if (partNumber !== index + 1) throw new DriveError('invalid')
          return checked(md5, etag.replace(/^"([^"]+)"$/, '$1'))
        })
      return create(state, blocks)
    },
  }
}

const baiduDigests: DigestRequest = { algorithms: ['md5', 'prefixMd5', 'partMd5'], partSizeBytes: partSize }
const baiduParts = signParts(baiduUpload)
export const baiduStorageGateway: StorageGateway = {
  deviceAuth: baiduAuth(),
  uploadMode: 'sequential',
  digests: baiduDigests,
  lookedUpHashes: () => ['md5', 'prefixMd5', 'part4mMd5'],
  lookupDigests: ['md5'],
  removeFile: removeFile(baiduDrive),
  relayPart: relayPart(baiduUpload),
  listShareFiles: listShareFiles(baiduDrive),
  transferShare: transferShare(baiduDrive),
  probe: probe(baiduDrive),
  readQuota: readQuota(baiduDrive),
  listFolders: listFolders(baiduDrive),
  listFiles: listFiles(baiduDrive),
  locateUpload: locateUpload(baiduDrive),
  createDownloadRequest: download(baiduDrive),
  createMultipartUpload: beginUpload(baiduDrive, baiduUpload, baiduDigests),
  presignUploadPart: signPart(baiduParts),
  presignUploadParts: baiduParts,
  completeMultipartUpload: finishUpload(baiduDrive, baiduUpload),
  abortMultipartUpload: abortUpload(baiduUpload),
}
