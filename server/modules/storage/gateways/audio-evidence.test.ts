import { Buffer } from 'node:buffer'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { StorageConfig, StorageGateway } from '../ports'
import { readAudioEvidence } from './audio-evidence'
import { createS3StorageGateway } from './s3'

const config: StorageConfig = {
  kind: 's3',
  endpoint: 'https://s3.example.test',
  bucket: 'media',
  region: 'auto',
  prefix: null,
  credentials: { accessKeyId: 'test', secretAccessKey: 'test' },
  options: { forcePathStyle: true },
}
const gateway = createS3StorageGateway()
const file = { key: 'Music/track.flac', name: 'track.flac', sizeBytes: 5_000_000 }
const url = 'https://drive.example.test/music'
const audio = Buffer.alloc(200_000)
const join = (...parts: (string | Buffer)[]) =>
  Buffer.concat(parts.map((part) => (typeof part === 'string' ? Buffer.from(part) : part)))

afterEach(() => vi.unstubAllGlobals())

function serve(bytes: Buffer) {
  const calls: { url: string; method?: string; headers: Headers; start: number; end: number }[] = []
  vi.stubGlobal('fetch', async (input: string, init: RequestInit) => {
    const headers = new Headers(init.headers)
    const [, start, end] = /^bytes=(\d+)-(\d+)$/.exec(headers.get('range')!)!.map(Number)
    calls.push({ url: input, method: init.method, headers, start, end })
    return new Response(new Uint8Array(bytes.subarray(start, end + 1)), {
      status: 206,
      headers: { 'Content-Range': `bytes ${start}-${end}/${bytes.length}` },
    })
  })
  return calls
}

async function inspect(bytes: Buffer, name = file.name, storage = gateway) {
  const calls = serve(bytes)
  const result = await readAudioEvidence(storage, config, { ...file, name, sizeBytes: bytes.length })
  return { result, calls }
}

function number(value: number, length = 4) {
  const bytes = Buffer.alloc(length)
  bytes.writeUIntBE(value, 0, length)
  return bytes
}

function comments(...entries: string[]) {
  return join(
    number(0),
    number(entries.length).reverse(),
    ...entries.flatMap((text) => [number(Buffer.byteLength(text)).reverse(), text]),
  )
}

function block(type: number, bytes: Buffer) {
  return join(Buffer.from([type]), number(bytes.length, 3), bytes)
}

function flac(...blocks: Buffer[]) {
  const stream = Buffer.alloc(34)
  stream.writeBigUInt64BE((44100n << 44n) | (15n << 36n) | (44100n * 120n), 10)
  return join('fLaC', block(0, stream), ...blocks, audio)
}

describe('bounded audio evidence', () => {
  it('uses one signed GET for the STREAMINFO and repeated Vorbis comments, rejecting malformed text and codes', async () => {
    const data = comments(
      'TITLE= 初雪 ',
      'artist=First',
      'ARTIST=Second',
      'ARTIST=First',
      'ALBUMARTIST=Various',
      'album=\u0001junk',
      'album=Winter',
      'ISRC=us-abc-23-12345',
      'isrc=USABC2312345;GBXYZ2600001',
      'ISRC=bogus',
      `artist=${'x'.repeat(513)}`,
    )
    const { result, calls } = await inspect(flac(block(132, data)))
    expect(result).toEqual({
      title: '初雪',
      artists: ['First', 'Second'],
      album: 'Winter',
      isrcs: ['USABC2312345', 'GBXYZ2600001'],
      durationMs: 120000,
    })
    expect(calls).toHaveLength(1)
    expect(calls[0]).toMatchObject({ method: 'GET', start: 0, end: 16383 })
    expect(calls[0].url).toContain('/media/Music/track.flac?')
    expect(calls[0].url).toContain('X-Amz-Signature=')
  })

  it('seeks past artwork, keeping the same proxy authorization on both reads', async () => {
    const createDownloadRequest = vi.fn(async () => ({ url, headers: { Authorization: 'Bearer token' } }))
    const bytes = flac(block(6, audio), block(132, comments('title=After cover')))
    const { result, calls } = await inspect(bytes, 'a.FLAC', { createDownloadRequest } as unknown as StorageGateway)
    expect(result).toEqual({ title: 'After cover', durationMs: 120000 })
    expect(createDownloadRequest).toHaveBeenCalledExactlyOnceWith(config, { objectKey: file.key })
    expect(calls.map((c) => [c.url, c.headers.get('Authorization'), c.start])).toEqual([
      [url, 'Bearer token', 0],
      [url, 'Bearer token', 200046],
    ])
  })

  it('stops seeking through excessive blocks even if every declared size fits', async () => {
    const data = flac(...Array(10).fill(block(1, Buffer.alloc(20000))), block(132, comments('title=Past limit')))
    const { result, calls } = await inspect(data)
    expect(result).toEqual({ durationMs: 120000 })
    expect(calls).toHaveLength(6)
    expect(calls.reduce((sum, c) => sum + c.end - c.start + 1, 0)).toBe(96 * 1024)
  })

  it('does not trust unknown sample counts, oversized comment lengths or embedded lookalike fields', async () => {
    const bytes = flac(block(132, join(number(0), number(1).reverse(), number(0xffffffff), 'TITLE=Fake')))
    bytes.fill(0, 18, 26)
    expect((await inspect(bytes)).result).toEqual({})
    bytes.writeUIntBE(0xffffff, 43, 3)
    expect((await inspect(bytes)).result).toEqual({})
    expect((await inspect(join('fLaC', number(1), audio))).result).toEqual({})
  })

  it('does not download even a short object in full', async () => {
    const { result, calls } = await inspect(Buffer.alloc(55))
    expect(result).toEqual({})
    expect(calls[0].end).toBeLessThan(54)
  })

  it('needs no network for an unsupported extension, unknown size or a listing-only gateway', async () => {
    const fetch = vi.fn()
    vi.stubGlobal('fetch', fetch)
    expect(await readAudioEvidence(gateway, config, { ...file, name: 'track.wav' })).toEqual({})
    expect(await readAudioEvidence(gateway, config, { ...file, sizeBytes: 0 })).toEqual({})
    expect(await readAudioEvidence({} as StorageGateway, config, file)).toEqual({})
    expect(fetch).not.toHaveBeenCalled()
  })

  it.each([200, 404, 410, 416, 206])('cancels HTTP %i with no usable range', async (status) => {
    const cancel = vi.fn()
    const stream = new ReadableStream<Uint8Array>({ cancel })
    vi.stubGlobal('fetch', async () => new Response(stream, { status, headers: { 'content-range': 'bytes 5-6/10' } }))
    if (status >= 400) await expect(readAudioEvidence(gateway, config, file)).rejects.toThrow(String(status))
    else expect(await readAudioEvidence(gateway, config, file)).toEqual({})
    expect(cancel).toHaveBeenCalledOnce()
  })

  it('limits a lying 206 stream without waiting for EOF', async () => {
    const cancel = vi.fn()
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(16385))
      },
      cancel,
    })
    vi.stubGlobal('fetch', async () => new Response(stream, { status: 206 }))
    expect(await readAudioEvidence(gateway, config, file)).toEqual({})
    expect(cancel).toHaveBeenCalledOnce()
  })

  it('propagates throttling, storage outages and connection failures for retry', async () => {
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(new Response(null, { status: 429 }))
        .mockResolvedValueOnce(new Response(null, { status: 503 }))
        .mockRejectedValueOnce(new Error('reset'))
        .mockResolvedValueOnce(
          new Response('too short', { status: 206, headers: { 'content-range': 'bytes 0-16383/5000000' } }),
        ),
    )
    for (const error of ['429', '503', 'reset', 'Incomplete'])
      await expect(readAudioEvidence(gateway, config, file)).rejects.toThrow(error)
  })
})

function syncSafe(size: number) {
  return Buffer.from([size >>> 21, (size >>> 14) & 127, (size >>> 7) & 127, size & 127])
}

function id3(version: number, frames: Buffer, flags = 0) {
  return join('ID3', Buffer.from([version, 0, flags]), syncSafe(frames.length), frames)
}

function frame(id: string, value: Buffer, version = 4) {
  return join(id, version === 4 ? syncSafe(value.length) : number(value.length), number(0, 2), value)
}

function mp3(marker: string) {
  const data = Buffer.alloc(384000)
  data.set([0xff, 0xfb, 0x94, 0])
  data.write(marker, 36)
  if (marker === 'VBRI') {
    data.writeUInt16BE(1, 40)
    data.writeUInt32BE(data.length, 46)
    data.writeUInt32BE(1000, 50)
  } else {
    data.writeUInt32BE(3, 40)
    data.writeUInt32BE(1000, 44)
    data.writeUInt32BE(data.length, 48)
  }
  return data
}

describe('MP3 evidence', () => {
  it('skips an APIC frame and decodes v2.4 text, multiple artists, TSRC and encoder delay', async () => {
    const tags = id3(
      4,
      join(
        frame('APIC', audio),
        frame('TIT2', join('\x03初雪')),
        frame('TPE1', join('\x03A\0B')),
        frame('TALB', join('\0Winter')),
        frame('TSRC', join('\x03GBABC2412345')),
      ),
    )
    const data = mp3('Xing')
    data.write('LAME', 52)
    data.writeUIntBE((576 << 12) + 576, 73, 3)
    const { result, calls } = await inspect(join(tags, data), 'music.mp3')
    expect(result).toEqual({
      title: '初雪',
      artists: ['A', 'B'],
      album: 'Winter',
      isrcs: ['GBABC2412345'],
      durationMs: 23976,
    })
    expect(calls.map((c) => c.start)).toEqual([0, 200020])
  })

  it('reads v2.3 extended headers, UTF-16 text and custom ISRC, ignoring TLEN and the first bitrate', async () => {
    const tags = id3(
      3,
      join(
        number(6),
        Buffer.alloc(6),
        frame('TIT2', join('\x01', Buffer.from('\ufeff静夜', 'utf16le')), 3),
        frame('TPE1', join('\x02', Buffer.from('歌手', 'utf16le').swap16()), 3),
        frame('TXXX', join('\0ISRC\0USABC2412345'), 3),
        frame('TLEN', join('\x0312345'), 3),
      ),
      0x40,
    )
    expect((await inspect(join(tags, mp3('none')), 'music.mp3')).result).toEqual({
      title: '静夜',
      artists: ['歌手'],
      isrcs: ['USABC2412345'],
    })
  })

  it('reads v2.2 short frame headers and a VBRI frame count', async () => {
    const tags = id3(2, join('TT2', number(5, 3), '\0Song'))
    expect((await inspect(join(tags, mp3('VBRI')), 'music.mp3')).result).toEqual({ title: 'Song', durationMs: 24000 })
  })

  it('uses valid Info counts but rejects impossible counts, missing flags and reserved sample rates', async () => {
    const data = mp3('Info')
    const read = async () => (await inspect(data, 'music.mp3')).result
    expect(await read()).toEqual({ durationMs: 24000 })
    data.writeUInt32BE(0xffffffff, 44)
    expect(await read()).toEqual({})
    data.writeUInt32BE(1000, 44)
    data.writeUInt32BE(2, 40)
    expect(await read()).toEqual({})
    data.writeUInt32BE(3, 40)
    data[2] = 0x9c
    expect(await read()).toEqual({})
  })

  it('rejects invalid syncsafe lengths and malformed or unsupported ID3 frames', async () => {
    const bad = frame('TIT2', join('\x03Fake'))
    bad[7] = 128
    const tag = id3(4, bad)
    for (const data of [
      tag,
      id3(4, join('TPE1', syncSafe(9000), number(0, 2), '\x03Fake')),
      id3(3, frame('TIT2', join('\x01xx')), 128),
      id3(4, frame('TIT2', join('\x01xx'))),
      id3(4, frame('TALB', join('\x05Fake'))),
      join('ID3', Buffer.from([4, 0, 0, 0, 0, 0, 128])),
    ]) {
      expect((await inspect(join(data, audio), 'music.mp3')).result).toEqual({})
    }
  })
})

function atom(type: string, ...body: Buffer[]) {
  const data = join(Buffer.from(type, 'latin1'), ...body)
  return join(number(4 + data.length), data)
}

it('reads a trailing M4A movie box without searching the media payload for text', async () => {
  const text = (value: string) => atom('data', number(1), number(0), Buffer.from(value))
  const list = atom(
    'ilst',
    atom('©nam', text('Night')),
    atom('©ART', text('Singer')),
    atom('©alb', text('Album')),
    atom('----', atom('name', number(0), Buffer.from('ISRC')), text('USABC2200123')),
  )
  const moov = atom(
    'moov',
    atom('mvhd', Buffer.alloc(12), number(1000), number(125678)),
    atom('udta', atom('meta', number(0), list)),
  )
  const { calls, result } = await inspect(
    join(atom('ftyp', Buffer.from('M4A ')), atom('mdat', audio), moov),
    'track.m4a',
  )
  expect(calls.map((c) => c.start)).toEqual([0, 200020])
  expect(result).toEqual({
    title: 'Night',
    artists: ['Singer'],
    album: 'Album',
    isrcs: ['USABC2200123'],
    durationMs: 125678,
  })
})

function page(flags: number, body: Buffer, samples = 0, serial = 123) {
  const header = Buffer.alloc(28)
  header.write('OggS')
  header[5] = flags
  header.writeBigUInt64LE(BigInt(samples), 6)
  header.writeUInt32LE(serial, 14)
  header[26] = 1
  header[27] = body.length
  return join(header, body)
}

it.each(['vorbis', 'opus', 'flac'])('reads Ogg %s comments and only uses a matching final granule', async (codec) => {
  const tags = comments('TITLE=Night', 'ARTIST=Singer')
  let info = join('\x01vorbis', Buffer.alloc(23))
  info.writeUInt32LE(48000, 12)
  let packet = join('\x03vorbis', tags)
  if (codec === 'opus') {
    info = join('OpusHead', Buffer.alloc(11))
    info.writeUInt16LE(312, 10)
    packet = join('OpusTags', tags)
  } else if (codec === 'flac') {
    info = join('\x7fFLAC', Buffer.alloc(46))
    info.writeUIntBE(48000 << 4, 27, 3)
    packet = block(132, tags)
  }
  const head = join(page(2, info), page(0, packet), audio)
  const metadata = { title: 'Night', artists: ['Singer'] }
  const end = page(4, Buffer.alloc(3), 480000 + (codec === 'opus' ? 312 : 0))
  expect((await inspect(join(head, end), 'track.ogg')).result).toEqual({ ...metadata, durationMs: 10000 })
  expect((await inspect(join(head, page(4, Buffer.alloc(3), 480000, 456)), 'track.ogg')).result).toEqual(metadata)
})

it('reads 64-bit M4A sizes and times without following broken sizes outside the parent', async () => {
  const movie = atom('moov', atom('mvhd', number(1 << 24), Buffer.alloc(16), number(48000), number(0), number(96000)))
  const data = join(
    atom('ftyp', Buffer.from('M4A ')),
    number(1),
    'mdat',
    number(0),
    number(16 + audio.length),
    audio,
    movie,
  )
  expect((await inspect(data, 'music.m4a')).result).toEqual({ durationMs: 2000 })
  data.writeUInt32BE(12, 24)
  expect((await inspect(data, 'music.m4a')).result).toEqual({})
})

it('propagates stream failure after receiving a partial response', async () => {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array(3))
    },
    pull(controller) {
      controller.error(new Error('connection dropped'))
    },
  })
  vi.stubGlobal('fetch', async () => new Response(body, { status: 206 }))
  await expect(readAudioEvidence(gateway, config, file)).rejects.toThrow('connection dropped')
})

describe('lyrics written in the tags [spec: music/lyrics/embedded-tags]', () => {
  const lrc = Array.from({ length: 240 }, (_, i) => `[00:${String(i % 60).padStart(2, '0')}.00]第${i}行歌词`).join('\n')

  it('reads a long Vorbis LYRICS comment, keeping its lines, and UNSYNCEDLYRICS when it is the only one', async () => {
    expect(Buffer.byteLength(lrc)).toBeGreaterThan(4096)
    const synced = await inspect(flac(block(132, comments('TITLE=Song', `LYRICS=${lrc.replaceAll('\n', '\r\n')}\r\n`))))
    expect(synced.result).toMatchObject({ title: 'Song', lyrics: lrc })
    const plain = await inspect(flac(block(132, comments('UNSYNCEDLYRICS=line one\nline two', 'LYRICS='))))
    expect(plain.result.lyrics).toBe('line one\nline two')
    const binary = await inspect(flac(block(132, comments('LYRICS=bad\u0001bytes'))))
    expect(binary.result.lyrics).toBeUndefined()
  })

  it('reads an ID3 USLT frame past the cover, after its language and description, in UTF-8 and UTF-16', async () => {
    const utf8 = id3(4, join(frame('APIC', audio), frame('USLT', join('\x03chi', 'desc\0', lrc))))
    expect((await inspect(join(utf8, mp3('none')), 'music.mp3')).result.lyrics).toBe(lrc)
    const utf16 = id3(
      3,
      frame(
        'USLT',
        join('\x01eng', Buffer.from('﻿d', 'utf16le'), Buffer.alloc(2), Buffer.from('﻿plain words', 'utf16le')),
        3,
      ),
    )
    expect((await inspect(join(utf16, mp3('none')), 'music.mp3')).result.lyrics).toBe('plain words')
    const latin = id3(2, join('ULT', number(13, 3), '\0eng\0la la la'))
    expect((await inspect(join(latin, mp3('none')), 'music.mp3')).result.lyrics).toBe('la la la')
    const malformed = id3(4, frame('USLT', join('\x01engx')))
    expect((await inspect(join(malformed, mp3('none')), 'music.mp3')).result.lyrics).toBeUndefined()
  })

  it('reads an MP4 ©lyr atom longer than other text atoms', async () => {
    const text = (value: string) => atom('data', number(1), number(0), Buffer.from(value))
    const list = atom('ilst', atom('©nam', text('Night')), atom('©lyr', text(lrc)))
    const moov = atom('moov', atom('udta', atom('meta', number(0), list)))
    const { result } = await inspect(join(atom('ftyp', Buffer.from('M4A ')), moov, audio), 'track.m4a')
    expect(result).toEqual({ title: 'Night', lyrics: lrc })
  })
})
