import { readBoundedBody } from '@server/kernel/bounded-body'

const MAX_TORRENT_BYTES = 10 * 1024 * 1024
const text = new TextDecoder()

type Bencoded = Uint8Array<ArrayBuffer> | number | Bencoded[] | Map<string, Bencoded>

export async function readTorrentBytes(response: Response): Promise<Uint8Array<ArrayBuffer>> {
  const bytes = new Uint8Array(await readBoundedBody(response, MAX_TORRENT_BYTES))
  if (bytes[0] !== 100 || bytes.at(-1) !== 101) throw new Error('Invalid torrent file.')
  return bytes
}

export async function magnetFromTorrent(response: Response, sourceUrl: string): Promise<string> {
  const bytes = await readTorrentBytes(response)
  const reader = new BencodeReader(bytes)
  const metainfo = reader.read()
  const info = metainfo instanceof Map ? metainfo.get('info') : undefined
  const pieces = info instanceof Map ? info.get('pieces') : undefined
  if (
    !(metainfo instanceof Map) ||
    !reader.encodedInfo ||
    reader.offset !== bytes.length ||
    !(pieces instanceof Uint8Array) ||
    pieces.length % 20 !== 0
  ) {
    throw new Error('Invalid BitTorrent v1 metainfo.')
  }

  const hash = new Uint8Array(await crypto.subtle.digest('SHA-1', reader.encodedInfo))
  const hex = Array.from(hash, (byte) => byte.toString(16).padStart(2, '0')).join('')
  const params = new URLSearchParams({ xs: sourceUrl })
  const trackers = new Set(links(metainfo.get('announce-list')))
  if (trackers.size === 0) {
    for (const tracker of links(metainfo.get('announce'))) trackers.add(tracker)
  }
  for (const tracker of trackers) params.append('tr', tracker)
  for (const webSeed of links(metainfo.get('url-list'))) params.append('ws', webSeed)
  return `magnet:?xt=urn:btih:${hex}&${params}`
}

function links(value: Bencoded | undefined): string[] {
  if (Array.isArray(value)) return value.flatMap(links)
  return value instanceof Uint8Array ? [text.decode(value)] : []
}

class BencodeReader {
  offset = 0
  encodedInfo?: Uint8Array<ArrayBuffer>
  private remainingValues = 100_000

  constructor(private readonly bytes: Uint8Array<ArrayBuffer>) {}

  read(depth = 0): Bencoded {
    if (depth > 64 || --this.remainingValues < 0) throw new Error('Torrent metainfo is too complex.')
    switch (String.fromCharCode(this.bytes[this.offset])) {
      case 'd': {
        this.offset++
        const fields = new Map<string, Bencoded>()
        while (this.bytes[this.offset] !== 101) {
          const key = text.decode(this.string())
          const start = this.offset
          fields.set(key, this.read(depth + 1))
          if (depth === 0 && key === 'info') this.encodedInfo = this.bytes.subarray(start, this.offset)
        }
        this.offset++
        return fields
      }
      case 'l': {
        this.offset++
        const values: Bencoded[] = []
        while (this.bytes[this.offset] !== 101) values.push(this.read(depth + 1))
        this.offset++
        return values
      }
      case 'i':
        this.offset++
        return this.integer(101)
      default:
        return this.string()
    }
  }

  private string(): Uint8Array<ArrayBuffer> {
    const length = this.integer(58)
    const start = this.offset
    this.offset += length
    if (length < 0 || this.offset > this.bytes.length) throw new Error('Invalid bencoded string.')
    return this.bytes.subarray(start, this.offset)
  }

  private integer(terminator: number): number {
    const start = this.offset
    if (this.bytes[this.offset] === 45) this.offset++
    const firstDigit = this.offset
    while (this.bytes[this.offset] >= 48 && this.bytes[this.offset] <= 57) this.offset++
    if (this.offset === firstDigit || this.bytes[this.offset] !== terminator)
      throw new Error('Invalid bencoded integer.')
    return Number(text.decode(this.bytes.subarray(start, this.offset++)))
  }
}
