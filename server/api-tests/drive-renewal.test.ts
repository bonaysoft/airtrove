import { env } from 'cloudflare:test'
import { decryptConnectorPayload } from '@server/modules/platform'
import { afterEach, expect, it, vi } from 'vitest'
import { apiFetch, createAuthedUser } from './storage-node'

afterEach(() => vi.unstubAllGlobals())

function signal() {
  let resolve!: () => void
  const promise = new Promise<void>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

for (const kind of ['baidu', '115'] as const) {
  it(`[spec: cloud-drives/accounts] ${kind} keeps the new account when an old refresh finishes late`, async () => {
    const { cookie } = await createAuthedUser('renew', 'admin')
    const post = (path: string, body: unknown) =>
      apiFetch(`/api${path}`, { cookie, method: 'POST', body: JSON.stringify(body) })
    const started = signal()
    const release = signal()
    const refreshes: string[] = []
    let account = 'Old'
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init)
      const url = new URL(request.url)
      if (url.hostname === 'pan.baidu.com') {
        const name = url.searchParams.get('access_token')
        return Response.json({
          errno: 0,
          list: [{ fs_id: 1, server_filename: name, path: `/${name}`, isdir: 1, size: 0 }],
        })
      }
      if (url.pathname === '/open/ufile/files') {
        const name = request.headers.get('authorization')?.split(' ')[1]
        return Response.json({ state: true, count: 1, data: [{ fid: '1', fn: name, fc: 0 }] })
      }
      const reply = (data: unknown) => Response.json(kind === '115' ? { state: 1, data } : data)
      if (url.pathname.endsWith('/device/code'))
        return reply({
          device_code: account,
          user_code: 'user',
          verification_url: 'https://openapi.baidu.com/device',
          expires_in: 600,
        })
      if (url.pathname.endsWith('/authDeviceCode'))
        return reply({ uid: account, time: 12, qrcode: 'qr', sign: 'signed' })
      if (url.hostname === 'qrcodeapi.115.com') return reply({ status: 2 })
      const form = await request.formData()
      const token = form.get('refresh_token')
      if (token) {
        refreshes.push(String(token))
        if (token === 'Old') {
          started.resolve()
          await release.promise
        }
      }
      const owner = token ?? form.get(kind === '115' ? 'uid' : 'code')
      return reply({ access_token: owner, refresh_token: token ? `${owner}-next` : owner, expires_in: 7200 })
    })
    async function approve() {
      const begin = await post('/drive-authorizations', { kind, clientId: 'app', clientSecret: 'private-secret' })
      const { scan } = await begin.json<{ scan: string }>()
      const check = await post('/drive-authorization-checks', { scan })
      const { authorization } = await check.json<{ authorization: string }>()
      expect(authorization).toBeTruthy()
      return { authorization }
    }
    const created = await post('/storages', { kind, name: 'Library', credentials: await approve() })
    const { id } = await created.json<{ id: string }>()
    async function stored() {
      const sealed = await env.DB.prepare('SELECT credentials_encrypted FROM storages WHERE id = ?')
        .bind(id)
        .first<string>('credentials_encrypted')
      return decryptConnectorPayload(env.connectorCredentialsSecret, sealed!)
    }
    account = 'New'
    const credentials = await approve()
    const path = `/api/storages/${id}`
    const health = apiFetch(`${path}/health`, { cookie })
    await started.promise
    try {
      const updated = await apiFetch(path, {
        cookie,
        method: 'PATCH',
        headers: { 'If-Match': created.headers.get('etag')!, 'Content-Type': 'application/merge-patch+json' },
        body: JSON.stringify({ credentials }),
      })
      expect(updated.status, await updated.clone().text()).toBe(200)
      expect(await stored()).toMatchObject({ refreshToken: 'New' })
    } finally {
      release.resolve()
    }
    expect(await (await health).json()).toMatchObject({ status: 'unknown' })
    expect(await stored()).toMatchObject({ refreshToken: 'New' })
    for (let i = 0; i < 2; i++) {
      const listing = await post('/storage-folder-listings', { kind, storageId: id, parent: '' })
      expect(await listing.json()).toMatchObject({ items: [{ name: 'New' }] })
    }
    expect(await stored()).toMatchObject({ refreshToken: 'New-next' })
    expect(refreshes).toEqual(['Old', 'New'])
  })
}
