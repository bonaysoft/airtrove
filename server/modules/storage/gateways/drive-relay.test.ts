import { DriveRelay } from '@server/durable-objects/drive-relay'
import { afterEach, expect, it, vi } from 'vitest'
import { relayFrom } from './drive-relay'
import { createStoredFileProxy } from './stored-file-proxy'

afterEach(() => vi.unstubAllGlobals())

it('[spec: cloud-drives/playback-line-chosen] reads through the object placed in the chosen region, with the range and sign-in of the read', async () => {
  const reads: Request[] = []
  vi.stubGlobal('fetch', async (request: Request) => {
    reads.push(request)
    return new Response('film', { status: 206, headers: { 'Content-Range': 'bytes 4-7/20' } })
  })
  const placed: unknown[] = []
  const relay = new DriveRelay()
  const namespace = {
    idFromName: (name: string) => name,
    get: (name: string, options: unknown) => {
      placed.push([name, options])
      return { fetch: (request: Request) => relay.fetch(request) }
    },
  } as unknown as DurableObjectNamespace
  const direct = vi.fn()
  const dial = vi.fn()

  const response = await createStoredFileProxy(direct, dial, relayFrom(namespace)).fetch(
    { url: 'https://dl.drive.uc.cn/film', headers: { Cookie: 'session' }, getOnly: true, relay: 'apac-se' },
    { method: 'GET', range: 'bytes=4-7' },
  )

  expect(response.status).toBe(206)
  expect(response.headers.get('Content-Range')).toBe('bytes 4-7/20')
  expect(await response.text()).toBe('film')
  expect(placed).toEqual([['apac-se', { locationHint: 'apac-se' }]])
  expect(reads.map((read) => [read.url, read.headers.get('Range'), read.headers.get('Cookie')])).toEqual([
    ['https://dl.drive.uc.cn/film', 'bytes=4-7', 'session'],
  ])
  expect(direct).not.toHaveBeenCalled()
  expect(dial).not.toHaveBeenCalled()
})
