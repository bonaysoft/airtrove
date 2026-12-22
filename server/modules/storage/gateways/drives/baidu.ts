import { z } from 'zod'
import { type DriveContext, DriveError, type DriveFactory, type DriveShare } from './client'
import {
  checked,
  cookie as cookieSchema,
  decimal,
  downloadUrl,
  driveJson,
  driveText,
  nonempty,
  openToken,
  requestDrive,
  selectedIds,
  sizeBytes,
} from './drive-request'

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
const shareRef = z.object({ code: nonempty, parentId: baiduPath })

export function pathFor(parentId: string, name: string) {
  const dir = checked(baiduPath, parentId)
  return `${dir === rootId ? '' : dir}/${checked(partName, name)}`
}

export async function baiduResult(response: Response, operation?: 'share' | 'part') {
  const content = await driveJson(response)
  const { errno, error_code, error_no, need_vcode, error } = checked(responseCode, content)
  const codes = [errno, error_code, error_no].filter((value) => value !== undefined && value !== 0)
  if (codes.some((value) => [-6, 110, 111, 20016, 20017].includes(Number(value)))) throw new DriveError('authorization')
  if (codes.some((value) => value === -8 || value === -30)) throw new DriveError('conflict')
  if (codes.length || error || need_vcode) throw new DriveError(operation === 'share' ? 'share' : 'rejected')
  if (errno === undefined && operation !== 'part') throw new DriveError('invalid')
  return content
}

export function baiduApi(context: DriveContext) {
  const accessToken = openToken(context.credential)
  const shareCookie = context.shareCredential
    ? checked(cookieSchema, context.shareCredential, 'authorization')
    : undefined
  async function xpan(method: string, query: Record<string, string>, form?: Record<string, string>) {
    const service = method === 'filemetas' ? 'multimedia' : 'file'
    const url = URL.parse(`${origin}/rest/2.0/xpan/${service}`)
    if (!url) throw new DriveError('invalid')
    url.search = new URLSearchParams({ method, access_token: accessToken, ...query }).toString()
    const response = await requestDrive(context.fetch, url, {
      method: form ? 'POST' : 'GET',
      headers: { Accept: 'application/json', 'User-Agent': 'pan.baidu.com' },
      body: form ? new URLSearchParams(form) : undefined,
    })
    return baiduResult(response)
  }
  return { xpan, accessToken, shareCookie }
}

// [spec: downloads/hash-cache/shares/share-keys]
function listedMd5(value: string | undefined): string | null {
  const text = value?.toLowerCase() ?? ''
  if (/^[\da-f]{32}$/u.test(text)) return text
  if (!/^[\da-f]{9}[g-v][\da-f]{22}$/u.test(text)) return null
  const digits = Array.from(text, (char, index) => {
    const digit = index === 9 ? char.charCodeAt(0) - 'g'.charCodeAt(0) : Number.parseInt(char, 16)
    return (digit ^ (index & 15)).toString(16)
  }).join('')
  return digits.slice(8, 16) + digits.slice(0, 8) + digits.slice(24, 32) + digits.slice(16, 24)
}

function entries(raw: unknown, parentId: string, offset: number, code?: string) {
  const { list, has_more, cur_total } = checked(listing, raw)
  const more =
    has_more !== undefined
      ? has_more === 1
      : cur_total !== undefined
        ? offset + list.length < cur_total
        : list.length === limit
  if (!list.length && more) throw new DriveError('invalid')
  if (code && parentId === rootId && !offset && !list.length) throw new DriveError('share')
  const items = list.map((file) => {
    const folder = file.isdir === 1
    if (!code && file.path !== pathFor(parentId, file.server_filename)) throw new DriveError('invalid')
    const md5 = code && !folder ? listedMd5(file.md5) : null
    return {
      id: folder ? file.path : file.fs_id,
      name: file.server_filename,
      folder,
      sizeBytes: folder ? 0 : checked(sizeBytes, file.size),
      revision: file.md5 || file.server_mtime,
      ...(md5 && { digest: { algorithm: 'md5' as const, value: md5 } }),
      extra: code ? { code, parentId } : { path: file.path },
    }
  })
  return { items, more }
}

function shareCredentials(page: string) {
  const tokens: Record<string, string> = {}
  const field = /[{,]\s*"(loginstate|bdstoken|shareid|share_uk)"\s*:\s*(?:"([\w-]+)"|(\d+))(?=\s*[,}])/g
  for (const [, name, text, number] of page.matchAll(field)) {
    const value = text ?? number
    if (tokens[name] && tokens[name] !== value) throw new DriveError('share')
    tokens[name] = value
  }
  const session = checked(
    z.object({ loginstate: bit, bdstoken: nonempty, shareid: decimal, share_uk: decimal }),
    tokens,
    'share',
  )
  if (!session.loginstate) throw new DriveError('authorization')
  return session
}

async function openShare(
  context: DriveContext,
  cookie: string | undefined,
  code: string,
  passcode?: string,
): Promise<DriveShare> {
  if (!cookie) throw new DriveError('authorization')
  if (!/^1[\w-]+$/.test(code)) throw new DriveError('share')
  const short = code.slice(1)
  const referer = `${origin}/s/${code}`
  const headers = {
    Cookie: cookie
      .split(/;\s*/)
      .filter((pair) => !pair.startsWith('BDCLND='))
      .join('; '),
    Referer: referer,
    Origin: origin,
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36',
  }
  const web = { web: '1', app_id: '250528', channel: 'chunlei', clienttype: '0' }
  async function call(
    path: 'verify' | 'list' | 'transfer',
    query: Record<string, string>,
    form?: Record<string, string>,
  ) {
    const url = URL.parse(`${origin}/share/${path}`)
    if (!url) throw new DriveError('invalid')
    url.search = new URLSearchParams({ ...web, ...query }).toString()
    const response = await requestDrive(
      context.fetch,
      url,
      {
        method: form ? 'POST' : 'GET',
        headers: { ...headers, 'X-Requested-With': 'XMLHttpRequest' },
        body: form ? new URLSearchParams(form) : undefined,
      },
      'share',
    )
    return baiduResult(response, 'share')
  }
  let sekey: string | undefined
  if (passcode) {
    const verified = await call('verify', { surl: short }, { pwd: passcode, vcode: '', vcode_str: '' })
    sekey = checked(z.object({ randsk: z.string().regex(/^[\w%+./=-]+$/) }), verified, 'share').randsk
    headers.Cookie += `; BDCLND=${sekey}`
  }
  const refererUrl = URL.parse(referer)
  if (!refererUrl) throw new DriveError('invalid')
  const page = await requestDrive(context.fetch, refererUrl, { headers }, 'share')
  const { bdstoken, shareid, share_uk } = shareCredentials(await driveText(page))
  return {
    rootId,
    async list(parentId, cursor) {
      const current = cursor === null ? 1 : checked(sizeBytes, cursor)
      if (!current) throw new DriveError('invalid')
      const raw = await call('list', {
        shorturl: short,
        uk: share_uk,
        shareid,
        bdstoken,
        page: String(current),
        num: String(limit),
        order: 'name',
        desc: '0',
        ...(sekey && { sekey, is_from_web: '1' }),
        ...(parentId === rootId ? { root: '1' } : { dir: checked(baiduPath, parentId) }),
      })
      const { items, more } = entries(raw, parentId, (current - 1) * limit, code)
      return { items, next: more ? String(current + 1) : null }
    },
    async save(parentId, files, destinationId) {
      const ids = selectedIds(files)
      for (const file of files) {
        const ref = checked(shareRef, file.extra, 'share')
        if (ref.parentId !== parentId || ref.code !== code) throw new DriveError('share')
      }
      const reply = await call(
        'transfer',
        { shareid, from: share_uk, bdstoken, ondup: 'fail', async: '0' },
        {
          fsidlist: `[${ids.join(',')}]`,
          path: checked(baiduPath, destinationId),
        },
      )
      const { info } = checked(z.object({ info: z.array(z.object({ errno: z.int().optional() })).optional() }), reply)
      if (info?.some((row) => row.errno)) throw new DriveError('share')
    },
  }
}

export const baiduDrive: DriveFactory = (context) => {
  const { xpan, accessToken, shareCookie } = baiduApi(context)
  return {
    rootId,
    async quota() {
      const url = URL.parse(`${origin}/api/quota`)
      if (!url) throw new DriveError('invalid')
      url.search = new URLSearchParams({ access_token: accessToken, checkfree: '1', checkexpire: '1' }).toString()
      const raw = await baiduResult(await requestDrive(context.fetch, url, { method: 'GET' }))
      const parsed = checked(z.object({ total: sizeBytes, used: sizeBytes }), raw)
      if (parsed.total <= 0) return null
      let account: { name?: string; tier?: string } | undefined
      try {
        const uinfoUrl = new URL(`${origin}/rest/2.0/xpan/nas`)
        uinfoUrl.search = new URLSearchParams({ method: 'uinfo', access_token: accessToken }).toString()
        const uinfoRaw = await baiduResult(await requestDrive(context.fetch, uinfoUrl, { method: 'GET' }))
        const uinfo = z
          .object({
            netdisk_name: z.string().optional(),
            baidu_name: z.string().optional(),
            vip_type: z.coerce.number().optional(),
          })
          .safeParse(uinfoRaw)
        if (uinfo.success) {
          const name = uinfo.data.netdisk_name?.trim() || uinfo.data.baidu_name?.trim() || undefined
          const tier =
            uinfo.data.vip_type === 2
              ? 'svip'
              : uinfo.data.vip_type === 1
                ? 'vip'
                : uinfo.data.vip_type === 0
                  ? 'free'
                  : undefined
          if (name || tier) account = { ...(name ? { name } : {}), ...(tier ? { tier } : {}) }
        }
      } catch {
        account = undefined
      }
      return { totalBytes: parsed.total, usedBytes: parsed.used, ...(account ? { account } : {}) }
    },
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
    async remove(file) {
      const { path } = checked(z.object({ path: baiduPath }), file.extra)
      const filelist = JSON.stringify([path])
      const result = await xpan('filemanager', { opera: 'delete' }, { async: '0', filelist, ondup: 'fail' })
      const { info } = checked(z.object({ info: z.tuple([z.object({ errno: z.int() })]) }), result)
      if (info[0].errno !== 0) throw new DriveError('rejected')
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
    openShare({ code, passcode }) {
      return openShare(context, shareCookie, code, passcode)
    },
  }
}
