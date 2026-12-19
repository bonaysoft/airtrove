import { z } from 'zod'
import { type DriveContext, DriveError, type DriveFactory } from './client'
import {
  checked,
  cookie as cookieSchema,
  decimal,
  downloadUrl,
  driveJson,
  nonempty,
  openToken,
  requestDrive,
  selectedIds,
  sizeBytes,
} from './drive-request'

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
const shared = z.object({
  fid: decimal.optional(),
  cid: decimal.optional(),
  n: nonempty,
  s: sizeBytes.optional(),
  sha: z.string().optional(),
  fc: binary.optional(),
})
const snapshot = z.object({
  data: z.object({
    list: z.array(shared),
    count: sizeBytes,
    share_state: binary.optional(),
    shareinfo: z.object({ share_state: binary.optional(), forbid_reason: z.literal('').optional() }).optional(),
  }),
})
const pick = z.object({ pickCode: nonempty })
const source = z.object({ code: nonempty, parentId: decimal })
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
  const shareCookie = context.shareCredential
    ? checked(cookieSchema, context.shareCredential, 'authorization')
    : undefined
  async function request(url: URL, headers: Record<string, string>, form?: Record<string, string>, share = false) {
    const reason = share ? 'share' : 'rejected'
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
  function share(code: string, passcode: string) {
    if (!shareCookie) throw new DriveError('authorization')
    const ref = { share_code: code, receive_code: passcode }
    const headers = {
      Cookie: shareCookie,
      Referer: `https://115.com/s/${encodeURIComponent(code)}`,
      'X-Requested-With': 'XMLHttpRequest',
    }
    return {
      async contents(parentId: string, cursor: string | null) {
        const params = pagination(parentId, cursor)
        const url = new URL('https://webapi.115.com/share/snap')
        url.search = new URLSearchParams({ ...ref, ...params }).toString()
        const { data } = checked(snapshot, await request(url, headers, undefined, true), 'share')
        if (!data.list.length && parentId === rootId && cursor === null) throw new DriveError('share')
        const items = data.list.map((file) => {
          const folder = file.fid === undefined
          if (file.fc !== undefined && file.fc !== Number(!folder)) throw new DriveError('invalid')
          return {
            id: checked(decimal, folder ? file.cid : file.fid),
            name: file.n,
            folder,
            sizeBytes: folder ? 0 : checked(sizeBytes, file.s),
            ...(file.sha && { revision: file.sha }),
            ...(file.sha && { digest: { algorithm: 'sha1' as const, value: file.sha } }),
            extra: { code, parentId },
          }
        })
        return { items, next: next(params.offset, data.count, data.list.length) }
      },
      async receive(ids: string[], destinationId: string) {
        await request(
          new URL('https://webapi.115.com/share/receive'),
          headers,
          {
            ...ref,
            file_id: ids.join(','),
            cid: checked(decimal, destinationId),
          },
          true,
        )
      },
    }
  }
  return { open, share }
}

export const drive115: DriveFactory = (context) => {
  const { open, share } = api115(context)
  return {
    rootId,
    async quota() {
      const reply = await open('user/info')
      const { data } = checked(
        z.object({
          data: z.object({
            user_name: z.string().optional(),
            vip_info: z.object({ level_name: z.string().optional() }).optional(),
            rt_space_info: z.object({
              all_total: z.object({ size: z.coerce.number().nonnegative() }),
              all_use: z.object({ size: z.coerce.number().nonnegative() }),
            }),
          }),
        }),
        reply,
      )
      const total = data.rt_space_info.all_total.size
      if (total <= 0) return null
      const name = data.user_name?.trim() || undefined
      const tier = data.vip_info?.level_name?.trim() || undefined
      return {
        totalBytes: total,
        usedBytes: data.rt_space_info.all_use.size,
        ...(name || tier ? { account: { ...(name ? { name } : {}), ...(tier ? { tier } : {}) } } : {}),
      }
    },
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
    async openShare({ code, passcode }) {
      if (!passcode) throw new DriveError('share')
      const { contents, receive } = share(code, passcode)
      return {
        rootId,
        list: contents,
        async save(parentId, files, destinationId) {
          const ids = selectedIds(files)
          for (const file of files) {
            const ref = checked(source, file.extra, 'share')
            if (ref.code !== code || ref.parentId !== parentId) throw new DriveError('share')
          }
          await receive(ids, destinationId)
        },
      }
    },
  }
}
