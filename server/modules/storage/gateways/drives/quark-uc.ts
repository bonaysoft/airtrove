import { z } from 'zod'
import { type DriveContext, DriveError, type DriveFactory, type DrivePage } from './client'
import { checked, cookie, downloadUrl, driveJson, nonempty, requestDrive, sizeBytes } from './quark-uc-115-baidu'

const providers = {
  quark: { api: 'https://drive-pc.quark.cn', origin: 'https://pan.quark.cn', pr: 'ucpro', domain: 'quark.cn' },
  uc: { api: 'https://pc-api.uc.cn', origin: 'https://drive.uc.cn', pr: 'UCBrowser', domain: 'uc.cn' },
}

export type QuarkOrUC = keyof typeof providers
const status = z.object({ status: z.int(), code: z.int(), need_captcha: z.boolean().optional() })
const pageSize = 100
const fid = z.string().regex(/^[\w-]+$/)
const expires = z
  .int()
  .nonnegative()
  .refine((value) => value === 0 || value > Date.now())
  .optional()
const entry = z
  .object({
    fid,
    file_name: nonempty,
    file: z.boolean().optional(),
    dir: z.boolean().optional(),
    size: sizeBytes.optional(),
    updated_at: sizeBytes.optional(),
    md5: z.string().optional(),
    share_fid_token: nonempty.optional(),
  })
  .refine((file) => file.file !== file.dir)
const listing = z.object({
  data: z.object({
    list: z.array(entry),
    is_expire: z.boolean().optional(),
    share: z.object({ status: z.int(), expired_at: expires, partial_violation: z.boolean().optional() }).optional(),
  }),
  metadata: z.object({ _total: sizeBytes, _page: sizeBytes.optional(), _size: sizeBytes.optional() }),
})
const source = z.object({ code: nonempty, parentId: fid, token: nonempty })

type Options = { query?: Record<string, string>; body?: Record<string, unknown>; share?: boolean }

export function quarkApi(context: DriveContext, kind: QuarkOrUC) {
  const { api, origin, pr, domain } = providers[kind]
  const userAgent = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36'
  let session = checked(cookie, context.credential, 'authorization')
  function headers() {
    return { Cookie: session, Referer: `${origin}/`, 'User-Agent': userAgent }
  }
  async function call(path: string, { query, body, share }: Options = {}) {
    const url = new URL(`${api}/1/clouddrive/${path}`)
    url.search = new URLSearchParams({ pr, fr: 'pc', ...query }).toString()
    const reason = share ? 'share' : 'rejected'
    const response = await requestDrive(
      context.fetch,
      url,
      {
        method: body ? 'POST' : 'GET',
        headers: { ...headers(), Origin: origin, 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify(body),
      },
      reason,
    )
    const payload = await driveJson(response)
    const result = checked(status, payload)
    if ([401, 403].includes(result.status) || [31001, 31004].includes(result.code))
      throw new DriveError('authorization')
    if (result.status !== 200 || result.code !== 0 || result.need_captcha) throw new DriveError(reason)
    const cookies = response.headers.get('set-cookie')
    if (!cookies) return payload
    for (const [, key, value] of cookies.matchAll(/(?:^|,\s*)(__puus|__pus)=([^;,\s]+)/g)) {
      session = [...session.split(/;\s*/).filter((pair) => !pair.startsWith(`${key}=`)), `${key}=${value}`].join('; ')
    }
    return payload
  }
  return { call, headers, origin, domain }
}

function drive(kind: QuarkOrUC): DriveFactory {
  return (context) => {
    const { call, headers, domain } = quarkApi(context, kind)
    const rootId = '0'

    async function list(
      parentId: string,
      cursor: string | null,
      share?: { code: string; stoken: string },
    ): Promise<DrivePage> {
      const page = cursor === null ? 1 : checked(sizeBytes, cursor)
      if (!page) throw new DriveError('invalid')
      const common = {
        pdir_fid: parentId,
        _page: String(page),
        _size: String(pageSize),
        _fetch_total: '1',
        _sort: 'file_type:asc,file_name:asc',
      }
      const payload = share
        ? await call('share/sharepage/detail', {
            share: true,
            query: { ...common, pwd_id: share.code, stoken: share.stoken, ver: '2', _fetch_share: '1' },
          })
        : await call('file/sort', { query: { ...common, fetch_all_file: '1' } })
      const { data, metadata } = checked(listing, payload)
      if (
        share &&
        (data.is_expire ||
          data.share?.partial_violation ||
          (data.share && data.share.status !== 1) ||
          (parentId === rootId && page === 1 && data.list.length === 0))
      )
        throw new DriveError('share')
      const limit = metadata._size ?? pageSize
      if (
        !limit ||
        (metadata._page !== undefined && metadata._page !== page) ||
        (!data.list.length && (page - 1) * limit < metadata._total)
      )
        throw new DriveError('invalid')
      const items = data.list.map((file) => {
        const folder = file.dir ?? !file.file
        return {
          id: file.fid,
          name: file.file_name,
          folder,
          sizeBytes: folder ? 0 : checked(sizeBytes, file.size),
          ...(file.updated_at !== undefined && { revision: String(file.updated_at) }),
          ...(file.md5 && { digest: { algorithm: 'md5' as const, value: file.md5 } }),
          ...(share &&
            !folder && {
              extra: { code: share.code, parentId, token: checked(nonempty, file.share_fid_token, 'share') },
            }),
        }
      })
      return { items, next: page * limit < metadata._total ? String(page + 1) : null }
    }

    return {
      rootId,
      list,
      async createFolder(parentId, name) {
        const result = await call('file', {
          body: { pdir_fid: parentId, file_name: name, dir_init_lock: false, dir_path: '' },
        })
        return checked(z.object({ data: z.object({ fid }) }), result).data.fid
      },
      async rename(file, name) {
        await call('file/rename', { body: { fid: file.id, file_name: name } })
      },
      async download(file) {
        const payload = await call('file/download', { body: { fids: [file.id] } })
        const link = z.object({ fid: z.literal(file.id).optional(), download_url: nonempty })
        const { data } = checked(z.object({ data: z.tuple([link]) }), payload)
        return { url: downloadUrl(data[0].download_url, [domain]).href, headers: headers(), getOnly: true }
      },
      async openShare({ code, passcode }) {
        const payload = await call('share/sharepage/token', {
          share: true,
          body: { pwd_id: code, passcode: passcode ?? '', support_visit_limit_private_share: true },
        })
        const { stoken } = checked(
          z.object({ data: z.object({ stoken: nonempty, expired_at: expires }) }),
          payload,
          'share',
        ).data
        return {
          rootId,
          list: (parentId, cursor) => list(parentId, cursor, { code, stoken }),
          async save(parentId, files, destinationId) {
            if (!files.length) throw new DriveError('share')
            const tokens = files.map((file) => {
              const ref = checked(source, file.extra, 'share')
              if (file.folder || ref.parentId !== parentId || ref.code !== code) throw new DriveError('share')
              return ref.token
            })
            const reply = await call('share/sharepage/save', {
              share: true,
              body: {
                fid_list: files.map((file) => file.id),
                fid_token_list: tokens,
                to_pdir_fid: destinationId,
                pwd_id: code,
                stoken,
                pdir_fid: parentId,
                scene: 'link',
                pdir_save_all: false,
                exclude_fids: [],
              },
            })
            const { task_id } = checked(z.object({ data: z.object({ task_id: nonempty }) }), reply).data
            for (let attempt = 0; attempt < 3; attempt++) {
              const result = await call('task', { share: true, query: { task_id, retry_index: String(attempt) } })
              const task = checked(
                z.object({
                  data: z.object({ task_id: z.literal(task_id).optional(), status: z.int() }),
                  metadata: z.object({ tq_gap: sizeBytes.optional() }).optional(),
                }),
                result,
              )
              if (task.data.status === 2) return
              if (![0, 1].includes(task.data.status)) throw new DriveError('share')
              if (attempt < 2)
                await new Promise((resolve) => setTimeout(resolve, Math.min(task.metadata?.tq_gap ?? 500, 1500)))
            }
            throw new DriveError('pending')
          },
        }
      },
    }
  }
}

export const quarkDrive = drive('quark')
export const ucDrive = drive('uc')
