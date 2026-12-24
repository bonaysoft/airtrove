import { describe, expect, it } from 'vitest'
import { httpRangeReader, parseChpl, readM4bChapters } from './m4b-chapters'

function atom(type: string, body: Uint8Array): Uint8Array {
  const out = new Uint8Array(8 + body.length)
  new DataView(out.buffer).setUint32(0, out.length)
  out.set(
    [...type].map((c) => c.charCodeAt(0)),
    4,
  )
  out.set(body, 8)
  return out
}

function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0))
  let offset = 0
  for (const part of parts) {
    out.set(part, offset)
    offset += part.length
  }
  return out
}

function chpl(chapters: Array<[number, string]>): Uint8Array {
  const parts: Uint8Array[] = [new Uint8Array([1, 0, 0, 0, 0, 0, 0, 0, chapters.length])]
  for (const [seconds, title] of chapters) {
    const name = new TextEncoder().encode(title)
    const entry = new Uint8Array(9 + name.length)
    new DataView(entry.buffer).setBigUint64(0, BigInt(seconds * 10_000_000))
    entry[8] = name.length
    entry.set(name, 9)
    parts.push(entry)
  }
  return concat(...parts)
}

describe('M4B chapters', () => {
  it('reads the Nero chapter list with byte ranges, skipping the audio [spec: books/reading/listen]', async () => {
    const file = concat(
      atom('ftyp', new Uint8Array(12)),
      atom('mdat', new Uint8Array(4096)),
      atom(
        'moov',
        concat(
          atom('mvhd', new Uint8Array(20)),
          atom(
            'udta',
            atom(
              'chpl',
              chpl([
                [754, '红岸之一'],
                [0, 'Prologue'],
              ]),
            ),
          ),
        ),
      ),
    )
    const reads: Array<[number, number]> = []
    const chapters = await readM4bChapters(async (offset, length) => {
      reads.push([offset, length])
      return offset < file.length ? file.subarray(offset, offset + length) : null
    })
    expect(chapters).toEqual([
      { title: 'Prologue', start: 0 },
      { title: '红岸之一', start: 754 },
    ])
    expect(reads.every(([, length]) => length < 4096)).toBe(true)
  })

  it('names no chapters for a file without a list, or one it cannot read', async () => {
    const plain = concat(atom('ftyp', new Uint8Array(12)), atom('moov', atom('mvhd', new Uint8Array(20))))
    expect(await readM4bChapters(async (o, l) => plain.subarray(o, o + l))).toEqual([])
    expect(await readM4bChapters(async () => null)).toEqual([])
    expect(await readM4bChapters(async () => Promise.reject(new Error('net')))).toEqual([])
    expect(parseChpl(new Uint8Array([0, 0, 0, 0]))).toEqual([])
  })

  it('refuses a server that ignores the range', async () => {
    const calls: Array<string | null> = []
    globalThis.fetch = (async (_url: string, init: RequestInit) => {
      calls.push(new Headers(init.headers).get('Range'))
      return calls.length === 1
        ? new Response(new Uint8Array([1, 2]), { status: 206 })
        : new Response('all', { status: 200 })
    }) as typeof fetch
    const read = httpRangeReader('/file')
    expect(await read(0, 16)).toEqual(new Uint8Array([1, 2]))
    expect(await read(16, 16)).toBeNull()
    expect(calls).toEqual(['bytes=0-15', 'bytes=16-31'])
  })
})
