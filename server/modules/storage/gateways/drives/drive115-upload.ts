import { z } from 'zod'
import type { DigestRequest, StorageGateway } from '../../ports'
import { DriveError } from './client'
import { drive115Auth } from './device-auth'
import { checked, decimal, nonempty, parseJson, sha1, sizeBytes } from './drive-request'
import { api115, drive115 } from './drive115'
import { abortUpload, beginUpload, finishUpload, signPart, signParts } from './multipart'
import { abortOss, completeOss, ossGrants, startOss } from './oss'
import { listShareFiles, readShareFile, transferShare } from './share'
import { download, listFiles, listFolders, locateUpload, probe, readQuota } from './tree'

import { DriveProofRequired, type UploadFactory } from './upload'

const key = z
  .string()
  .min(1)
  .max(256)
  .regex(/^[\x21-\x7e]+$/)
const evidence = z.object({ sha1, prefixSha1: sha1, proof: z.object({ key, sha1 }).optional() })
const challenge = z.object({ sign_key: key, sign_check: z.string().regex(/^\d+-\d+$/) })
const pending = z.object({
  bucket: nonempty,
  object: nonempty,
  callback: z.object({ callback: nonempty, callback_var: nonempty }),
})
const credentials = z.object({
  data: z.object({
    endpoint: z.string().regex(/^(?:https?:\/\/)?oss-[a-z0-9-]+\.aliyuncs\.com\/?$/),
    AccessKeyId: nonempty,
    AccessKeySecret: nonempty,
    SecurityToken: nonempty,
    expiration: nonempty.optional(),
  }),
})
const session = z.object({
  oss: z.record(z.string(), z.unknown()),
  count: z.int().positive().max(10000),
  sha1,
  refreshAt: z.int(),
})

async function protect<T>(operation: Promise<T>) {
  try {
    return await operation
  } catch (error) {
    if (error instanceof DriveError) throw error
    throw new DriveError(error instanceof SyntaxError ? 'invalid' : 'unavailable')
  }
}

function parseCallback(body: string) {
  const response = checked(
    z.object({ state: z.boolean(), data: z.object({ file_id: decimal.optional() }).nullish() }),
    parseJson(body, 'invalid'),
  )
  if (!response.state) throw new DriveError('rejected')
  return { fileId: response.data?.file_id }
}

export const upload115: UploadFactory = (context) => {
  const { open } = api115(context)
  const ossRequest: typeof fetch = (url, init) => context.fetch(url, { ...init, redirect: 'manual' })
  async function ticket() {
    const { data } = checked(credentials, await open('upload/get_token'))
    const expiresAt = data.expiration ? Date.parse(data.expiration) : Number.NaN
    return {
      access: {
        endpoint: data.endpoint,
        accessKeyId: data.AccessKeyId,
        accessKeySecret: data.AccessKeySecret,
        securityToken: data.SecurityToken,
      },
      refreshAt: Number.isFinite(expiresAt) ? expiresAt - 12 * 60 * 1000 : Date.now(),
    }
  }

  async function authorize({ oss, refreshAt }: z.infer<typeof session>) {
    if (Date.now() < refreshAt) return oss
    return { ...oss, ...(await ticket()).access }
  }

  return {
    async start({ parentId, name, totalBytes, hashes, partSizeBytes }) {
      const hash = checked(evidence, hashes)
      const form = {
        file_name: name,
        file_size: String(checked(z.int().positive(), totalBytes)),
        target: `U_1_${checked(decimal, parentId)}`,
        fileid: hash.sha1.toUpperCase(),
        preid: hash.prefixSha1.toUpperCase(),
        topupload: '0',
        ...(hash.proof && { sign_key: hash.proof.key, sign_val: hash.proof.sha1.toUpperCase() }),
      }
      const reply = await open('upload/init', form)
      const { data } = checked(z.object({ data: z.looseObject({ status: z.int() }) }), reply)
      if ([6, 7, 8].includes(data.status)) {
        if (hash.proof) throw new DriveError('rejected')
        const { sign_check, sign_key } = checked(challenge, data)
        const [start, end] = sign_check.split('-').map((value) => checked(sizeBytes, value))
        if (start > end || end >= totalBytes) throw new DriveError('invalid')
        throw new DriveProofRequired(sign_key, start, end)
      }
      if (data.status === 2)
        return { instant: true, state: null, resultEtag: hash.sha1, fileId: checked(decimal.optional(), data.file_id) }
      if (data.status !== 1) throw new DriveError('rejected')

      const init = checked(pending, data)
      const { access, refreshAt } = await ticket()
      const size = Math.max(100 * 1024, partSizeBytes, Math.ceil(totalBytes / 10000))
      const oss = await protect(
        startOss(ossRequest, {
          ...access,
          bucket: init.bucket,
          key: init.object,
          sequential: true,
          callback: init.callback.callback,
          callbackVar: init.callback.callback_var,
        }),
      )
      return { state: { oss, count: Math.ceil(totalBytes / size), sha1: hash.sha1, refreshAt }, partSizeBytes: size }
    },
    async grants(raw, numbers) {
      const state = checked(session, raw)
      const parts = checked(z.array(z.int().min(1).max(state.count)), numbers)
      return protect(ossGrants(await authorize(state), parts))
    },
    async complete(raw, parts) {
      const state = checked(session, raw)
      if (parts.length !== state.count) throw new DriveError('invalid')
      const { fileId } = await protect(completeOss(ossRequest, await authorize(state), parts, parseCallback))
      return { resultEtag: state.sha1, fileId }
    },
    async abort(raw) {
      const state = checked(session, raw)
      await protect(abortOss(ossRequest, await authorize(state)))
    },
  }
}

const drive115Digests: DigestRequest = { algorithms: ['sha1', 'prefixSha1'] }
const drive115Parts = signParts(upload115)
export const drive115StorageGateway: StorageGateway = {
  deviceAuth: drive115Auth(),
  uploadMode: 'sequential',
  rangeProof: true,
  digests: drive115Digests,
  listShareFiles: listShareFiles(drive115),
  transferShare: transferShare(drive115),
  createShareDownloadRequest: readShareFile(drive115),
  probe: probe(drive115),
  readQuota: readQuota(drive115),
  listFolders: listFolders(drive115),
  listFiles: listFiles(drive115),
  locateUpload: locateUpload(drive115),
  createDownloadRequest: download(drive115),
  createMultipartUpload: beginUpload(drive115, upload115, drive115Digests),
  presignUploadPart: signPart(drive115Parts),
  presignUploadParts: drive115Parts,
  completeMultipartUpload: finishUpload(drive115, upload115),
  abortMultipartUpload: abortUpload(upload115),
}
