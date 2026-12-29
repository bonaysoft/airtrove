import { encryptConnectorPayload } from '@server/modules/platform/domain/connector-credentials'
import { createSecretSealer } from '@server/modules/platform/usecases/secret-sealer'
import { describe, expect, it, vi } from 'vitest'
import { createStoredFileAccessCache } from '../gateways/stored-file-access-cache'
import { createStoredFileProxy } from '../gateways/stored-file-proxy'
import type { StorageDeps, StorageOptions, StoredFileProxy, StoredFileRequest } from '../ports'
import {
  type HlsLink,
  openArchivedFile,
  openArchivedFilePart,
  openStoredFile,
  STORED_FILE_ACCESS_TTL_SECONDS,
} from './stored-files'

const secret = '0123456789abcdef0123456789abcdef'
const cookie = '__pus=account-secret'
const link: HlsLink = (path) => `/api/media-files/film/stream/hls/${path.join('.')}`
const master = [
  '#EXTM3U',
  '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aac",NAME="Original",URI="audio/index.m3u8?sign=SIGN"',
  '#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=854x480,AUDIO="aac"',
  'low/index.m3u8?sign=SIGN',
].join('\n')
const media = [
  '#EXTM3U',
  '#EXT-X-TARGETDURATION:6',
  '#EXT-X-KEY:METHOD=AES-128,URI="https://keys.example.test/key?sign=SIGN"',
  '#EXT-X-MAP:URI="init.mp4?sign=SIGN"',
  '#EXTINF:6.0,',
  'seg-0.ts?sign=SIGN',
  '#EXTINF:6.0,',
  'https://video.pds.quark.cn/film/low/seg-1.ts?sign=SIGN',
  '#EXT-X-ENDLIST',
].join('\n')

async function harness(offer: (resolution: number) => StoredFileRequest) {
  const calls: Request[] = []
  let now = 1_000_000
  let resolutions = 0
  const live = new Set<string>()
  const proxy: StoredFileProxy = createStoredFileProxy(async (input, init) => {
    const request = new Request(input, init)
    calls.push(request)
    const url = new URL(request.url)
    const sign = url.searchParams.get('sign') ?? ''
    if (!live.has(sign)) return new Response('expired', { status: 403 })
    if (url.pathname.endsWith('/master.m3u8')) return new Response(master.replaceAll('SIGN', sign))
    if (url.pathname.endsWith('.m3u8')) return new Response(media.replaceAll('SIGN', sign))
    return new Response(`bytes of ${url.pathname}`, { status: request.headers.has('Range') ? 206 : 200 })
  })
  const storage = {
    id: 'quark-1',
    kind: 'quark',
    endpoint: 'https://pan.quark.cn',
    bucket: '',
    region: 'auto',
    prefix: null,
    credentialsEncrypted: await encryptConnectorPayload(secret, { driveSession: cookie }),
    options: {} as StorageOptions,
  }
  const deps = {
    storagesRepo: { getEnabled: async () => storage },
    storageGateways: {
      quark: {
        locateUpload: async (_config: unknown, key: string) => key,
        createDownloadRequest: async () => {
          resolutions++
          live.clear()
          live.add(`v${resolutions}`)
          return offer(resolutions)
        },
      },
    },
    storedFileAccessCache: createStoredFileAccessCache({
      cache: undefined,
      sealer: createSecretSealer(() => secret),
      memory: new Map(),
      now: () => now,
    }),
    storedFileProxy: proxy,
  } as unknown as StorageDeps & { storedFileProxy: StoredFileProxy }
  const input = { storageId: storage.id, objectKey: 'Oppenheimer (2023).mp4', method: 'GET' as const, hls: link }
  return {
    calls,
    deps,
    storage,
    input,
    resolutions: () => resolutions,
    later: (seconds: number) => {
      now += seconds * 1000
    },
  }
}

const hlsOffer = (resolution: number): StoredFileRequest => ({
  url: `https://video.pds.quark.cn/film/master.m3u8?sign=v${resolution}`,
  headers: { Cookie: cookie, Referer: 'https://pan.quark.cn/' },
  getOnly: true,
  hls: { domains: ['quark.cn'] },
})

describe('[spec: cloud-drives/quark-hls-playback] playing a file its drive streams only as HLS', () => {
  it('serves the playlist with every playlist, key and segment pointed at Airtrove', async () => {
    const { deps, input } = await harness(hlsOffer)

    const top = await openArchivedFile(deps, secret, input)
    expect(top).toEqual({
      kind: 'playlist',
      body: [
        '#EXTM3U',
        '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aac",NAME="Original",URI="/api/media-files/film/stream/hls/0"',
        '#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=854x480,AUDIO="aac"',
        '/api/media-files/film/stream/hls/1',
      ].join('\n'),
    })

    const variant = await openArchivedFilePart(deps, secret, { ...input, path: [1] })
    expect(variant.kind).toBe('playlist')
    const body = variant.kind === 'playlist' ? variant.body : ''
    expect(body.split('\n').filter((line) => line.includes('/api/'))).toEqual([
      '#EXT-X-KEY:METHOD=AES-128,URI="/api/media-files/film/stream/hls/1.0"',
      '#EXT-X-MAP:URI="/api/media-files/film/stream/hls/1.1"',
      '/api/media-files/film/stream/hls/1.2',
      '/api/media-files/film/stream/hls/1.3',
    ])
    expect(body).not.toMatch(/quark|sign=|secret/)
  })

  it("fetches a segment with the account's sign-in, and sends it to no other host", async () => {
    const { calls, deps, input } = await harness(hlsOffer)

    const segment = await openArchivedFilePart(deps, secret, { ...input, path: [1, 2], range: 'bytes=0-99' })
    expect(segment.kind).toBe('proxied')
    const response = segment.kind === 'proxied' ? segment.response : new Response()
    expect(response.status).toBe(206)
    expect(await response.text()).toBe('bytes of /film/low/seg-0.ts')
    const fetched = calls.at(-1)
    expect(fetched?.url).toBe('https://video.pds.quark.cn/film/low/seg-0.ts?sign=v1')
    expect(fetched?.headers.get('Cookie')).toBe(cookie)
    expect(fetched?.headers.get('Range')).toBe('bytes=0-99')
    expect(calls.map((call) => new URL(call.url).pathname)).toEqual([
      '/film/master.m3u8',
      '/film/low/index.m3u8',
      '/film/low/seg-0.ts',
    ])

    await openArchivedFilePart(deps, secret, { ...input, path: [1, 0] })
    const key = calls.at(-1)
    expect(key?.url).toBe('https://keys.example.test/key?sign=v1')
    expect(key?.headers.get('Cookie')).toBeNull()

    for (const path of [[7], [1, 9], [1, 2, 0]]) {
      await expect(openArchivedFilePart(deps, secret, { ...input, path })).rejects.toMatchObject({
        reason: 'file-not-found',
      })
    }
  })

  it("asks the drive for a fresh link once Quark's has expired, instead of failing for good", async () => {
    const { deps, input, later, resolutions } = await harness(hlsOffer)
    await openArchivedFilePart(deps, secret, { ...input, path: [1, 3] })
    expect(resolutions()).toBe(1)

    later(STORED_FILE_ACCESS_TTL_SECONDS + 1)
    const segment = await openArchivedFilePart(deps, secret, { ...input, path: [1, 3] })
    expect(resolutions()).toBe(2)
    expect(segment.kind === 'proxied' && segment.response.status).toBe(200)
  })

  it('streams a file its drive offers as MP4 as before, with no parts', async () => {
    const { calls, deps, input } = await harness(() => ({
      url: 'https://video.pds.quark.cn/film/low.mp4?sign=v1',
      headers: { Cookie: cookie },
      getOnly: true,
    }))

    const played = await openArchivedFile(deps, secret, { ...input, range: 'bytes=0-' })
    expect(played.kind === 'proxied' && played.response.status).toBe(206)
    expect(calls.map((call) => call.url)).toEqual(['https://video.pds.quark.cn/film/low.mp4?sign=v1'])
    await expect(openArchivedFilePart(deps, secret, { ...input, path: [0] })).rejects.toMatchObject({
      reason: 'file-not-found',
    })
  })

  it('serves a stalled HLS playlist from a dialed answer with no drive address in it', async () => {
    vi.useFakeTimers()
    try {
      let fetchStarted!: () => void
      const started = new Promise<void>((resolve) => {
        fetchStarted = resolve
      })
      const fetchImpl = vi.fn(() => {
        fetchStarted()
        return new Promise<Response>(() => {})
      }) as unknown as typeof fetch
      const dials: Array<{ name: string; headers: Headers; signal: AbortSignal }> = []
      const dial = vi.fn(async (input: { url: string; headers: Headers; name: string }, signal: AbortSignal) => {
        dials.push({ name: input.name, headers: new Headers(input.headers), signal })
        return new Response(master.replaceAll('SIGN', 'v1'), {
          status: 200,
          headers: { 'content-type': 'application/vnd.apple.mpegurl' },
        })
      })
      const held = await harness(() => ({
        url: 'https://video-play-h-zb.drive.quark.cn/film/master.m3u8?sign=v1',
        headers: { Cookie: cookie, Referer: 'https://pan.quark.cn/' },
        getOnly: true,
        hls: { domains: ['quark.cn'] },
      }))
      const deps = { ...held.deps, storedFileProxy: createStoredFileProxy(fetchImpl, dial) }
      const promise = openArchivedFile(deps, secret, held.input)
      await started
      await vi.advanceTimersByTimeAsync(3000)
      const top = await promise
      expect(top.kind).toBe('playlist')
      const body = top.kind === 'playlist' ? top.body : ''
      expect(body).toContain('/api/media-files/film/stream/hls/0')
      expect(body).toContain('/api/media-files/film/stream/hls/1')
      expect(body).not.toContain('drive.quark.cn')
      expect(body).not.toContain('sign=')
      expect(dials.map((call) => call.name)).toEqual([
        'video-play-h-zb.drive.quark.cn',
        'VIDEO-PLAY-H-ZB.DRIVE.QUARK.CN',
      ])
      expect(dials[0].headers.get('Cookie')).toBe(cookie)
      expect(dials[0].headers.get('Referer')).toBe('https://pan.quark.cn/')
      expect(dials[0].signal.aborted).toBe(false)
      expect(dials[1].signal.aborted).toBe(true)
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('[spec: cloud-drives/playback-line-chosen] playing along the line of the storage', () => {
  const url = 'https://dl.example.test/film.mkv?sign=v1'
  const opened = { storageId: 'quark-1', objectKey: 'film.mkv', located: true }

  it('uses a newly chosen line on the next play, though the link is still cached', async () => {
    const { deps, storage, resolutions } = await harness(() => ({ url, headers: {} }))
    expect(await openStoredFile(deps, secret, opened)).toEqual({ kind: 'proxy', request: { url, headers: {} } })
    storage.options.playbackRoute = 'apac-se'
    expect(await openStoredFile(deps, secret, opened)).toEqual({
      kind: 'proxy',
      request: { url, headers: {}, relay: 'apac-se' },
    })
    storage.options.playbackRoute = 'direct'
    expect(await openStoredFile(deps, secret, opened)).toEqual({ kind: 'redirect', location: url })
    expect(await openStoredFile(deps, secret, { ...opened, route: 'airtrove' })).toEqual({
      kind: 'proxy',
      request: { url, headers: {} },
    })
    expect(resolutions()).toBe(1)
  })

  it.each([
    ['a link that needs the sign-in', { url, headers: { Cookie: cookie } }],
    ['an HLS stream', { url, headers: {}, hls: { domains: [] } }],
  ])('never hands a player %s', async (_name, offer) => {
    const { deps } = await harness(() => offer)
    await expect(openStoredFile(deps, secret, { ...opened, route: 'direct' })).rejects.toMatchObject({
      reason: 'link-unsupported',
    })
  })

  it('reads every part of an HLS stream from the chosen region', async () => {
    const { deps, storage, input } = await harness(hlsOffer)
    storage.options.playbackRoute = 'apac'
    const relays: unknown[] = []
    const proxy = deps.storedFileProxy
    deps.storedFileProxy = {
      fetch: (request, init) => {
        relays.push(request.relay)
        return proxy.fetch({ ...request, relay: undefined }, init)
      },
    }
    await openArchivedFilePart(deps, secret, { ...input, path: [1, 2] })
    expect(relays).toEqual(['apac', 'apac', 'apac'])
  })
})
