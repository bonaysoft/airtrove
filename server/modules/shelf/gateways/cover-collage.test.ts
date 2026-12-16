import { afterEach, describe, expect, it, vi } from 'vitest'
import { createCoverCollage } from './cover-collage'

type Step = { input: string; transform?: ImageTransform; draws: Array<{ image: Step; options?: ImageDrawOptions }> }

function recordingImages(fail?: Error) {
  const drawn: Step[] = []
  const transformer = (step: Step): ImageTransformer => ({
    transform(transform) {
      step.transform = transform
      return transformer(step)
    },
    draw(image, options) {
      step.draws.push({ image: (image as unknown as { step: Step }).step, options })
      return transformer(step)
    },
    async output() {
      if (fail) throw fail
      drawn.push(step)
      return {
        response: () => new Response('collage', { headers: { 'Content-Type': 'image/jpeg' } }),
        contentType: () => 'image/jpeg',
        image: () => new Response('collage').body as ReadableStream<Uint8Array>,
      }
    },
    ...{ step },
  })
  const images = {
    input: (stream: ReadableStream<Uint8Array>) => {
      const step: Step = { input: '', draws: [] }
      const pending = new Response(stream).text().then((text) => {
        step.input = text
      })
      reads.push(pending)
      return transformer(step)
    },
  } as unknown as ImagesBinding
  const reads: Promise<void>[] = []
  return { images, drawn, settled: () => Promise.all(reads) }
}

const covers = (served: Record<string, string>) =>
  vi.fn(async (url: string | URL | Request) => {
    const body = served[String(url)]
    return body === undefined ? new Response(null, { status: 404 }) : new Response(body)
  }) as unknown as typeof fetch

afterEach(() => {
  vi.restoreAllMocks()
})

describe('cover collage [spec: playlists/collage-cover]', () => {
  it('draws four covers two by two over a 600 pixel square', async () => {
    const binding = recordingImages()
    const collage = createCoverCollage({
      images: binding.images,
      origin: 'https://airtrove.test',
      fetchFn: covers({ 'https://c/1': '1', 'https://c/2': '2', 'https://c/3': '3', 'https://c/4': '4' }),
    })

    const response = await collage.compose(['https://c/1', 'https://c/2', 'https://c/3', 'https://c/4'])
    await binding.settled()

    expect(await response?.text()).toBe('collage')
    const [square] = binding.drawn
    expect(square?.input).toBe('1')
    expect(square?.transform).toEqual({ width: 600, height: 600, fit: 'cover' })
    expect(
      square?.draws.map(({ image, options }) => [image.input, image.transform?.width, options?.left, options?.top]),
    ).toEqual([
      ['1', 300, 0, 0],
      ['2', 300, 300, 0],
      ['3', 300, 0, 300],
      ['4', 300, 300, 300],
    ])
  })

  it('repeats fewer covers in order, and lets one fill the square alone', async () => {
    const binding = recordingImages()
    const collage = createCoverCollage({
      images: binding.images,
      origin: 'https://airtrove.test',
      fetchFn: covers({ 'https://c/1': '1', 'https://c/2': '2' }),
    })

    await collage.compose(['https://c/1', 'https://c/2'])
    await collage.compose(['https://c/1', 'https://c/missing'])
    await binding.settled()

    expect(binding.drawn[0]?.draws.map(({ image }) => image.input)).toEqual(['1', '2', '1', '2'])
    expect(binding.drawn[1]?.draws).toEqual([])
  })

  it('says it cannot draw without the binding, when the binding fails, or when no cover loads', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const fetchFn = covers({ 'https://c/1': '1' })

    expect(await createCoverCollage({ images: undefined, origin: undefined, fetchFn }).compose(['https://c/1'])).toBe(
      null,
    )
    const quota = Object.assign(new Error('quota'), { code: 9422 })
    const failing = recordingImages(quota)
    expect(
      await createCoverCollage({ images: failing.images, origin: undefined, fetchFn }).compose(['https://c/1']),
    ).toBe(null)
    const empty = recordingImages()
    expect(
      await createCoverCollage({ images: empty.images, origin: undefined, fetchFn }).compose(['https://c/x']),
    ).toBe(null)

    expect(warn.mock.calls.map(([line]) => JSON.parse(String(line)))).toEqual([
      { event: 'playlist_cover.collage_unavailable', reason: 'no-binding' },
      { event: 'playlist_cover.collage_unavailable', reason: 'images-error', code: 9422, error: 'Error: quota' },
      { event: 'playlist_cover.cover_unreadable', source: 'https://c/x', error: 'HTTP 404' },
      { event: 'playlist_cover.collage_unavailable', reason: 'no-cover-readable' },
    ])
  })

  it('reads a NetEase cover at the size of a cell, as NetEase serves it, and leaves out a cover too large to draw', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const netease = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response('n'))
    const binding = recordingImages()
    const collage = createCoverCollage({
      images: binding.images,
      origin: undefined,
      fetchFn: covers({ 'https://c/huge': 'x'.repeat(1024 * 1024 + 1), 'https://c/1': '1' }),
    })

    await collage.compose(['http://p1.music.126.net/a.jpg', 'https://c/huge', 'https://c/1'])
    await binding.settled()

    const [url, init] = netease.mock.calls[0] ?? []
    expect(String(url)).toBe('https://p1.music.126.net/a.jpg?param=300y300')
    expect(init?.headers).toMatchObject({ Referer: 'https://music.163.com/' })
    expect(init?.signal).toBeInstanceOf(AbortSignal)
    expect(binding.drawn[0]?.draws.map(({ image }) => image.input)).toEqual(['n', '1', 'n', '1'])
    expect(JSON.parse(String(warn.mock.calls[0]?.[0]))).toEqual({
      event: 'playlist_cover.cover_unreadable',
      source: 'https://c/huge',
      error: 'over 1048576 bytes',
    })
  })

  it('serves a collage at an address that changes with its covers, under the instance origin', async () => {
    const collage = createCoverCollage({ images: undefined, origin: 'https://airtrove.test' })

    const first = await collage.addressOf('pl-1', ['https://c/1', 'https://c/2'])
    const second = await collage.addressOf('pl-1', ['https://c/2', 'https://c/1'])

    expect(first).toMatch(/^https:\/\/airtrove\.test\/api\/playlist-covers\/pl-1\/[0-9a-f]{16}\.jpg$/)
    expect(second).not.toBe(first)
    expect(collage.isAddressOf(first as string, 'pl-1')).toBe(true)
    expect(collage.isAddressOf(first as string, 'pl-2')).toBe(false)
    expect(collage.isAddressOf('https://p1.music.126.net/list.jpg', 'pl-1')).toBe(false)
    expect(await createCoverCollage({ images: undefined, origin: undefined }).addressOf('pl-1', ['x'])).toBeNull()
  })
})
