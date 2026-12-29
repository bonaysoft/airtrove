import { Buffer } from 'node:buffer'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { StoredFileAccess } from '../ports'
import { readEmbeddedTracks, readVideoLengthMs } from './embedded-tracks'

const join = (...parts: (string | Buffer)[]) =>
  Buffer.concat(parts.map((part) => (typeof part === 'string' ? Buffer.from(part) : part)))

afterEach(() => vi.unstubAllGlobals())

function serve(bytes: Buffer) {
  const calls: Array<{ start: number; end: number }> = []
  vi.stubGlobal('fetch', async (_input: string, init: RequestInit) => {
    const headers = new Headers(init.headers)
    const [, start, end] = /^bytes=(\d+)-(\d+)$/.exec(headers.get('range')!)!.map(Number)
    calls.push({ start, end })
    return new Response(new Uint8Array(bytes.subarray(start, end + 1)), {
      status: 206,
      headers: { 'Content-Range': `bytes ${start}-${end}/${bytes.length}` },
    })
  })
  return calls
}

const proxyAccess: StoredFileAccess = { kind: 'proxy', request: { url: 'https://s3.test/video', headers: {} } }

async function read(bytes: Buffer, name = 'film.mkv', access = proxyAccess) {
  const calls = serve(bytes)
  const tracks = await readEmbeddedTracks(access, { name, sizeBytes: bytes.length })
  return { tracks, calls }
}

function idBytes(id: number): Buffer {
  if (id <= 0xff) return Buffer.from([id])
  if (id <= 0xffff) {
    const bytes = Buffer.alloc(2)
    bytes.writeUInt16BE(id)
    return bytes
  }
  if (id <= 0xffffff) {
    const bytes = Buffer.alloc(3)
    bytes.writeUIntBE(id, 0, 3)
    return bytes
  }
  const bytes = Buffer.alloc(4)
  bytes.writeUInt32BE(id)
  return bytes
}

function vintSize(size: number): Buffer {
  for (let length = 1; length <= 4; length++) {
    if (size <= 2 ** (7 * length) - 1) {
      const bytes = Buffer.alloc(length)
      let value = size
      for (let i = length - 1; i >= 0; i--) {
        bytes[i] = value % 256
        value = Math.floor(value / 256)
      }
      bytes[0] = (bytes[0] as number) | (0x80 >> (length - 1))
      return bytes
    }
  }
  throw new Error('Element too large')
}

function element(id: number | Buffer, body: Buffer) {
  return join(typeof id === 'number' ? idBytes(id) : id, vintSize(body.length), body)
}

function uint(id: number, value: number, length?: number) {
  if (length) {
    const bytes = Buffer.alloc(length)
    bytes.writeUIntBE(value, 0, length)
    return element(id, bytes)
  }
  const bytes: number[] = []
  let remaining = value
  do {
    bytes.unshift(remaining % 256)
    remaining = Math.floor(remaining / 256)
  } while (remaining > 0)
  return element(id, Buffer.from(bytes))
}

function text(id: number, value: string) {
  return element(id, Buffer.from(value, 'utf8'))
}

function trackEntry(fields: {
  type: number
  language?: string
  bcp47?: string
  name?: string
  isDefault?: boolean
  isForced?: boolean
  beforeName?: Buffer[]
}) {
  return element(
    0xae,
    join(
      uint(0x83, fields.type),
      ...(fields.language !== undefined ? [text(0x22b59c, fields.language)] : []),
      ...(fields.bcp47 !== undefined ? [text(0x22b59d, fields.bcp47)] : []),
      ...(fields.isDefault !== undefined ? [uint(0x88, fields.isDefault ? 1 : 0)] : []),
      ...(fields.isForced !== undefined ? [uint(0x55aa, fields.isForced ? 1 : 0)] : []),
      ...(fields.beforeName ?? []),
      ...(fields.name !== undefined ? [text(0x536e, fields.name)] : []),
    ),
  )
}

function tracksElement(...entries: Buffer[]) {
  return element(0x1654ae6b, join(...entries))
}

function mkv(...segmentChildren: Buffer[]) {
  return join(element(0x1a45dfa3, Buffer.alloc(0)), element(0x18538067, join(...segmentChildren)))
}

function number(value: number) {
  const bytes = Buffer.alloc(4)
  bytes.writeUInt32BE(value)
  return bytes
}

function atom(type: string, ...body: Buffer[]) {
  const data = join(Buffer.from(type, 'latin1'), ...body)
  return join(number(4 + data.length), data)
}

function tkhd(id: number, flags = 0) {
  const bytes = Buffer.alloc(16)
  bytes.writeUIntBE(flags, 1, 3)
  bytes.writeUInt32BE(id, 12)
  return atom('tkhd', bytes)
}

function hdlr(handler: string) {
  const bytes = Buffer.alloc(12)
  bytes.write(handler, 8, 'latin1')
  return atom('hdlr', bytes)
}

function packedLanguage(code: string) {
  const [a, b, c] = [...code].map((char) => char.charCodeAt(0) - 0x60)
  return ((a as number) << 10) | ((b as number) << 5) | (c as number)
}

function mdhd(language: number, version = 0) {
  if (version === 1) {
    const bytes = Buffer.alloc(34)
    bytes[0] = 1
    bytes.writeUInt16BE(language, 32)
    return atom('mdhd', bytes)
  }
  const bytes = Buffer.alloc(22)
  bytes.writeUInt16BE(language, 20)
  return atom('mdhd', bytes)
}

function mp4Trak(options: {
  id: number
  handler: string
  language?: number
  flags?: number
  elng?: string
  name?: string
  chapters?: number[]
}) {
  const mdia = atom(
    'mdia',
    hdlr(options.handler),
    mdhd(options.language ?? packedLanguage('eng')),
    ...(options.elng ? [atom('elng', join(Buffer.alloc(4), Buffer.from(`${options.elng}\0`, 'utf8')))] : []),
  )
  const tref = options.chapters ? atom('tref', atom('chap', join(...options.chapters.map(number)))) : undefined
  const udta = options.name ? atom('udta', atom('name', Buffer.from(options.name, 'utf8'))) : undefined
  return atom('trak', tkhd(options.id, options.flags), ...(tref ? [tref] : []), mdia, ...(udta ? [udta] : []))
}

describe('embedded track reader', () => {
  it('reads MKV audio and subtitle tracks, skipping a large CodecPrivate', async () => {
    const bytes = mkv(
      tracksElement(
        trackEntry({ type: 1 }),
        trackEntry({ type: 2, language: 'jpn', name: 'Original', isDefault: false }),
        trackEntry({ type: 2 }),
        trackEntry({ type: 17, language: 'chi', bcp47: 'zh-Hans', name: '简体', isForced: true }),
        trackEntry({
          type: 17,
          language: 'eng',
          beforeName: [element(0x63a2, Buffer.alloc(100 * 1024))],
          name: 'Second',
        }),
      ),
    )
    const { tracks, calls } = await read(bytes)
    expect(tracks).toEqual([
      { kind: 'audio', index: 1, language: 'jpn', title: 'Original', isDefault: false, isForced: false },
      { kind: 'audio', index: 2, language: 'eng', title: null, isDefault: true, isForced: false },
      { kind: 'subtitle', index: 1, language: 'zh-Hans', title: '简体', isDefault: true, isForced: true },
      { kind: 'subtitle', index: 2, language: 'eng', title: 'Second', isDefault: true, isForced: false },
    ])
    expect(calls.length).toBeLessThanOrEqual(3)
  })

  it('finds Tracks after a Cluster through SeekHead in an unknown-size Segment, and needs SeekHead to do so', async () => {
    const tracks = tracksElement(trackEntry({ type: 2, language: 'eng' }))
    const cluster = element(0x1f43b675, Buffer.from('cluster'))
    const seekHead = (position: number) =>
      element(0x114d9b74, element(0x4dbb, join(element(0x53ab, idBytes(0x1654ae6b)), uint(0x53ac, position, 4))))
    const position = seekHead(0).length + cluster.length
    const segmentBody = join(seekHead(position), cluster, tracks)
    const withSeek = join(
      element(0x1a45dfa3, Buffer.alloc(0)),
      join(idBytes(0x18538067), Buffer.from([0xff]), segmentBody),
    )
    const { tracks: found } = await read(withSeek)
    expect(found).toEqual([{ kind: 'audio', index: 1, language: 'eng', title: null, isDefault: true, isForced: false }])

    const withoutSeek = join(
      element(0x1a45dfa3, Buffer.alloc(0)),
      join(idBytes(0x18538067), Buffer.from([0xff]), join(cluster, tracks)),
    )
    expect((await read(withoutSeek)).tracks).toBeNull()
  })

  it('reads an MP4 with moov at the end without downloading the mdat', async () => {
    const mdat = atom('mdat', Buffer.alloc(6 * 1024 * 1024))
    const moov = atom(
      'moov',
      mp4Trak({ id: 1, handler: 'soun', language: packedLanguage('eng'), flags: 1, chapters: [4] }),
      mp4Trak({ id: 2, handler: 'soun', elng: 'zh-Hant', name: '评论', flags: 0 }),
      mp4Trak({ id: 3, handler: 'sbtl', language: packedLanguage('eng') }),
      mp4Trak({ id: 4, handler: 'text', language: packedLanguage('eng') }),
    )
    const bytes = join(atom('ftyp', Buffer.from('isom')), mdat, moov)
    const { tracks, calls } = await read(bytes, 'film.mp4')
    expect(tracks).toEqual([
      { kind: 'audio', index: 1, language: 'eng', title: null, isDefault: true, isForced: false },
      { kind: 'audio', index: 2, language: 'zh-Hant', title: '评论', isDefault: false, isForced: false },
      { kind: 'subtitle', index: 1, language: 'eng', title: null, isDefault: false, isForced: false },
    ])
    const downloaded = calls.reduce((sum, call) => sum + call.end - call.start + 1, 0)
    expect(downloaded).toBeLessThan(mdat.length)
    expect(
      calls.every((call) => call.start === 0 || call.start >= atom('ftyp', Buffer.from('isom')).length + mdat.length),
    ).toBe(true)
  })

  it('accepts padding at the end of udta and leaves an unreadable udta title null', async () => {
    const trak = (id: number, udta: Buffer) =>
      atom('trak', tkhd(id), atom('mdia', hdlr('soun'), mdhd(packedLanguage('eng'))), atom('udta', udta))
    const bytes = join(
      atom('ftyp', Buffer.from('isom')),
      atom(
        'moov',
        trak(1, join(atom('name', Buffer.from('Main', 'utf8')), Buffer.alloc(4))),
        trak(2, Buffer.from('junkjunkjunk')),
      ),
    )
    const { tracks } = await read(bytes, 'film.mp4')
    expect(tracks).toEqual([
      { kind: 'audio', index: 1, language: 'eng', title: 'Main', isDefault: false, isForced: false },
      { kind: 'audio', index: 2, language: 'eng', title: null, isDefault: false, isForced: false },
    ])
  })

  it('normalises unknown languages and empty titles', async () => {
    const mkvBytes = mkv(
      tracksElement(
        trackEntry({ type: 2, language: '??', name: '\u0000\u0000   ' }),
        trackEntry({ type: 17, language: 'eng', name: '\u0001\t  ' }),
      ),
    )
    expect((await read(mkvBytes)).tracks).toEqual([
      { kind: 'audio', index: 1, language: 'und', title: null, isDefault: true, isForced: false },
      { kind: 'subtitle', index: 1, language: 'eng', title: null, isDefault: true, isForced: false },
    ])
    const mp4Bytes = join(
      atom('ftyp', Buffer.from('isom')),
      atom('moov', mp4Trak({ id: 1, handler: 'soun', language: 0 })),
    )
    expect((await read(mp4Bytes, 'film.mp4')).tracks).toEqual([
      { kind: 'audio', index: 1, language: 'und', title: null, isDefault: false, isForced: false },
    ])
  })

  it('returns null for a cut-off or junk MKV, and an empty list for a video-only MKV', async () => {
    const valid = mkv(tracksElement(trackEntry({ type: 2, language: 'eng', name: 'A long enough title to cut into' })))
    expect((await read(valid.subarray(0, valid.length - 4))).tracks).toBeNull()
    expect((await read(Buffer.from('not a matroska file at all'), 'junk.mkv')).tracks).toBeNull()
    expect((await read(mkv(tracksElement(trackEntry({ type: 1 }))))).tracks).toEqual([])
  })

  it('makes no request for an unsupported extension or an HLS access, and throws on storage errors', async () => {
    const fetch = vi.fn()
    vi.stubGlobal('fetch', fetch)
    const bytes = Buffer.alloc(16)
    expect(await readEmbeddedTracks(proxyAccess, { name: 'film.avi', sizeBytes: bytes.length })).toBeNull()
    expect(
      await readEmbeddedTracks(
        { kind: 'hls', request: { url: 'https://s3.test/video', headers: {}, hls: { domains: [] } } },
        { name: 'film.mkv', sizeBytes: bytes.length },
      ),
    ).toBeNull()
    expect(fetch).not.toHaveBeenCalled()

    for (const status of [500, 403]) {
      vi.stubGlobal('fetch', async () => new Response(null, { status }))
      await expect(readEmbeddedTracks(proxyAccess, { name: 'film.mkv', sizeBytes: 16 })).rejects.toThrow(String(status))
    }
  })
})

describe('how long a stored video runs [spec: downloads/tasks/archive/fake-film-saved-by-drive]', () => {
  const lengthOf = async (bytes: Buffer, name: string) => {
    const calls = serve(bytes)
    return { length: await readVideoLengthMs(proxyAccess, { name, sizeBytes: bytes.length }), calls }
  }
  const float64 = (value: number) => {
    const bytes = Buffer.alloc(8)
    bytes.writeDoubleBE(value)
    return bytes
  }
  const matroska = (...children: Buffer[]) =>
    join(element(0x1a45dfa3, Buffer.alloc(4)), element(0x18538067, join(...children)), Buffer.alloc(64))
  const box = (type: string, body: Buffer) => {
    const size = Buffer.alloc(4)
    size.writeUInt32BE(body.length + 8)
    return join(size, type, body)
  }
  const mvhd = (timescale: number, ticks: number) => {
    const body = Buffer.alloc(100)
    body.writeUInt32BE(timescale, 12)
    body.writeUInt32BE(ticks, 16)
    return box('mvhd', body)
  }

  it('reads a Matroska file’s length by its own time scale', async () => {
    const info = element(0x1549a966, join(uint(0x2ad7b1, 1_000_000), element(0x4489, float64(1_440_000))))
    expect((await lengthOf(matroska(element(0xec, Buffer.alloc(20)), info), 'film.mkv')).length).toBe(1_440_000)
  })

  it('does not guess when a Matroska file gives no length', async () => {
    const info = element(0x1549a966, uint(0x2ad7b1, 1_000_000))
    expect((await lengthOf(matroska(info), 'film.mkv')).length).toBeNull()
    expect((await lengthOf(matroska(element(0x1f43b675, Buffer.alloc(20)), info), 'film.mkv')).length).toBeNull()
  })

  it('reads an MP4 file’s length past its media data, without reading that data', async () => {
    const media = 40 * 1024 * 1024
    const bytes = join(box('ftyp', Buffer.alloc(8)), box('mdat', Buffer.alloc(media)), box('moov', mvhd(600, 864_000)))
    const { length, calls } = await lengthOf(bytes, 'film.mp4')
    expect(length).toBe(1_440_000)
    expect(calls.reduce((sum, { start, end }) => sum + end - start + 1, 0)).toBeLessThan(media / 10)
  })

  it('does not guess when an MP4 file has no header that gives a length', async () => {
    const start = box('ftyp', Buffer.alloc(8))
    expect((await lengthOf(join(start, box('moov', box('udta', Buffer.alloc(40)))), 'film.mp4')).length).toBeNull()
    expect((await lengthOf(join(start, box('mdat', Buffer.alloc(40))), 'film.mp4')).length).toBeNull()
    expect((await lengthOf(join(start, box('moov', mvhd(0, 100))), 'film.mp4')).length).toBeNull()
  })

  it('reads nothing of a file that is no video container it knows', async () => {
    expect(await lengthOf(Buffer.alloc(100), 'film.avi')).toEqual({ length: null, calls: [] })
  })
})
