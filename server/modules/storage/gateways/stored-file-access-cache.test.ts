import { createSecretSealer } from '@server/modules/platform/usecases/secret-sealer'
import { describe, expect, it } from 'vitest'
import type { StoredFileAccess } from '../ports'
import { createStoredFileAccessCache } from './stored-file-access-cache'

const sealer = createSecretSealer(() => '0123456789abcdef0123456789abcdef')
const proxy: StoredFileAccess = {
  kind: 'proxy',
  request: { url: 'https://drive.example.test/f?alt=media', headers: { Authorization: 'Bearer secret-token' } },
}

function workersCache() {
  const stored = new Map<string, string>()
  const cache = {
    async match(url: string) {
      const body = stored.get(url)
      return body === undefined ? undefined : new Response(body)
    },
    async put(url: string, response: Response) {
      stored.set(url, await response.text())
    },
  }
  return { cache: cache as unknown as Cache, stored }
}

describe('stored file access cache', () => {
  it('serves an entry from the isolate, then from the Workers cache in another isolate, until it expires', async () => {
    let clock = 1_000_000
    const now = () => clock
    const { cache, stored } = workersCache()
    const first = createStoredFileAccessCache({ cache, sealer, memory: new Map(), now })
    await first.put('storage-1\u0000a/b.mkv', proxy, 600)
    expect(await first.get('storage-1\u0000a/b.mkv')).toEqual(proxy)

    const [[url, body]] = [...stored]
    expect(url).not.toContain('a/b.mkv')
    expect(body).not.toContain('secret-token')

    const other = createStoredFileAccessCache({ cache, sealer, memory: new Map(), now })
    expect(await other.get('storage-1\u0000a/b.mkv')).toEqual(proxy)
    expect(await other.get('storage-1\u0000c.mkv')).toBeNull()

    clock += 600_000
    expect(await first.get('storage-1\u0000a/b.mkv')).toBeNull()
    expect(
      await createStoredFileAccessCache({ cache, sealer, memory: new Map(), now }).get('storage-1\u0000a/b.mkv'),
    ).toBeNull()
  })

  it('treats a cache that fails, or an entry sealed under another secret, as a miss', async () => {
    const broken = {
      match: async () => {
        throw new Error('cache down')
      },
      put: async () => {
        throw new Error('cache down')
      },
    } as unknown as Cache
    const cache = createStoredFileAccessCache({ cache: broken, sealer, memory: new Map() })
    await cache.put('k', { kind: 'redirect', location: 'https://cdn.test/x' }, 600)
    expect(await cache.get('k')).toEqual({ kind: 'redirect', location: 'https://cdn.test/x' })
    expect(await createStoredFileAccessCache({ cache: broken, sealer, memory: new Map() }).get('k')).toBeNull()

    const shared = workersCache()
    await createStoredFileAccessCache({ cache: shared.cache, sealer, memory: new Map() }).put('k', proxy, 600)
    const rotated = createSecretSealer(() => 'fedcba9876543210fedcba9876543210')
    expect(
      await createStoredFileAccessCache({ cache: shared.cache, sealer: rotated, memory: new Map() }).get('k'),
    ).toBeNull()
  })

  it('keeps only the most recently used entries in the isolate', async () => {
    const memory = new Map()
    const cache = createStoredFileAccessCache({ cache: undefined, sealer, memory })
    for (let index = 0; index < 300; index++) {
      await cache.put(`k${index}`, { kind: 'redirect', location: `https://cdn.test/${index}` }, 600)
    }
    expect(memory.size).toBe(256)
    expect(await cache.get('k0')).toBeNull()
    expect(await cache.get('k299')).toEqual({ kind: 'redirect', location: 'https://cdn.test/299' })
  })

  it('keeps that a proxied link is signed for GET only', async () => {
    const { cache } = workersCache()
    const getOnly: StoredFileAccess = {
      kind: 'proxy',
      request: { url: 'https://download.example.test/f', headers: {}, getOnly: true },
    }
    await createStoredFileAccessCache({ cache, sealer, memory: new Map() }).put('k', getOnly, 600)
    expect(await createStoredFileAccessCache({ cache, sealer, memory: new Map() }).get('k')).toEqual(getOnly)
  })

  it('[spec: cloud-drives/quark-hls-playback] keeps that a link is an HLS playlist, and where its sign-in may go', async () => {
    const { cache } = workersCache()
    const hls: StoredFileAccess = {
      kind: 'hls',
      request: {
        url: 'https://video.pds.quark.cn/film/media.m3u8',
        headers: { Cookie: '__pus=secret' },
        getOnly: true,
        hls: { domains: ['quark.cn'] },
      },
    }
    await createStoredFileAccessCache({ cache, sealer, memory: new Map() }).put('k', hls, 600)
    expect(await createStoredFileAccessCache({ cache, sealer, memory: new Map() }).get('k')).toEqual(hls)
  })
})
