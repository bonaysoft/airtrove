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

const origin = 'https://pan.baidu.com'
const rootId = '/'
const limit = 100
const bit = z.union([z.literal(0), z.literal('0'), z.literal(1), z.literal('1')]).transform(Number)
const partName = nonempty.refine((name) => name !== '.' && name !== '..' && !/[\\/\r\n\0]/u.test(name))
export const baiduPath = nonempty.refine(
  (path) =>
    path === rootId ||
    (path.startsWith('/') &&
      path
        .slice(1)
        .split('/')
        .every((piece) => partName.safeParse(piece).success)),
)
const item = z.object({
  fs_id: decimal,
  path: baiduPath,
  server_filename: partName,
  isdir: bit,
  size: sizeBytes.optional(),
  server_mtime: decimal.optional(),
  md5: z.string().optional(),
})
const listing = z.object({ list: z.array(item), has_more: bit.optional(), cur_total: sizeBytes.optional() })
const responseCode = z.object({
  errno: z.int().optional(),
  error_code: z.int().optional(),
  error_no: z.int().optional(),
  need_vcode: bit.optional(),
  error: nonempty.optional(),
})
export function pathFor(parentId: string, name: string) {
  const dir = checked(baiduPath, parentId)
  return `${dir === rootId ? '' : dir}/${checked(partName, name)}`
}

export async function baiduResult(response: Response, operation?: 'part') {
  const content = await driveJson(response)
  const { errno, error_code, error_no, need_vcode, error } = checked(responseCode, content)
  const codes = [errno, error_code, error_no].filter((value) => value !== undefined && value !== 0)
  if (codes.some((value) => [-6, 110, 111, 20016, 20017].includes(Number(value)))) throw new DriveError('authorization')
  if (codes.some((value) => value === -8 || value === -30)) throw new DriveError('conflict')
  if (codes.length || error || need_vcode) throw new DriveError('rejected')
  if (errno === undefined && operation !== 'part') throw new DriveError('invalid')
  return content
}

export function baiduApi(context: DriveContext) {
  const accessToken = openToken(context.credential)
  async function xpan(method: string, query: Record<string, string>, form?: Record<string, string>) {
    const service = method === 'filemetas' ? 'multimedia' : 'file'
    const url = new URL(`${origin}/rest/2.0/xpan/${service}`)
    url.search = new URLSearchParams({ method, access_token: accessToken, ...query }).toString()
    const response = await requestDrive(context.fetch, url, {
      method: form ? 'POST' : 'GET',
      headers: { Accept: 'application/json', 'User-Agent': 'pan.baidu.com' },
      body: form ? new URLSearchParams(form) : undefined,
    })
    return baiduResult(response)
  }
  return { xpan, accessToken }
}

function entries(raw: unknown, parentId: string, offset: number) {
  const { list, has_more, cur_total } = checked(listing, raw)
  const more =
    has_more !== undefined
      ? has_more === 1
      : cur_total !== undefined
        ? offset + list.length < cur_total
        : list.length === limit
  if (!list.length && more) throw new DriveError('invalid')
  const items = list.map((file) => {
    const folder = file.isdir === 1
    if (file.path !== pathFor(parentId, file.server_filename)) throw new DriveError('invalid')
    return {
      id: folder ? file.path : file.fs_id,
      name: file.server_filename,
      folder,
      sizeBytes: folder ? 0 : checked(sizeBytes, file.size),
      revision: file.md5 || file.server_mtime,
      ...(file.md5 && { digest: { algorithm: 'md5' as const, value: file.md5 } }),
      extra: { path: file.path },
    }
  })
  return { items, more }
}

export const baiduDrive = (context: DriveContext): ManagedFiles => {
  const { xpan, accessToken } = baiduApi(context)
  return {
    rootId,
    async list(parentId, cursor) {
      const start = checked(sizeBytes, cursor ?? '0')
      const raw = await xpan('list', {
        dir: checked(baiduPath, parentId),
        start: String(start),
        limit: String(limit),
        order: 'name',
        desc: '0',
      })
      const { items, more } = entries(raw, parentId, start)
      return { items, next: more ? String(start + items.length) : null }
    },
    async createFolder(parentId, name) {
      const path = pathFor(parentId, name)
      const result = await xpan('create', {}, { path, size: '0', isdir: '1', rtype: '0' })
      return checked(z.object({ path: z.literal(path), fs_id: decimal, isdir: z.literal(1) }), result).path
    },
    async rename(file, name) {
      const { path } = checked(z.object({ path: baiduPath }), file.extra)
      const filelist = JSON.stringify([{ path, newname: checked(partName, name) }])
      const result = await xpan('filemanager', { opera: 'rename' }, { async: '0', filelist, ondup: 'fail' })
      const { info } = checked(z.object({ info: z.tuple([z.object({ errno: z.int() })]) }), result)
      if (info[0].errno !== 0) throw new DriveError(info[0].errno === -8 ? 'conflict' : 'rejected')
    },
    async download(file) {
      const result = await xpan('filemetas', { fsids: `[${checked(decimal, file.id)}]`, dlink: '1' })
      const { list } = checked(z.object({ list: z.tuple([z.object({ fs_id: decimal, dlink: nonempty })]) }), result)
      if (list[0].fs_id !== file.id) throw new DriveError('invalid')
      const url = downloadUrl(list[0].dlink, ['pcs.baidu.com', 'pan.baidu.com'])
      if (!['d.pcs.baidu.com', 'pcs.baidu.com', 'pan.baidu.com'].includes(url.hostname)) throw new DriveError('invalid')
      url.searchParams.set('access_token', accessToken)
      const headers = { 'User-Agent': 'pan.baidu.com' }
      const response = await requestDrive(context.fetch, url, { method: 'HEAD', redirect: 'manual', headers })
      if (response.status !== 302) throw new DriveError('rejected')
      const location = downloadUrl(checked(nonempty, response.headers.get('location')), [
        'baidupcs.com',
        'pcs.baidu.com',
      ])
      let decoded: string
      try {
        decoded = decodeURIComponent(location.href)
      } catch {
        throw new DriveError('invalid')
      }
      if (
        location.searchParams.has('access_token') ||
        location.href.includes(accessToken) ||
        decoded.includes(accessToken)
      )
        throw new DriveError('invalid')
      return { url: location.href, headers, getOnly: true }
    },
  }
}
