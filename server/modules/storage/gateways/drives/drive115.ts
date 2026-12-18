import { z } from 'zod'
import { type DriveContext, DriveError, type ManagedFiles } from './client'
import {
  checked,
  decimal,
  downloadUrl,
  driveJson,
  nonempty,
  openToken,
  requestDrive,
  sizeBytes,
} from './quark-uc-115-baidu'

const rootId = '0'
const userAgent = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36'
const result = z.object({ state: z.boolean(), code: decimal.optional(), errno: decimal.optional() })
const binary = z.union([z.literal(0), z.literal(1), z.literal('0'), z.literal('1')]).transform(Number)
const item = z.object({
  fid: decimal,
  fn: nonempty,
  fc: binary,
  fs: sizeBytes.optional(),
  pc: z.string().optional(),
  sha1: z.string().optional(),
  upt: decimal.optional(),
  fta: decimal.optional(),
})
const pick = z.object({ pickCode: nonempty })
const page = z.object({ count: sizeBytes, offset: sizeBytes.optional(), cid: decimal.optional(), data: z.array(item) })

function pagination(parentId: string, cursor: string | null) {
  return {
    cid: checked(decimal, parentId),
    offset: checked(decimal, cursor ?? '0'),
    limit: '100',
    asc: '1',
    o: 'file_name',
  }
}
function next(offset: string, count: number, length: number) {
  const end = checked(sizeBytes, offset) + length
  if (!length && end < count) throw new DriveError('invalid')
  return end < count ? String(end) : null
}

export function api115(context: DriveContext) {
  const accessToken = openToken(context.credential)
  async function request(url: URL, headers: Record<string, string>, form?: Record<string, string>) {
    const reason = 'rejected'
    const response = await requestDrive(
      context.fetch,
      url,
      {
        method: form ? 'POST' : 'GET',
        headers: { ...headers, 'User-Agent': userAgent, Accept: 'application/json' },
        body: form ? new URLSearchParams(form) : undefined,
      },
      reason,
    )
    const reply = await driveJson(response)
    const { state, code, errno } = checked(result, reply)
    const errors = [code, errno].filter((value): value is string => value !== undefined && value !== '0')
    if (errors.some((value) => value === '99' || value.startsWith('401'))) throw new DriveError('authorization')
    if (!state || errors.length) throw new DriveError(reason)
    return reply
  }
  function open(path: string, form?: Record<string, string>, query?: Record<string, string>) {
    const url = new URL(`https://proapi.115.com/open/${path}`)
    url.search = new URLSearchParams(query).toString()
    return request(url, { Authorization: `Bearer ${accessToken}` }, form)
  }
  return { open }
}

export const drive115 = (context: DriveContext): ManagedFiles => {
  const { open } = api115(context)
  return {
    rootId,
    async list(parentId, cursor) {
      const params = pagination(parentId, cursor)
      const reply = await open('ufile/files', undefined, { ...params, show_dir: '1', cur: '1' })
      const { count, offset, cid, data } = checked(page, reply)
      if ((offset !== undefined && offset !== Number(params.offset)) || (cid !== undefined && cid !== parentId))
        throw new DriveError('invalid')
      const items = data
        .filter((file) => file.fc === 0 || file.fta === undefined || file.fta === '1')
        .map((file) => {
          const folder = file.fc === 0
          return {
            id: file.fid,
            name: file.fn,
            folder,
            sizeBytes: folder ? 0 : checked(sizeBytes, file.fs),
            revision: file.sha1 || file.upt,
            ...(file.sha1 && { digest: { algorithm: 'sha1' as const, value: file.sha1 } }),
            ...(!folder && { extra: { pickCode: checked(nonempty, file.pc) } }),
          }
        })
      return { items, next: next(params.offset, count, data.length) }
    },
    async createFolder(parentId, name) {
      const response = await open('folder/add', { pid: parentId, file_name: name })
      return checked(z.object({ data: z.object({ file_id: decimal }) }), response).data.file_id
    },
    async rename(file, name) {
      await open('ufile/update', { file_id: file.id, file_name: name })
    },
    async download(file) {
      const { pickCode } = checked(pick, file.extra)
      const reply = await open('ufile/downurl', { pick_code: pickCode })
      const { data } = checked(
        z.object({ data: z.record(z.string(), z.object({ url: z.object({ url: nonempty }) })) }),
        reply,
      )
      const url = downloadUrl(checked(nonempty, data[file.id]?.url.url), ['115.com', '115cdn.com', '115cdn.net'])
      return { url: url.href, headers: { 'User-Agent': userAgent }, getOnly: true }
    },
  }
}
