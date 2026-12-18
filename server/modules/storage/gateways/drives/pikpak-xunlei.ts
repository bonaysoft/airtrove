import { createHash } from 'node:crypto'
import { z } from 'zod'
import { type DriveContext, type DriveEntry, DriveError, type DriveFactory, type DrivePage } from './client'

const origins = { pikpak: 'https://api-drive.mypikpak.com', xunlei: 'https://api-pan.xunlei.com' }
export type DriveV1Provider = keyof typeof origins

const token = z.string().regex(/^[\x21-\x7e]+$/u)
const xunleiSession = z.object({ access_token: token, device_id: token, captcha_token: token })
export const driveV1Size = z
  .union([z.string().regex(/^\d+$/u).transform(Number), z.number()])
  .pipe(z.number().int().nonnegative())
export const driveV1Entry = z.object({
  id: z.string().regex(/^[\w-]+$/u),
  name: z.string().regex(/\S/u),
  kind: z.enum(['drive#file', 'drive#folder']),
  size: driveV1Size.nullish(),
  hash: z.string().nullish(),
  phase: z.string().optional(),
  trashed: z.boolean().optional(),
})
const id = driveV1Entry.shape.id
const listing = z.object({ files: z.array(driveV1Entry), next_page_token: z.string().nullish() })
const shared = listing.extend({
  share_status: z.literal('OK'),
  share_id: id.optional(),
  pass_code_token: z.string().optional(),
})
const status = z.object({
  success: z.boolean().optional(),
  code: z.union([z.string(), z.number()]).optional(),
  error_code: z.union([z.string(), z.number()]).optional(),
  error: z.string().optional(),
  error_description: z.string().optional(),
  share_status: z.string().optional(),
  review_url: z.string().optional(),
  captcha_url: z.string().optional(),
})
const complete = 'PHASE_TYPE_COMPLETE'
const rootId = '*'

export function driveV1Parent(id: string) {
  return id === rootId ? '' : id
}

export async function confirmDriveV1(check: () => Promise<boolean>) {
  if (await check()) return
  for (const delay of [500, 1000]) {
    await new Promise((resolve) => setTimeout(resolve, delay))
    if (await check()) return
  }
  throw new DriveError('pending')
}

function authorization(provider: DriveV1Provider, credential: string): Record<string, string> {
  if (provider === 'pikpak') {
    if (!token.safeParse(credential).success) throw new DriveError('authorization')
    return {
      Authorization: `Bearer ${credential}`,
      'X-Client-Id': 'aal7sToC85zMXEpJ',
      'X-Client-Version': '1.0.0',
      'X-Device-Id': createHash('sha256').update(credential).digest('hex').slice(0, 32),
    }
  }
  let session: z.infer<typeof xunleiSession>
  try {
    session = xunleiSession.parse(JSON.parse(credential))
  } catch {
    throw new DriveError('authorization')
  }
  return {
    Authorization: `Bearer ${session.access_token}`,
    'X-Device-Id': session.device_id,
    'X-Captcha-Token': session.captcha_token,
    'X-Client-Id': 'Xqp0kJBXWhwaTpB6',
    'X-Client-Version': '1.0.0',
    Referer: 'https://pan.xunlei.com/',
  }
}

interface RequestOptions {
  query?: Record<string, string>
  body?: Record<string, unknown>
  method?: 'PATCH' | 'POST'
}

export function driveV1(context: DriveContext, provider: DriveV1Provider) {
  const headers = authorization(provider, context.credential.trim())
  return async <T>(path: string, schema: z.ZodType<T>, options: RequestOptions = {}): Promise<T> => {
    const url = new URL(`${origins[provider]}/drive/v1/${path}`)
    url.search = new URLSearchParams(options.query).toString()
    let response: Response
    try {
      response = await context.fetch(url.href, {
        method: options.method ?? (options.body ? 'POST' : 'GET'),
        headers: { ...headers, 'Content-Type': 'application/json', Accept: 'application/json' },
        body: options.body ? JSON.stringify(options.body) : undefined,
        redirect: 'manual',
      })
    } catch {
      throw new DriveError('unavailable')
    }
    const data = await response.json().catch(() => undefined)
    const result = status.safeParse(data)
    const info = result.data
    const codes = [Number(info?.error_code ?? 0), Number(info?.code ?? 0)]
    if (
      response.status === 401 ||
      codes.some((code) => [16, 4121, 4122].includes(code)) ||
      info?.review_url ||
      info?.captcha_url ||
      (info?.error && /captcha|unauth|token_expired|review_panel/iu.test(info.error))
    )
      throw new DriveError('authorization')
    if (response.status === 409 || info?.error === 'file_name_conflict') throw new DriveError('conflict')
    if (response.status >= 500) throw new DriveError('unavailable')
    if (info?.share_status && info.share_status !== 'OK') throw new DriveError('share')
    if (
      !response.ok ||
      info?.success === false ||
      codes.some((code) => code !== 0) ||
      info?.error ||
      info?.error_description
    ) {
      throw new DriveError(path.startsWith('share') ? 'share' : 'rejected')
    }
    const parsed = schema.safeParse(data)
    if (!result.success || !parsed.success || response.status === 206 || response.headers.has('Content-Range'))
      throw new DriveError('invalid')
    return parsed.data
  }
}

function page(data: z.infer<typeof listing>, cursor: string | null): DrivePage {
  const next = data.next_page_token || null
  if (next && next === cursor) throw new DriveError('invalid')
  const items: DriveEntry[] = []
  for (const item of data.files) {
    if (item.trashed || (item.phase && item.phase !== complete)) continue
    const folder = item.kind === 'drive#folder'
    const sizeBytes = folder ? 0 : item.size
    if (sizeBytes == null) throw new DriveError('invalid')
    items.push({
      id: item.id,
      name: item.name,
      folder,
      sizeBytes,
      ...(item.hash ? { revision: item.hash } : {}),
      ...(item.hash && { digest: { algorithm: 'gcid' as const, value: item.hash } }),
    })
  }
  return { items, next }
}

function filePath(value: string) {
  if (!id.safeParse(value).success) throw new DriveError('invalid')
  return `files/${value}`
}

const downloadHosts = {
  pikpak: ['mypikpak.com', 'mypikpak.net', 'pikpakdrive.com', 'pikpak.me'],
  xunlei: ['xunlei.com', 'sandai.net'],
}

function playback(provider: DriveV1Provider, link: string) {
  const url = URL.canParse(link) ? new URL(link) : null
  if (
    url?.protocol !== 'https:' ||
    url.port ||
    url.username ||
    url.password ||
    !downloadHosts[provider].some((domain) => url.hostname.endsWith(`.${domain}`))
  )
    throw new DriveError('invalid')
  return { url: url.href, headers: {}, getOnly: true }
}

const task = z.object({ id: id.optional(), phase: z.string() })
const restore = z.object({ restore_status: z.string(), restore_task_id: z.string().optional() })

function factory(provider: DriveV1Provider): DriveFactory {
  return (context) => {
    const api = driveV1(context, provider)
    const space: Record<string, string> = provider === 'xunlei' ? { space: '' } : {}
    const shareQuery: Record<string, string> =
      provider === 'xunlei' ? { scene: 'NORMAL', thumbnail_size: 'SIZE_MEDIUM' } : {}
    return {
      rootId,
      async list(parentId, cursor) {
        const result = await api('files', listing, {
          query: {
            ...space,
            parent_id: driveV1Parent(parentId),
            limit: '100',
            page_token: cursor ?? '',
            with_audit: 'true',
            filters: JSON.stringify({ phase: { eq: complete }, trashed: { eq: false } }),
          },
        })
        return page(result, cursor)
      },
      async createFolder(parentId, name) {
        const result = await api(
          'files',
          z.object({ file: z.object({ id, kind: z.literal('drive#folder'), name: z.literal(name) }) }),
          {
            body: { ...space, parent_id: driveV1Parent(parentId), name, kind: 'drive#folder' },
          },
        )
        return result.file.id
      },
      async rename(file, name) {
        await api(filePath(file.id), z.object({ id: z.literal(file.id), name: z.literal(name) }), {
          method: 'PATCH',
          body: { ...space, name },
        })
      },
      async download(file) {
        const link = await api(
          filePath(file.id),
          z.object({
            id: z.literal(file.id).optional(),
            web_content_link: z.string().min(1),
            phase: z.literal(complete).optional(),
          }),
          { query: provider === 'pikpak' ? { usage: 'ALL' } : space },
        )
        return playback(provider, link.web_content_link)
      },
      async openShare({ code, passcode }) {
        const query = { ...shareQuery, share_id: code, limit: '100' }
        const info = await api('share', shared, { query: { ...query, ...(passcode ? { pass_code: passcode } : {}) } })
        const key = info.pass_code_token ?? ''
        if ((info.share_id && info.share_id !== code) || (passcode && !key)) throw new DriveError('share')
        return {
          rootId,
          async list(parentId, cursor) {
            if (parentId === rootId && !cursor) return page(info, null)
            const detail = await api('share/detail', shared, {
              query: {
                ...query,
                pass_code_token: key,
                parent_id: driveV1Parent(parentId),
                page_token: cursor ?? '',
              },
            })
            if (detail.share_id && detail.share_id !== code) throw new DriveError('share')
            return page(detail, cursor)
          },
          async save(_parentId, files, destinationId) {
            if (!files.length || files.some((file) => file.folder || !id.safeParse(file.id).success))
              throw new DriveError('invalid')
            const saved = await api('share/restore', restore, {
              body: {
                share_id: code,
                pass_code_token: key,
                file_ids: files.map((file) => file.id),
                parent_id: driveV1Parent(destinationId),
                specify_parent_id: true,
                ...(provider === 'xunlei' ? { ancestor_ids: [] } : {}),
              },
            })
            if (saved.restore_status === 'RESTORE_COMPLETE') return
            if (saved.restore_status !== 'RESTORE_START') throw new DriveError('share')
            const taskId = saved.restore_task_id
            if (!taskId || !id.safeParse(taskId).success) throw new DriveError('invalid')
            await confirmDriveV1(async () => {
              const item: z.infer<typeof task> = await api(`tasks/${taskId}`, task)
              if (item.id && item.id !== taskId) throw new DriveError('invalid')
              if (item.phase === complete) return true
              if (!['PHASE_TYPE_PENDING', 'PHASE_TYPE_RUNNING'].includes(item.phase)) throw new DriveError('rejected')
              return false
            })
          },
        }
      },
    }
  }
}

export const pikpakDrive = factory('pikpak')
export const xunleiDrive = factory('xunlei')
