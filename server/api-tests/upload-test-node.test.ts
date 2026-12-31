import { env } from 'cloudflare:test'
import { createDeps } from '@server/composition'
import { ALIYUNDRIVE_RELAY, createFakeAliyunDrive } from '@server/test-support/fake-aliyundrive'
import { expect, it, vi } from 'vitest'
import { connectNode } from './node-session'
import { seedProLicense } from './pro-license'
import { apiFetch, createAuthedUser, nextWsMessage } from './storage-node'

it('sends a test only to a capable node and matches the answer to that channel', async () => {
  await seedProLicense()
  const { cookie } = await createAuthedUser('upload-test', 'admin')
  const created = await apiFetch('/api/downloaders', {
    method: 'POST',
    cookie,
    body: JSON.stringify({ description: 'Upload test', kind: 'agent', credentials: {}, options: {}, enabled: true }),
  })
  const { id } = (await created.json()) as { id: string }
  const hub = createDeps(env).downloaderHub
  const input = { seed: '01'.repeat(32), size: 1024, url: 'https://app.test/api/upload-test-parts/id', headers: {} }
  const measure = () => hub?.testUpload?.(id, input)
  await expect(measure()).rejects.toThrow('offline')
  const ws = (await connectNode(apiFetch, cookie, id)).webSocket!
  ws.accept()
  try {
    const hello = async (capabilities: string[]) => {
      const welcome = nextWsMessage(ws)
      ws.send(JSON.stringify({ type: 'worker.hello', protocolVersion: 2, capabilities }))
      expect(JSON.parse(await welcome).type).toBe('hub.welcome')
    }
    await hello([])
    expect((await hub?.getStatus(id))?.supportsUploadTest).toBe(false)
    await expect(measure()).rejects.toThrow('unsupported')
    await hello(['upload_test'])
    expect((await hub?.getStatus(id))?.supportsUploadTest).toBe(true)
    const next = nextWsMessage(ws)
    const measured = measure()
    const request = JSON.parse(await next)
    expect(request).toMatchObject({ method: 'airtrove.testUpload', params: [input] })
    const result = { elapsedMs: 2100, colo: 'HKG' }
    ws.send(JSON.stringify({ jsonrpc: '2.0', id: request.id, result }))
    await expect(measured).resolves.toEqual(result)
    const again = nextWsMessage(ws)
    const timeout = measure()
    ws.send(
      JSON.stringify({ jsonrpc: '2.0', id: JSON.parse(await again).id, error: { code: -32001, message: 'timeout' } }),
    )
    await expect(timeout).rejects.toThrow('timeout')
  } finally {
    ws.close()
  }
})

it('only admins can measure a drive and the node can spend the test grant without a user cookie', async () => {
  await seedProLicense()
  const { cookie } = await createAuthedUser('probe-admin', 'admin')
  const member = await createAuthedUser('probe-user', 'user')
  try {
    const alipan = createFakeAliyunDrive()
    alipan.add('resource', 'root', 'Media', 'folder')
    let deleted = false
    const originalFetch = globalThis.fetch
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = input instanceof Request ? input : new Request(input, init)
      if (request.url.endsWith('/openFile/delete')) deleted = true
      const handled = await alipan.handle(request)
      if (handled) return handled
      return originalFetch(input, init)
    })

    const start = await apiFetch('/api/aliyundrive-scans', {
      method: 'POST',
      cookie,
      body: JSON.stringify({ relay: ALIYUNDRIVE_RELAY }),
    })
    const { scan } = (await start.json()) as { scan: string }
    alipan.scan('sid-1', 'LoginSuccess')
    const confirmed = await apiFetch('/api/aliyundrive-scan-checks', {
      method: 'POST',
      cookie,
      body: JSON.stringify({ scan }),
    })
    const { authorization } = (await confirmed.json()) as { authorization: string }
    const created = await apiFetch('/api/storages', {
      method: 'POST',
      cookie,
      body: JSON.stringify({
        name: '阿里云盘',
        kind: 'aliyundrive',
        bucket: 'resource',
        prefix: 'Media',
        credentials: { authorization },
      }),
    })
    expect(created.status, await created.clone().text()).toBe(201)
    const storage = (await created.json()) as { id: string }

    const dlCreateRes = await apiFetch('/api/downloaders', {
      method: 'POST',
      cookie,
      body: JSON.stringify({ description: 'Agent', kind: 'agent', credentials: {}, options: {}, enabled: true }),
    })
    const downloader = (await dlCreateRes.json()) as { id: string }
    const ws = (await connectNode(apiFetch, cookie, downloader.id)).webSocket!
    ws.accept()

    try {
      const welcome = nextWsMessage(ws)
      ws.send(JSON.stringify({ type: 'worker.hello', protocolVersion: 2, capabilities: ['upload_test'] }))
      await welcome
      const measure = (cookie: string) =>
        apiFetch(`/api/storages/${storage.id}/upload-tests`, {
          method: 'POST',
          cookie,
          body: JSON.stringify({ downloaderId: downloader.id, route: 'airtrove' }),
        })
      expect((await measure(member.cookie)).status).toBe(403)
      const next = nextWsMessage(ws)
      const done = Promise.resolve(measure(cookie))
      const rpc = JSON.parse(
        await Promise.race([
          next,
          done.then((r) => {
            throw Error(`No test request reached the node (HTTP ${r.status})`)
          }),
        ]),
      )
      const [part] = rpc.params
      const url = new URL(part.url)
      expect(url.origin).toBe('https://app.test')
      const result = await apiFetch(url.pathname, {
        method: 'PUT',
        headers: { ...part.headers, 'content-length': String(part.size), 'content-type': 'application/octet-stream' },
        body: new Uint8Array(part.size),
      })
      expect(result.status, await result.text()).toBe(204)
      ws.send(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: { elapsedMs: 3200, colo: 'YYZ' } }))
      expect(await (await done).json()).toEqual({ sizeBytes: 4194304, elapsedMs: 3200, colo: 'YYZ' })
      expect(deleted).toBe(true)
    } finally {
      ws.close()
    }
  } finally {
    vi.unstubAllGlobals()
  }
})
