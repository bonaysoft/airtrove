import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createStoredFileProxy } from './stored-file-proxy'

describe('stored file proxy', () => {
  it('passes the range on with the authorization and returns the storage answer', async () => {
    const fetchMock = vi.fn(
      async (_input: RequestInfo | URL, _init?: RequestInit) =>
        new Response('abcd', {
          status: 206,
          headers: { 'Content-Range': 'bytes 0-3/10', 'Content-Type': 'video/mp4', 'Set-Cookie': 'x=1' },
        }),
    )
    const proxy = createStoredFileProxy(fetchMock as unknown as typeof fetch)
    const response = await proxy.fetch(
      { url: 'https://drive.example.test/f?alt=media', headers: { Authorization: 'Bearer t' } },
      { method: 'GET', range: 'bytes=0-3' },
    )
    expect(response.status).toBe(206)
    expect(await response.text()).toBe('abcd')
    expect(response.headers.get('content-range')).toBe('bytes 0-3/10')
    expect(response.headers.get('set-cookie')).toBeNull()
    const sent = new Headers(fetchMock.mock.calls[0][1]?.headers)
    expect(sent.get('Authorization')).toBe('Bearer t')
    expect(sent.get('Range')).toBe('bytes=0-3')
  })

  it('answers a HEAD request without a body and sends no range when the player asked for none', async () => {
    const fetchMock = vi.fn(async () => new Response('ignored', { headers: { 'Content-Length': '10' } }))
    const proxy = createStoredFileProxy(fetchMock as unknown as typeof fetch)
    const response = await proxy.fetch({ url: 'https://drive.example.test/f', headers: {} }, { method: 'HEAD' })
    expect(response.body).toBeNull()
    expect(response.headers.get('content-length')).toBe('10')
    expect(new Headers((fetchMock.mock.calls[0] as unknown[])[1] as RequestInit['headers']).has('Range')).toBe(false)
  })

  it('keeps the storage ETag strong by forbidding transforms only when it forwards one', async () => {
    const proxy = createStoredFileProxy(
      (async () =>
        new Response('x', { headers: { ETag: '"v1"', 'Cache-Control': 'public' } })) as unknown as typeof fetch,
    )
    const tagged = await proxy.fetch({ url: 'https://drive.example.test/f', headers: {} }, { method: 'GET' })
    expect(tagged.headers.get('etag')).toBe('"v1"')
    expect(tagged.headers.get('cache-control')).toBe('no-transform')

    const untagged = await createStoredFileProxy((async () => new Response('x')) as unknown as typeof fetch).fetch(
      { url: 'https://drive.example.test/f', headers: {} },
      { method: 'GET' },
    )
    expect(untagged.headers.has('cache-control')).toBe(false)
  })

  it('answers a HEAD from a GET when the link is signed for GET only', async () => {
    let cancelled = false
    const fetchMock = vi.fn(
      async () =>
        new Response(
          new ReadableStream({
            cancel() {
              cancelled = true
            },
          }),
          { headers: { 'Content-Length': '10' } },
        ),
    )
    const proxy = createStoredFileProxy(fetchMock as unknown as typeof fetch)
    const response = await proxy.fetch(
      { url: 'https://download.example.test/f', headers: {}, getOnly: true },
      { method: 'HEAD' },
    )
    expect((fetchMock.mock.calls[0] as unknown[])[1]).toMatchObject({ method: 'GET' })
    expect(response.body).toBeNull()
    expect(response.headers.get('content-length')).toBe('10')
    expect(cancelled).toBe(true)
  })
})

it('does not follow a storage redirect or return its location or body to a player', async () => {
  const fetchMock = vi.fn(
    async () => new Response('private', { status: 302, headers: { Location: 'https://other.test/' } }),
  )
  const result = await createStoredFileProxy(fetchMock).fetch(
    { url: 'https://drive.test/video', headers: { Cookie: 'session=sensitive' } },
    { method: 'GET' },
  )
  expect(fetchMock).toHaveBeenCalledExactlyOnceWith(
    'https://drive.test/video',
    expect.objectContaining({ redirect: 'manual' }),
  )
  expect(result.status).toBe(502)
  expect(result.headers.has('location')).toBe(false)
  expect(await result.text()).toBe('')
})

it.each([
  300, 302, 304, 399, 400,
])('keeps credentials on the original host and safely handles HTTP %i', async (status) => {
  const cancel = vi.fn()
  const fetchMock = vi.fn(
    async () => new Response(status === 304 || status === 302 ? null : new ReadableStream({ cancel }), { status }),
  )
  const response = await createStoredFileProxy(fetchMock).fetch(
    { url: 'https://drive.test/file', headers: { Authorization: 'Bearer secret' } },
    { method: 'GET' },
  )
  const blocked = status === 300 || status === 302 || status === 399
  expect(fetchMock).toHaveBeenCalledWith('https://drive.test/file', expect.objectContaining({ redirect: 'manual' }))
  expect(response.status).toBe(blocked ? 502 : status)
  expect(cancel).toHaveBeenCalledTimes(blocked && status !== 302 ? 1 : 0)
  await response.body?.cancel()
})

it('preserves CDN redirects for storage links that carry no additional credentials', async () => {
  const fetchMock = vi.fn(async () => new Response('ok'))
  await createStoredFileProxy(fetchMock).fetch(
    { url: 'https://drive.test/video', headers: {} },
    { method: 'GET', range: 'bytes=0-10' },
  )
  expect(fetchMock).toHaveBeenCalledWith('https://drive.test/video', expect.objectContaining({ redirect: 'follow' }))
})

type DialCall = { url: string; headers: Headers; name: string; signal: AbortSignal }

function recordingDial(respond: (call: DialCall, index: number) => Promise<Response>) {
  const calls: DialCall[] = []
  const dial = vi.fn((input: { url: string; headers: Headers; name: string }, signal: AbortSignal) => {
    const call = { url: input.url, headers: new Headers(input.headers), name: input.name, signal }
    calls.push(call)
    return respond(call, calls.length - 1)
  })
  return { dial, calls }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

const cdnUrl = 'https://video-play-h-zb.drive.uc.cn/qv/film/media.m3u8?auth_key=one'
const cdnHeaders = { Cookie: 'session=secret', Referer: 'https://pan.quark.cn/' }

describe('[spec: cloud-drives/stalled-connection-retried]', () => {
  const warnings: string[] = []

  beforeEach(() => {
    warnings.length = 0
    vi.spyOn(console, 'warn').mockImplementation((message?: unknown) => {
      warnings.push(String(message))
    })
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('returns a dialed 206 when the fetch never answers, after two dials at 3 s', async () => {
    vi.useFakeTimers()
    let fetchSignal: AbortSignal | undefined
    const fetchMock = vi.fn((_url: RequestInfo | URL, init?: RequestInit) => {
      fetchSignal = init?.signal ?? undefined
      return new Promise<Response>(() => {})
    })
    const { dial, calls } = recordingDial((call) =>
      call.name === 'VIDEO-PLAY-H-ZB.DRIVE.UC.CN'
        ? Promise.resolve(
            new Response('body', {
              status: 206,
              headers: { 'content-range': 'bytes 0-3/10', 'content-type': 'video/mp4' },
            }),
          )
        : new Promise<Response>(() => {}),
    )
    const proxy = createStoredFileProxy(fetchMock as unknown as typeof fetch, dial as never)
    const promise = proxy.fetch({ url: cdnUrl, headers: cdnHeaders }, { method: 'GET', range: 'bytes=0-1023' })
    await vi.advanceTimersByTimeAsync(2999)
    expect(dial).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(dial).toHaveBeenCalledTimes(2)
    expect(calls.map((call) => call.name)).toEqual(['video-play-h-zb.drive.uc.cn', 'VIDEO-PLAY-H-ZB.DRIVE.UC.CN'])
    for (const call of calls) {
      expect(call.headers.get('Cookie')).toBe('session=secret')
      expect(call.headers.get('Referer')).toBe('https://pan.quark.cn/')
      expect(call.headers.get('Range')).toBe('bytes=0-1023')
    }
    const response = await promise
    expect(response.status).toBe(206)
    expect(response.headers.get('content-range')).toBe('bytes 0-3/10')
    expect(response.headers.get('content-type')).toBe('video/mp4')
    expect(await response.text()).toBe('body')
    expect(fetchSignal?.aborted).toBe(true)
    expect(calls[0].signal.aborted).toBe(true)
    expect(calls[1].signal.aborted).toBe(false)
  })

  it('starts dialing at 1 s when the fetch answers 522 or 530 or rejects, and never passes the failure on', async () => {
    const cases = [
      {
        label: '522',
        cancel: vi.fn(),
        status: 522,
      },
      {
        label: '530',
        cancel: vi.fn(),
        status: 530,
      },
      {
        label: 'reject',
        cancel: vi.fn(),
        status: null,
      },
    ]
    for (const testCase of cases) {
      vi.useFakeTimers()
      try {
        const failure = deferred<Response>()
        setTimeout(() => {
          if (testCase.status === null) {
            failure.reject(new Error('fetch failed'))
          } else {
            failure.resolve(
              new Response(
                new ReadableStream({
                  cancel: testCase.cancel,
                }),
                { status: testCase.status },
              ),
            )
          }
        }, 1000)
        const fetchMock = vi.fn(() => failure.promise)
        const { dial } = recordingDial((call) =>
          call.name === 'VIDEO-PLAY-H-ZB.DRIVE.UC.CN'
            ? Promise.resolve(new Response('ok', { status: 200 }))
            : new Promise<Response>(() => {}),
        )
        const proxy = createStoredFileProxy(fetchMock as unknown as typeof fetch, dial as never)
        const promise = proxy.fetch({ url: cdnUrl, headers: cdnHeaders }, { method: 'GET' })
        await vi.advanceTimersByTimeAsync(1000)
        expect(dial).toHaveBeenCalledTimes(2)
        await vi.advanceTimersByTimeAsync(2000)
        expect(dial).toHaveBeenCalledTimes(2)
        const response = await promise
        expect(response.status).toBe(200)
        expect(await response.text()).toBe('ok')
        expect(testCase.cancel).toHaveBeenCalledTimes(testCase.status === null ? 0 : 1)
      } finally {
        vi.useRealTimers()
      }
    }
  })

  it('uses a slow fetch answer while both dials are still open and aborts the dials', async () => {
    vi.useFakeTimers()
    let fetchSignal: AbortSignal | undefined
    const fetchDeferred = deferred<Response>()
    const fetchMock = vi.fn((_url: RequestInfo | URL, init?: RequestInit) => {
      fetchSignal = init?.signal ?? undefined
      return fetchDeferred.promise
    })
    const { dial, calls } = recordingDial(() => new Promise<Response>(() => {}))
    const proxy = createStoredFileProxy(fetchMock as unknown as typeof fetch, dial as never)
    const promise = proxy.fetch({ url: cdnUrl, headers: cdnHeaders }, { method: 'GET' })
    await vi.advanceTimersByTimeAsync(3000)
    expect(dial).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(1000)
    fetchDeferred.resolve(new Response('slow', { status: 200 }))
    const response = await promise
    expect(response.status).toBe(200)
    expect(await response.text()).toBe('slow')
    expect(fetchSignal?.aborted).toBe(false)
    expect(calls[0].signal.aborted).toBe(true)
    expect(calls[1].signal.aborted).toBe(true)
  })

  it('never dials when the fetch answers within 3 s', async () => {
    vi.useFakeTimers()
    const fetchDeferred = deferred<Response>()
    const fetchMock = vi.fn(() => fetchDeferred.promise)
    const { dial } = recordingDial(() => new Promise<Response>(() => {}))
    const proxy = createStoredFileProxy(fetchMock as unknown as typeof fetch, dial as never)
    const promise = proxy.fetch({ url: cdnUrl, headers: cdnHeaders }, { method: 'GET' })
    await vi.advanceTimersByTimeAsync(2000)
    fetchDeferred.resolve(new Response('fast', { status: 200 }))
    const response = await promise
    expect(response.status).toBe(200)
    expect(await response.text()).toBe('fast')
    await vi.advanceTimersByTimeAsync(20000)
    expect(dial).not.toHaveBeenCalled()
  })

  it('redials every 3 s until 15 s and answers 504 with no body, aborting every signal', async () => {
    vi.useFakeTimers()
    let fetchSignal: AbortSignal | undefined
    const fetchMock = vi.fn((_url: RequestInfo | URL, init?: RequestInit) => {
      fetchSignal = init?.signal ?? undefined
      return new Promise<Response>(() => {})
    })
    const { dial, calls } = recordingDial(() => new Promise<Response>(() => {}))
    const proxy = createStoredFileProxy(fetchMock as unknown as typeof fetch, dial as never)
    const promise = proxy.fetch({ url: cdnUrl, headers: cdnHeaders }, { method: 'GET' })
    await vi.advanceTimersByTimeAsync(3000)
    expect(dial).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(3000)
    expect(dial).toHaveBeenCalledTimes(4)
    expect(calls[0].signal.aborted).toBe(true)
    expect(calls[1].signal.aborted).toBe(true)
    expect(calls[2].signal.aborted).toBe(false)
    await vi.advanceTimersByTimeAsync(3000)
    expect(dial).toHaveBeenCalledTimes(6)
    expect(calls[2].signal.aborted).toBe(true)
    expect(calls[3].signal.aborted).toBe(true)
    expect(calls[4].signal.aborted).toBe(false)
    await vi.advanceTimersByTimeAsync(3000)
    expect(dial).toHaveBeenCalledTimes(8)
    expect(calls[4].signal.aborted).toBe(true)
    expect(calls[5].signal.aborted).toBe(true)
    expect(calls[6].signal.aborted).toBe(false)
    await vi.advanceTimersByTimeAsync(3000)
    expect(dial).toHaveBeenCalledTimes(8)
    const response = await promise
    expect(response.status).toBe(504)
    expect(response.body).toBeNull()
    expect(fetchSignal?.aborted).toBe(true)
    for (const call of calls) expect(call.signal.aborted).toBe(true)
  })

  it('returns a dial from the next round when both dials of a round fail', async () => {
    vi.useFakeTimers()
    const fetchMock = vi.fn(() => new Promise<Response>(() => {}))
    const { dial, calls } = recordingDial((_call, index) => {
      if (index < 2) return Promise.reject(new Error('dial failed'))
      if (index === 2) return Promise.resolve(new Response('second round', { status: 200 }))
      return new Promise<Response>(() => {})
    })
    const proxy = createStoredFileProxy(fetchMock as unknown as typeof fetch, dial as never)
    const promise = proxy.fetch({ url: cdnUrl, headers: cdnHeaders }, { method: 'GET' })
    await vi.advanceTimersByTimeAsync(3000)
    expect(dial).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(3000)
    expect(dial).toHaveBeenCalledTimes(4)
    const response = await promise
    expect(response.status).toBe(200)
    expect(await response.text()).toBe('second round')
    expect(calls[0].signal.aborted).toBe(true)
    expect(calls[1].signal.aborted).toBe(true)
    expect(calls[2].signal.aborted).toBe(false)
    expect(calls[3].signal.aborted).toBe(true)
  })

  it('passes on a dial 403 and turns a dial 302 into 502 without its location', async () => {
    vi.useFakeTimers()
    const run = async (dialResponse: () => Response) => {
      const fetchMock = vi.fn(() => new Promise<Response>(() => {}))
      const { dial } = recordingDial((call) =>
        call.name === 'VIDEO-PLAY-H-ZB.DRIVE.UC.CN' ? Promise.resolve(dialResponse()) : new Promise<Response>(() => {}),
      )
      const proxy = createStoredFileProxy(fetchMock as unknown as typeof fetch, dial as never)
      const promise = proxy.fetch({ url: cdnUrl, headers: cdnHeaders }, { method: 'GET' })
      await vi.advanceTimersByTimeAsync(3000)
      return promise
    }
    const forbidden = await run(() => new Response('denied', { status: 403 }))
    expect(forbidden.status).toBe(403)
    expect(await forbidden.text()).toBe('denied')
    const cancel = vi.fn()
    const redirected = await run(
      () =>
        new Response(
          new ReadableStream({
            cancel,
          }),
          { status: 302, headers: { Location: 'https://other.test/' } },
        ),
    )
    expect(redirected.status).toBe(502)
    expect(redirected.headers.has('location')).toBe(false)
    expect(await redirected.text()).toBe('')
    expect(cancel).toHaveBeenCalledTimes(1)
  })

  it('answers a HEAD from a dialed GET without a body and cancels the dialed body', async () => {
    vi.useFakeTimers()
    const cancel = vi.fn()
    const fetchMock = vi.fn(() => new Promise<Response>(() => {}))
    const { dial } = recordingDial((call) =>
      call.name === 'VIDEO-PLAY-H-ZB.DRIVE.UC.CN'
        ? Promise.resolve(
            new Response(
              new ReadableStream({
                cancel,
              }),
              { status: 200, headers: { 'Content-Length': '10', 'Content-Type': 'video/mp4' } },
            ),
          )
        : new Promise<Response>(() => {}),
    )
    const proxy = createStoredFileProxy(fetchMock as unknown as typeof fetch, dial as never)
    const promise = proxy.fetch({ url: cdnUrl, headers: cdnHeaders, getOnly: true }, { method: 'HEAD' })
    await vi.advanceTimersByTimeAsync(3000)
    const response = await promise
    expect(fetchMock).toHaveBeenCalledWith(cdnUrl, expect.objectContaining({ method: 'GET' }))
    expect(response.body).toBeNull()
    expect(response.headers.get('content-length')).toBe('10')
    expect(response.headers.get('content-type')).toBe('video/mp4')
    expect(cancel).toHaveBeenCalledTimes(1)
  })

  it('rejects and aborts everything when the caller aborts', async () => {
    vi.useFakeTimers()
    const controller = new AbortController()
    let fetchSignal: AbortSignal | undefined
    const fetchMock = vi.fn((_url: RequestInfo | URL, init?: RequestInit) => {
      fetchSignal = init?.signal ?? undefined
      return new Promise<Response>(() => {})
    })
    const { dial, calls } = recordingDial(() => new Promise<Response>(() => {}))
    const proxy = createStoredFileProxy(fetchMock as unknown as typeof fetch, dial as never)
    const promise = proxy.fetch({ url: cdnUrl, headers: cdnHeaders }, { method: 'GET', signal: controller.signal })
    await vi.advanceTimersByTimeAsync(3000)
    expect(dial).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(2000)
    controller.abort()
    await expect(promise).rejects.toBeDefined()
    expect(fetchSignal?.aborted).toBe(true)
    for (const call of calls) expect(call.signal.aborted).toBe(true)
    await vi.advanceTimersByTimeAsync(20000)
    expect(dial).toHaveBeenCalledTimes(2)
  })

  it('never dials hosts that are not the drive CDN, and dials the Quark CDN', async () => {
    vi.useFakeTimers()
    const hosts = [
      'https://dl-pc-sz.pds.uc.cn/f',
      'https://evil-drive.uc.cn.example.test/f',
      'https://notdrive.uc.cn/f',
      'http://video-play-c-zb.drive.uc.cn/f',
    ]
    for (const url of hosts) {
      const fetchDeferred = deferred<Response>()
      const fetchMock = vi.fn(() => fetchDeferred.promise)
      const { dial } = recordingDial(() => new Promise<Response>(() => {}))
      const proxy = createStoredFileProxy(fetchMock as unknown as typeof fetch, dial as never)
      const promise = proxy.fetch({ url, headers: cdnHeaders }, { method: 'GET' })
      await vi.advanceTimersByTimeAsync(20000)
      fetchDeferred.resolve(new Response('ok', { status: 200 }))
      const response = await promise
      expect(response.status).toBe(200)
      expect(await response.text()).toBe('ok')
      expect(dial).not.toHaveBeenCalled()
    }
    const fetchMock = vi.fn(() => new Promise<Response>(() => {}))
    const { dial, calls } = recordingDial((call) =>
      call.name === 'VIDEO-PLAY-C-ZB.DRIVE.QUARK.CN'
        ? Promise.resolve(new Response('quark', { status: 200 }))
        : new Promise<Response>(() => {}),
    )
    const proxy = createStoredFileProxy(fetchMock as unknown as typeof fetch, dial as never)
    const promise = proxy.fetch(
      { url: 'https://video-play-c-zb.drive.quark.cn/f', headers: cdnHeaders },
      { method: 'GET' },
    )
    await vi.advanceTimersByTimeAsync(3000)
    expect(dial).toHaveBeenCalledTimes(2)
    expect(calls.map((call) => call.name)).toEqual(['video-play-c-zb.drive.quark.cn', 'VIDEO-PLAY-C-ZB.DRIVE.QUARK.CN'])
    const response = await promise
    expect(response.status).toBe(200)
    expect(await response.text()).toBe('quark')
  })

  it('logs the host without the path, auth_key or cookie', async () => {
    vi.useFakeTimers()
    const fetchMock = vi.fn(() => new Promise<Response>(() => {}))
    const { dial } = recordingDial((call) =>
      call.name === 'VIDEO-PLAY-H-ZB.DRIVE.UC.CN'
        ? Promise.resolve(new Response('ok', { status: 206 }))
        : new Promise<Response>(() => {}),
    )
    const proxy = createStoredFileProxy(fetchMock as unknown as typeof fetch, dial as never)
    const promise = proxy.fetch({ url: cdnUrl, headers: cdnHeaders }, { method: 'GET' })
    await vi.advanceTimersByTimeAsync(3000)
    await promise
    expect(warnings).toHaveLength(1)
    const redialed = warnings[0]
    expect(JSON.parse(redialed)).toEqual({
      event: 'stored_file.redialed',
      host: 'video-play-h-zb.drive.uc.cn',
      ms: 3000,
      status: 206,
    })
    for (const secret of ['/qv/', 'media.m3u8', 'auth_key', 'session=secret', 'pan.quark.cn']) {
      expect(redialed).not.toContain(secret)
    }
    warnings.length = 0
    const fetchStalled = vi.fn(() => new Promise<Response>(() => {}))
    const { dial: stalledDial } = recordingDial(() => new Promise<Response>(() => {}))
    const stalled = createStoredFileProxy(fetchStalled as unknown as typeof fetch, stalledDial as never)
    const stalledPromise = stalled.fetch({ url: cdnUrl, headers: cdnHeaders }, { method: 'GET' })
    await vi.advanceTimersByTimeAsync(15000)
    const response = await stalledPromise
    expect(response.status).toBe(504)
    expect(warnings).toHaveLength(1)
    const unreachable = warnings[0]
    expect(JSON.parse(unreachable)).toEqual({
      event: 'stored_file.unreachable',
      host: 'video-play-h-zb.drive.uc.cn',
      ms: 15000,
    })
    for (const secret of ['/qv/', 'media.m3u8', 'auth_key', 'session=secret', 'pan.quark.cn']) {
      expect(unreachable).not.toContain(secret)
    }
  })
})
