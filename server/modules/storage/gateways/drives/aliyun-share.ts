import { z } from 'zod'
import { ALIYUNDRIVE_OPENAPI } from '../aliyundrive-oauth'
import { type DriveContext, DriveError, type DriveFactory, type DrivePage } from './client'

const web = 'https://api.aliyundrive.com'
const user = 'https://user.aliyundrive.com'
const id = z.string().regex(/^\S+$/u)
const token = z.string().regex(/^[\x21-\x7e]+$/u)
const signedSession = z.object({ access_token: token, device_id: token, signature: token })
const account = z.object({
  user_id: id,
  default_drive_id: z.string().nullish(),
  resource_drive_id: z.string().nullish(),
  backup_drive_id: z.string().nullish(),
})
const result = z.object({
  code: z.string().optional(),
  error: z.string().optional(),
  success: z.boolean().optional(),
})
const item = z.object({
  file_id: id,
  name: z.string().regex(/\S/u),
  type: z.enum(['folder', 'file']),
  size: z.number().int().nonnegative().nullish(),
  content_hash: z.string().nullish(),
  share_id: z.string().optional(),
  drive_id: z.string().optional(),
})
const listing = z.object({ items: z.array(item), next_marker: z.string().nullish() })
const subresponse = z.object({
  id: id,
  status: z.number().int(),
  body: result.extend({
    async_task_id: z.string().nullish(),
    state: z.string().optional(),
    file_id: id.optional(),
    drive_id: id.optional(),
  }),
})
const batch = z.object({ responses: z.array(subresponse) })

type Account = z.infer<typeof account>
type HeadersMap = Record<string, string>

function webAuth(credential: string): HeadersMap {
  const value = credential.trim()
  if (value.startsWith('{')) {
    try {
      const info = signedSession.parse(JSON.parse(value))
      return {
        Authorization: `Bearer ${info.access_token}`,
        'X-Device-Id': info.device_id,
        'X-Signature': info.signature,
      }
    } catch {
      throw new DriveError('authorization')
    }
  }
  if (!token.safeParse(value).success) throw new DriveError('authorization')
  return { Authorization: `Bearer ${value}` }
}

function checkResponse(status: number, body: z.infer<typeof result> | undefined, share: boolean) {
  const code = body?.code || body?.error
  if (
    status === 401 ||
    (code && /^(AccessToken|InvalidAccessToken|Signature|DeviceSession|UserDevice|InvalidSignature)/u.test(code))
  )
    throw new DriveError('authorization')
  if (status === 409 || (code && /AlreadyExist|NameConflict/u.test(code))) throw new DriveError('conflict')
  if (status >= 500) throw new DriveError('unavailable')
  if (status < 200 || status >= 300 || code || body?.success === false)
    throw new DriveError(share ? 'share' : 'rejected')
  if (status === 206) throw new DriveError('invalid')
}

function api(context: DriveContext) {
  async function post<T>(
    url: string,
    schema: z.ZodType<T>,
    body: Record<string, unknown>,
    headers: HeadersMap,
    share = false,
  ): Promise<T> {
    let response: Response
    try {
      response = await context.fetch(url, {
        method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        redirect: 'manual',
      })
    } catch {
      throw new DriveError('unavailable')
    }
    const data = await response.json().catch(() => undefined)
    const info = result.safeParse(data)
    checkResponse(response.status, info.data, share)
    const value = schema.safeParse(data)
    if (!info.success || !value.success || response.headers.has('Content-Range')) throw new DriveError('invalid')
    return value.data
  }

  async function open<T>(path: string, schema: z.ZodType<T>, body: Record<string, unknown>): Promise<T> {
    const session = context.session
    if (!session) throw new DriveError('authorization')
    const headers = async () => {
      const access = token.safeParse(await session.accessToken().catch(() => undefined))
      if (!access.success) throw new DriveError('authorization')
      return { Authorization: `Bearer ${access.data}` }
    }
    const url = `${ALIYUNDRIVE_OPENAPI}/adrive/v1.0/${path}`
    const auth = await headers()
    try {
      return await post(url, schema, body, auth)
    } catch (error) {
      if (!(error instanceof DriveError) || error.reason !== 'authorization') throw error
    }
    try {
      session.invalidate()
    } catch {
      throw new DriveError('authorization')
    }
    return post(url, schema, body, await headers())
  }

  let info: Promise<Account> | undefined
  function driveInfo() {
    info ??= open('user/getDriveInfo', account, {})
    return info
  }

  async function driveId() {
    const bucket = context.bucket.trim()
    if (bucket === 'resource' || bucket === 'backup') {
      const info = await driveInfo()
      const value = bucket === 'resource' ? info.resource_drive_id : info.backup_drive_id
      if (!value) throw new DriveError('authorization')
      return value
    }
    if (!bucket) throw new DriveError('authorization')
    return bucket
  }

  async function bind() {
    const auth = webAuth(context.shareCredential ?? context.credential)
    const target = await driveId()
    const official = await driveInfo()
    const owner = await post(`${user}/v2/user/get`, account, {}, auth)
    if (
      official.user_id !== owner.user_id ||
      [official, owner].some((a) => ![a.default_drive_id, a.resource_drive_id, a.backup_drive_id].includes(target))
    ) {
      throw new DriveError('authorization')
    }
    return { auth, target }
  }
  return { post, open, driveId, bind }
}

function page(
  data: z.infer<typeof listing>,
  cursor: string | null,
  source: { driveId: string } | { shareId: string },
): DrivePage {
  const next = data.next_marker || null
  if (next && cursor === next) throw new DriveError('invalid')
  const share = 'shareId' in source
  return {
    next,
    items: data.items.map((row) => {
      if (share ? row.share_id && row.share_id !== source.shareId : row.drive_id && row.drive_id !== source.driveId)
        throw new DriveError('invalid')
      const folder = row.type === 'folder'
      const sizeBytes = folder ? 0 : row.size
      if (sizeBytes == null) throw new DriveError('invalid')
      return {
        id: row.file_id,
        name: row.name,
        folder,
        sizeBytes,
        ...(row.content_hash ? { revision: JSON.stringify(['aliyundrive', row.file_id, row.content_hash]) } : {}),
        ...(row.content_hash && { digest: { algorithm: 'sha1' as const, value: row.content_hash } }),
        ...(share && row.drive_id ? { extra: { drive_id: row.drive_id } } : {}),
      }
    }),
  }
}

function downloadUrl(value: string) {
  const url = URL.parse(value)
  if (
    url?.protocol !== 'https:' ||
    url.port ||
    url.username ||
    url.password ||
    !/\.(?:aliyundrive\.(?:com|net)|alipan\.(?:com|net)|oss-[\w-]+\.aliyuncs\.com)$/u.test(url.hostname)
  )
    throw new DriveError('invalid')
  return url.href
}

async function copy(
  client: ReturnType<typeof api>,
  headers: HeadersMap,
  shareId: string,
  ids: string[],
  driveId: string,
  parentId: string,
) {
  async function submit(path: '/file/copy' | '/async_task/get', bodies: object[]) {
    const requests = bodies.map((body, index) => ({
      id: String(index),
      method: 'POST',
      url: path,
      headers: { 'Content-Type': 'application/json' },
      body,
    }))
    const { responses } = await client.post(
      `${web}/adrive/v4/batch`,
      batch,
      { resource: 'file', requests },
      headers,
      true,
    )
    const rows = new Map(responses.map((row) => [row.id, row]))
    if (responses.length !== requests.length) throw new DriveError('invalid')
    return requests.map((request) => {
      const row = rows.get(request.id)
      if (!row) throw new DriveError('invalid')
      checkResponse(row.status, row.body, true)
      if (row.body.drive_id && row.body.drive_id !== driveId) throw new DriveError('invalid')
      return row.body
    })
  }
  const copies = new Map<string, string>()
  for (let offset = 0; offset < ids.length; offset += 100) {
    const saved = await submit(
      '/file/copy',
      ids.slice(offset, offset + 100).map((file_id) => ({
        file_id,
        share_id: shareId,
        to_drive_id: driveId,
        to_parent_file_id: parentId,
        auto_rename: false,
        overwrite: false,
      })),
    )
    let pending = saved.flatMap((row, index) => {
      const source = ids[offset + index]
      if (row.file_id) copies.set(source, row.file_id)
      if (row.async_task_id) return [{ task: row.async_task_id, source }]
      if (!row.file_id) throw new DriveError('invalid')
      return []
    })
    if (!pending.length) continue
    const check = async () => {
      const rows = await submit(
        '/async_task/get',
        pending.map(({ task }) => ({ async_task_id: task })),
      )
      pending = rows.flatMap((row, index) => {
        const { task, source } = pending[index]
        if (row.async_task_id !== task) throw new DriveError('invalid')
        if (row.state === 'Succeed') {
          if (row.file_id) {
            if (copies.has(source) && copies.get(source) !== row.file_id) throw new DriveError('conflict')
            copies.set(source, row.file_id)
          }
          return []
        }
        if (row.state !== 'Running') throw new DriveError('rejected')
        return [pending[index]]
      })
    }
    await check()
    for (const delay of [500, 1000]) {
      if (!pending.length) break
      await new Promise((resolve) => setTimeout(resolve, delay))
      await check()
    }
    if (pending.length) throw new DriveError('pending')
  }
  return copies
}

export const aliyunShareDrive: DriveFactory = (context) => {
  const client = api(context)
  return {
    rootId: 'root',
    async list(parentId, cursor) {
      const driveId = await client.driveId()
      const result = await client.open('openFile/list', listing, {
        drive_id: driveId,
        parent_file_id: parentId,
        limit: 100,
        order_by: 'name',
        order_direction: 'ASC',
        ...(cursor ? { marker: cursor } : {}),
      })
      return page(result, cursor, { driveId })
    },
    async createFolder(parentId, name) {
      const created = await client.open(
        'openFile/create',
        z.object({
          file_id: id,
          type: z.literal('folder'),
          file_name: z.string().optional(),
          name: z.string().nullish(),
        }),
        {
          drive_id: await client.driveId(),
          parent_file_id: parentId,
          type: 'folder',
          name,
          check_name_mode: 'refuse',
        },
      )
      if ((created.file_name ?? created.name) !== name) throw new DriveError('invalid')
      return created.file_id
    },
    async rename(file, name) {
      const renamed = await client.open(
        'openFile/update',
        z.object({
          file_id: z.literal(file.id),
          file_name: z.string().optional(),
          name: z.string().nullish(),
        }),
        {
          drive_id: await client.driveId(),
          file_id: file.id,
          name,
          check_name_mode: 'refuse',
        },
      )
      if ((renamed.file_name ?? renamed.name) !== name) throw new DriveError('invalid')
    },
    async download(file) {
      const result = await client.open('openFile/getDownloadUrl', z.object({ url: z.string() }), {
        drive_id: await client.driveId(),
        file_id: file.id,
        expire_sec: 900,
      })
      return { url: downloadUrl(result.url), headers: {}, getOnly: true }
    },
    async openShare({ code, passcode }) {
      const ref = { Referer: 'https://www.alipan.com/' }
      const info = await client.post(
        `${web}/v2/share_link/get_share_token`,
        z.object({ share_token: token, share_id: z.literal(code).optional() }),
        {
          share_id: code,
          share_pwd: passcode ?? '',
        },
        ref,
        true,
      )
      const headers = { ...ref, 'X-Share-Token': info.share_token }
      return {
        rootId: 'root',
        async list(parentId, cursor) {
          const result = await client.post(
            `${web}/adrive/v2/file/list_by_share`,
            listing,
            {
              share_id: code,
              parent_file_id: parentId,
              limit: 100,
              ...(cursor ? { marker: cursor } : {}),
            },
            headers,
            true,
          )
          return page(result, cursor, { shareId: code })
        },
        async download(file) {
          const driveId = (file.extra as { drive_id?: string } | undefined)?.drive_id
          if (!driveId || !id.safeParse(driveId).success) throw new DriveError('invalid')
          const result = await client.post(
            `${web}/v2/file/get_share_link_download_url`,
            z.object({ download_url: z.string() }),
            {
              drive_id: driveId,
              file_id: file.id,
              share_id: code,
              expire_sec: 600,
            },
            headers,
            true,
          )
          return { url: downloadUrl(result.download_url), headers: {}, getOnly: true }
        },
        async save(_parentId, files, destinationId) {
          if (!files.length || files.some((f) => f.folder || !id.safeParse(f.id).success))
            throw new DriveError('invalid')
          const { auth, target } = await client.bind()
          return copy(
            client,
            { ...auth, ...headers },
            code,
            files.map((f) => f.id),
            target,
            destinationId,
          )
        },
      }
    },
  }
}
