export const ALIYUNDRIVE_ORIGIN = 'https://openapi.alipan.com'
export const ALIYUNDRIVE_CLIENT = { clientId: 'alipan-app-id', clientSecret: 'alipan-app-secret' }

interface Entry {
  id: string
  parentId: string
  name: string
  type: 'file' | 'folder'
  size: number
  contentHash: string | null
  complete: boolean
  uploadId: string | null
  parts: Map<number, string>
  partCount: number
  trashed: boolean
}

export interface FakeAliyunDriveOptions {
  renewedAccessTokenSeconds?: number
  resourceDrive?: boolean
}

export function createFakeAliyunDrive(options: FakeAliyunDriveOptions = {}) {
  const codes = new Set<string>()
  const refreshTokens = new Set<string>()
  const accessTokens = new Set<string>()
  const spentRefreshTokens: string[] = []
  const entries = new Map<string, Entry>()
  const calls: string[] = []
  let issued = 0
  let ids = 0

  function issue(seconds = 7200) {
    issued += 1
    const refreshToken = `alipan-refresh-${issued}`
    const accessToken = `alipan-access-${issued}`
    refreshTokens.add(refreshToken)
    accessTokens.add(accessToken)
    return Response.json({
      token_type: 'Bearer',
      access_token: accessToken,
      refresh_token: refreshToken,
      expires_in: seconds,
    })
  }

  function failure(status: number, code: string) {
    return Response.json({ code, message: code }, { status })
  }

  function children(parentId: string, driveId: string) {
    return [...entries.values()]
      .filter((entry) => entry.parentId === parentId && driveOf(entry) === driveId && entry.complete && !entry.trashed)
      .sort((a, b) => a.name.localeCompare(b.name))
  }

  function driveOf(entry: Entry): string {
    return entry.id.split(':')[0] ?? ''
  }

  function add(driveId: string, parentId: string, name: string, type: 'file' | 'folder', size = 0): Entry {
    ids += 1
    const entry: Entry = {
      id: `${driveId}:f${ids}`,
      parentId,
      name,
      type,
      size,
      contentHash: type === 'file' ? `HASH${ids}` : null,
      complete: true,
      uploadId: null,
      parts: new Map(),
      partCount: 0,
      trashed: false,
    }
    entries.set(entry.id, entry)
    return entry
  }

  function byPath(driveId: string, path: string): Entry | 'root' | null {
    let parentId = 'root'
    const segments = path.split('/').filter(Boolean)
    if (!segments.length) return 'root'
    let found: Entry | undefined
    for (const segment of segments) {
      found = children(parentId, driveId).find((entry) => entry.name === segment)
      if (!found) return null
      parentId = found.id
    }
    return found ?? null
  }

  function item(entry: Entry) {
    return {
      drive_id: driveOf(entry),
      file_id: entry.id,
      parent_file_id: entry.parentId,
      name: entry.name,
      type: entry.type,
      ...(entry.type === 'file' ? { size: entry.size, content_hash: entry.contentHash } : {}),
      updated_at: '2026-12-17T00:00:00.000Z',
    }
  }

  function uploadUrl(entry: Entry, part: number) {
    return `https://upload.fake-alipan.test/${encodeURIComponent(entry.id)}/${entry.uploadId}/${part}`
  }

  async function api(path: string, body: Record<string, unknown>): Promise<Response> {
    const driveId = String(body.drive_id ?? '')
    switch (path) {
      case '/adrive/v1.0/user/getDriveInfo':
        return Response.json({
          user_id: 'user-1',
          name: 'Owner',
          default_drive_id: 'backup',
          backup_drive_id: 'backup',
          ...(options.resourceDrive === false ? {} : { resource_drive_id: 'resource' }),
        })
      case '/adrive/v1.0/user/getSpaceInfo':
        return Response.json({ personal_space_info: { used_size: 4_000, total_size: 1_000_000 } })
      case '/adrive/v1.0/openFile/get_by_path': {
        const found = byPath(driveId, String(body.file_path ?? ''))
        if (!found || found === 'root') return failure(404, 'NotFound.File')
        return Response.json(item(found))
      }
      case '/adrive/v1.0/openFile/list': {
        const all = children(String(body.parent_file_id), driveId).filter(
          (entry) => !body.type || body.type === 'all' || entry.type === body.type,
        )
        const start = body.marker ? Number(body.marker) : 0
        const limit = Number(body.limit ?? 50)
        if (limit > 100) return failure(400, 'InvalidParameter.Limit')
        const page = all.slice(start, start + limit)
        return Response.json({
          items: page.map(item),
          next_marker: start + limit < all.length ? String(start + limit) : '',
        })
      }
      case '/adrive/v1.0/openFile/create': {
        const parentId = String(body.parent_file_id)
        const name = String(body.name)
        if (body.type === 'folder') {
          const existing = children(parentId, driveId).find((entry) => entry.name === name)
          if (existing && body.check_name_mode === 'refuse') return Response.json({ ...item(existing), exist: true })
          return Response.json(item(add(driveId, parentId, name, 'folder')))
        }
        const entry = add(driveId, parentId, name, 'file', Number(body.size))
        entry.complete = false
        entry.uploadId = `upload-${entry.id}`
        const parts = (body.part_info_list as { part_number: number }[]) ?? [{ part_number: 1 }]
        entry.partCount = parts.length
        return Response.json({
          ...item(entry),
          upload_id: entry.uploadId,
          rapid_upload: false,
          part_info_list: parts.map(({ part_number }) => ({ part_number, upload_url: uploadUrl(entry, part_number) })),
        })
      }
      case '/adrive/v1.0/openFile/getUploadUrl': {
        const entry = entries.get(String(body.file_id))
        if (!entry || entry.uploadId !== body.upload_id) return failure(404, 'NotFound.UploadId')
        const parts = body.part_info_list as { part_number: number }[]
        if (parts.some(({ part_number }) => part_number > entry.partCount)) return failure(400, 'InvalidParameter')
        return Response.json({
          part_info_list: parts.map(({ part_number }) => ({ part_number, upload_url: uploadUrl(entry, part_number) })),
        })
      }
      case '/adrive/v1.0/openFile/complete': {
        const entry = entries.get(String(body.file_id))
        if (!entry || entry.uploadId !== body.upload_id) return failure(404, 'NotFound.UploadId')
        if (entry.parts.size !== entry.partCount) return failure(400, 'PartNotEnough')
        entry.complete = true
        return Response.json(item(entry))
      }
      case '/adrive/v1.0/openFile/recyclebin/trash':
      case '/adrive/v1.0/openFile/delete': {
        const entry = entries.get(String(body.file_id))
        if (!entry) return failure(404, 'NotFound.FileId')
        entry.trashed = true
        return Response.json({ drive_id: driveId, file_id: entry.id })
      }
      case '/adrive/v1.0/openFile/getDownloadUrl': {
        const entry = entries.get(String(body.file_id))
        if (entry?.type !== 'file') return failure(404, 'NotFound.FileId')
        return Response.json({
          url: `https://download.fake-alipan.test/${encodeURIComponent(entry.id)}?expires=${body.expire_sec}`,
          method: 'GET',
        })
      }
      default:
        return failure(404, 'NotFound')
    }
  }

  return {
    calls,
    spentRefreshTokens,
    entries,
    add,
    file(driveId: string, path: string) {
      const found = byPath(driveId, path)
      return found === 'root' ? null : found
    },
    revokeAll() {
      refreshTokens.clear()
      accessTokens.clear()
    },
    approve(authorizationUrl: string): string {
      const url = new URL(authorizationUrl)
      if (url.origin !== ALIYUNDRIVE_ORIGIN || url.pathname !== '/oauth/authorize')
        throw new Error('Not an Aliyun Drive authorization URL.')
      if (url.searchParams.get('client_id') !== ALIYUNDRIVE_CLIENT.clientId) throw new Error('Unknown client.')
      const code = `alipan-code-${codes.size + 1}`
      codes.add(code)
      const callback = new URL(url.searchParams.get('redirect_uri') ?? '')
      callback.searchParams.set('code', code)
      callback.searchParams.set('state', url.searchParams.get('state') ?? '')
      return `${callback.pathname}${callback.search}`
    },
    async handle(request: Request): Promise<Response | undefined> {
      const url = new URL(request.url)
      if (url.origin === 'https://upload.fake-alipan.test' && request.method === 'PUT') {
        const [id, uploadId, part] = url.pathname.split('/').filter(Boolean).map(decodeURIComponent)
        const entry = entries.get(id ?? '')
        if (!entry || entry.uploadId !== uploadId) return failure(404, 'NoSuchUpload')
        if (request.headers.get('Content-Type')) return failure(403, 'SignatureDoesNotMatch')
        if (Number(part) !== entry.parts.size + 1) return failure(409, 'PartNotSequential')
        entry.parts.set(Number(part), await request.text())
        return new Response(null, { status: 200 })
      }
      if (url.origin === 'https://download.fake-alipan.test') {
        if (request.method !== 'GET' || request.headers.get('Referer'))
          return new Response('Forbidden', { status: 403 })
        const entry = entries.get(decodeURIComponent(url.pathname.slice(1)))
        const body = entry ? [...entry.parts.values()].join('') || 'stored-bytes' : ''
        return new Response(body, { status: 200, headers: { 'Content-Type': 'video/x-matroska' } })
      }
      if (url.origin !== ALIYUNDRIVE_ORIGIN) return undefined
      calls.push(url.pathname)
      if (url.pathname === '/oauth/access_token' && request.method === 'POST') {
        const body = (await request.json()) as Record<string, string>
        if (body.client_id !== ALIYUNDRIVE_CLIENT.clientId || body.client_secret !== ALIYUNDRIVE_CLIENT.clientSecret)
          return failure(401, 'InvalidClientSecret')
        if (body.grant_type === 'authorization_code') {
          if (!codes.delete(body.code ?? '')) return failure(400, 'InvalidCode')
          return issue()
        }
        if (body.grant_type === 'refresh_token') {
          if (!refreshTokens.delete(body.refresh_token ?? '')) return failure(400, 'RefreshTokenInvalid')
          spentRefreshTokens.push(body.refresh_token ?? '')
          return issue(options.renewedAccessTokenSeconds)
        }
        return failure(400, 'InvalidGrantType')
      }
      const header = request.headers.get('Authorization') ?? ''
      if (!accessTokens.has(header.replace(/^Bearer /u, ''))) return failure(401, 'AccessTokenInvalid')
      if (url.pathname === '/oauth/users/info') return Response.json({ id: 'user-1', name: 'Owner' })
      const text = await request.text()
      return api(url.pathname, text ? (JSON.parse(text) as Record<string, unknown>) : {})
    },
  }
}
