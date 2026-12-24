export interface FileChapter {
  title: string
  start: number
}

export type RangeReader = (offset: number, length: number) => Promise<Uint8Array | null>

const MAX_ATOMS = 64
const CHPL_UNITS_PER_SECOND = 10_000_000

export async function readM4bChapters(read: RangeReader): Promise<FileChapter[]> {
  try {
    const moov = await findAtom(read, 0, Number.POSITIVE_INFINITY, 'moov')
    if (!moov) return []
    const udta = await findAtom(read, moov.bodyStart, moov.end, 'udta')
    if (!udta) return []
    const chpl = await findAtom(read, udta.bodyStart, udta.end, 'chpl')
    if (!chpl || !Number.isFinite(chpl.end)) return []
    const body = await read(chpl.bodyStart, chpl.end - chpl.bodyStart)
    return body ? parseChpl(body) : []
  } catch {
    return []
  }
}

export function parseChpl(body: Uint8Array): FileChapter[] {
  const view = new DataView(body.buffer, body.byteOffset, body.byteLength)
  let offset = 4
  if (body[0] === 1) offset += 4
  if (offset >= body.length) return []
  const count = body[offset]
  offset += 1
  const decoder = new TextDecoder()
  const chapters: FileChapter[] = []
  for (let i = 0; i < count && offset + 9 <= body.length; i += 1) {
    const start = Number(view.getBigUint64(offset)) / CHPL_UNITS_PER_SECOND
    const length = body[offset + 8]
    offset += 9
    if (offset + length > body.length) break
    const title = decoder.decode(body.subarray(offset, offset + length)).trim()
    offset += length
    chapters.push({ title, start })
  }
  return chapters.sort((a, b) => a.start - b.start)
}

interface Atom {
  bodyStart: number
  end: number
}

async function findAtom(read: RangeReader, from: number, to: number, type: string): Promise<Atom | null> {
  let offset = from
  for (let i = 0; i < MAX_ATOMS && offset + 8 <= to; i += 1) {
    const header = await read(offset, 16)
    if (!header || header.length < 8) return null
    const view = new DataView(header.buffer, header.byteOffset, header.byteLength)
    const size32 = view.getUint32(0)
    const name = String.fromCharCode(header[4], header[5], header[6], header[7])
    let headerSize = 8
    let size = size32
    if (size32 === 1) {
      if (header.length < 16) return null
      size = Number(view.getBigUint64(8))
      headerSize = 16
    } else if (size32 === 0) {
      size = Number.POSITIVE_INFINITY
    }
    if (size < headerSize) return null
    if (name === type) return { bodyStart: offset + headerSize, end: offset + size }
    offset += size
  }
  return null
}

export function httpRangeReader(url: string): RangeReader {
  return async (offset, length) => {
    const response = await fetch(url, {
      credentials: 'include',
      headers: { Range: `bytes=${offset}-${offset + length - 1}` },
    })
    if (response.status !== 206) {
      await response.body?.cancel()
      return null
    }
    return new Uint8Array(await response.arrayBuffer())
  }
}
