import { parseBuffer } from 'music-metadata'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { MusicFileTags } from '../music-tags'
import { deliverMusicResource } from './music-downloads'

const tags: MusicFileTags = {
  title: 'Track',
  artists: ['Artist'],
  album: 'Album',
  albumArtists: ['Artist'],
  trackNumber: 2,
  discNumber: 1,
  releaseDate: '2024-01-02',
  compilation: false,
  coverUrl: null,
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('music download delivery', () => {
  it.each([206, 302])('rejects incomplete or redirected audio (%i) with tagging disabled', async (status) => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('part', { status }))
    await expect(deliverMusicResource('GET', resource(), 'track.mp3', tags, false)).rejects.toMatchObject({
      status: 502,
    })
  })
  it('rejects a length mismatch', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('part', { headers: { 'Content-Length': '4' } }))
    await expect(deliverMusicResource('GET', resource(), 'track.mp3', tags, true)).rejects.toMatchObject({
      status: 502,
    })
  })
  it('does not follow an audio ticket to another host [spec: music/index/refusal]', async () => {
    const outbound = vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.redirect('https://elsewhere.example/'))
    await expect(deliverMusicResource('GET', resource(), 'Artist - Track.mp3', tags, true)).rejects.toThrow(
      'complete recording',
    )
    expect(outbound).toHaveBeenCalledExactlyOnceWith(resource().url, { headers: {}, redirect: 'manual' })
  })

  it('streams the recording privately when automatic tagging is disabled', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(new Uint8Array(4096)))
    const response = await deliverMusicResource('GET', resource(), 'track.mp3', tags, false)
    expect(response.status).toBe(200)
    expect(response.headers.has('Location')).toBe(false)
    expect(response.headers.get('cache-control')).toBe('private, no-store')
    expect((await response.arrayBuffer()).byteLength).toBe(4096)
  })
  it('returns resolved metadata without a body for HEAD', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
    const response = await deliverMusicResource('HEAD', resource(), 'Artist - Track.mp3', tags, true)

    expect(response.status).toBe(200)
    expect(response.body).toBeNull()
    expect(response.headers.has('location')).toBe(false)
    expect(response.headers.get('content-type')).toBe('audio/mpeg')
    expect(response.headers.get('content-length')).toBe('4096')
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it('streams a tagged file when the provider MP3 has no tags', async () => {
    const audio = new Uint8Array([0xff, 0xfb, 0x90, 0x64, 1, 2, 3, 4, 5, 6, 7, 8])
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(audio)
            controller.close()
          },
        }),
        { headers: { 'Content-Type': 'audio/mpeg' } },
      ),
    )

    const response = await deliverMusicResource(
      'GET',
      { ...resource(), contentLength: null },
      'Artist - Track.mp3',
      tags,
      true,
    )
    const bytes = new Uint8Array(await response.arrayBuffer())

    expect(response.status).toBe(200)
    expect(response.headers.get('location')).toBeNull()
    expect(response.headers.get('accept-ranges')).toBe('none')
    expect(bytes.slice(-audio.byteLength)).toEqual(audio)
  })

  it('downloads a trusted Netease cover when the file has no embedded artwork', async () => {
    const audio = new Uint8Array([0xff, 0xfb, 0x90, 0x64, 1, 2, 3, 4, 5, 6, 7, 8])
    const cover = jpegCover()
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(audio, { headers: { 'Content-Type': 'audio/mpeg' } }))
      .mockResolvedValueOnce(new Response(cover.buffer as ArrayBuffer, { headers: { 'Content-Type': 'image/jpeg' } }))

    const response = await deliverMusicResource(
      'GET',
      { ...resource(), contentLength: null },
      'Artist - Track.mp3',
      { ...tags, coverUrl: 'https://p3.music.126.net/album.jpg' },
      true,
    )
    const bytes = new Uint8Array(await response.arrayBuffer())

    expect(response.status).toBe(200)
    expect(fetchSpy).toHaveBeenCalledTimes(2)
    expect(fetchSpy).toHaveBeenNthCalledWith(2, new URL('https://p3.music.126.net/album.jpg?param=600y600'), {
      headers: {
        Referer: 'https://music.163.com/',
        'User-Agent': 'Mozilla/5.0 Airtrove/0.0.1',
      },
      redirect: 'manual',
    })
    expect(new TextDecoder().decode(bytes.subarray(0, 512))).toContain('APIC')
  })

  it('streams a standards-compliant FLAC with Vorbis tags and artwork', async () => {
    const audio = new Uint8Array([0xff, 0xf8, 0x69, 0x00, 1, 2, 3, 4])
    const source = concat([
      new TextEncoder().encode('fLaC'),
      new Uint8Array([0x80, 0, 0, 34]),
      new Uint8Array(34),
      audio,
    ])
    const cover = jpegCover()
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(source.buffer as ArrayBuffer, { headers: { 'Content-Type': 'audio/flac' } }))
      .mockResolvedValueOnce(new Response(cover.buffer as ArrayBuffer, { headers: { 'Content-Type': 'image/jpeg' } }))

    const response = await deliverMusicResource(
      'GET',
      {
        ...resource(),
        url: 'https://index.example/dl/other',
        extension: 'flac',
        contentType: 'audio/flac',
        contentLength: null,
      },
      'Artist - Track.flac',
      { ...tags, coverUrl: 'https://p3.music.126.net/album.jpg' },
      true,
    )
    const bytes = new Uint8Array(await response.arrayBuffer())
    const metadata = await parseBuffer(bytes, { mimeType: 'audio/flac', size: bytes.byteLength })

    expect(response.status).toBe(200)
    expect(metadata.common.title).toBe(tags.title)
    expect(metadata.common.album).toBe(tags.album)
    expect(metadata.common.picture?.[0]?.data).toEqual(cover)
    expect(bytes.slice(-audio.byteLength)).toEqual(audio)
  })

  it('follows a cover redirect only when every location remains on a trusted Netease host', async () => {
    const audio = new Uint8Array([0xff, 0xfb, 0x90, 0x64, 1, 2, 3, 4, 5, 6, 7, 8])
    const cover = new Uint8Array([0xff, 0xd8, 0xff, 1, 2, 3, 0xff, 0xd9])
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(audio))
      .mockResolvedValueOnce(
        new Response(null, {
          status: 302,
          headers: { Location: 'https://p4.music.126.net/redirected-album.jpg' },
        }),
      )
      .mockResolvedValueOnce(new Response(cover))

    const response = await deliverMusicResource(
      'GET',
      { ...resource(), contentLength: null },
      'Artist - Track.mp3',
      { ...tags, coverUrl: 'https://p3.music.126.net/album.jpg' },
      true,
    )

    expect(response.status).toBe(200)
    expect(fetchSpy).toHaveBeenCalledTimes(3)
    expect(fetchSpy).toHaveBeenNthCalledWith(3, new URL('https://p4.music.126.net/redirected-album.jpg'), {
      headers: {
        Referer: 'https://music.163.com/',
        'User-Agent': 'Mozilla/5.0 Airtrove/0.0.1',
      },
      redirect: 'manual',
    })
  })

  it('rejects a cover redirect to an untrusted host', async () => {
    const audio = new Uint8Array([0xff, 0xfb, 0x90, 0x64, 1, 2, 3, 4, 5, 6, 7, 8])
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(audio))
      .mockResolvedValueOnce(
        new Response(null, {
          status: 302,
          headers: { Location: 'https://example.com/album.jpg' },
        }),
      )

    await expect(
      deliverMusicResource(
        'GET',
        { ...resource(), contentLength: null },
        'Artist - Track.mp3',
        { ...tags, coverUrl: 'https://p3.music.126.net/album.jpg' },
        true,
      ),
    ).rejects.toThrow('Netease returned an untrusted cover URL.')
  })
})

function resource() {
  return {
    url: 'https://index.example/dl/grant',
    headers: {},
    quality: 'exhigh' as const,
    extension: 'mp3',
    contentType: 'audio/mpeg',
    contentLength: 4096,
  }
}

function concat(chunks: Uint8Array[]): Uint8Array {
  const output = new Uint8Array(chunks.reduce((total, chunk) => total + chunk.byteLength, 0))
  let offset = 0
  for (const chunk of chunks) {
    output.set(chunk, offset)
    offset += chunk.byteLength
  }
  return output
}

function jpegCover(): Uint8Array {
  return Uint8Array.from(
    atob(
      '/9j/4AAQSkZJRgABAgAAAQABAAD//gAQTGF2YzYyLjI4LjEwMQD/2wBDAAgEBAQEBAUFBQUFBQYGBgYGBgYGBgYGBgYHBwcICAgHBwcGBgcHCAgICAkJCQgICAgJCQoKCgwMCwsODg4RERT/xABMAAEBAAAAAAAAAAAAAAAAAAAABgEBAQAAAAAAAAAAAAAAAAAABgcQAQAAAAAAAAAAAAAAAAAAAAARAQAAAAAAAAAAAAAAAAAAAAD/wAARCAACAAIDASIAAhEAAxEA/9oADAMBAAIRAxEAPwCLAE1/f//Z',
    ),
    (character) => character.charCodeAt(0),
  )
}
