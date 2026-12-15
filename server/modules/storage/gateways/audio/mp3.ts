import { Buffer } from 'node:buffer'
import type { AudioSample } from './sample'
import { type AudioEvidence, addTag, duration, LYRICS_BYTES } from './tags'

const fields = new Map([
  ['TIT2', 'title'],
  ['TT2', 'title'],
  ['TPE1', 'artist'],
  ['TP1', 'artist'],
  ['TALB', 'album'],
  ['TAL', 'album'],
  ['TSRC', 'isrc'],
  ['TRC', 'isrc'],
  ['TXXX', 'custom'],
  ['TXX', 'custom'],
  ['USLT', 'lyrics'],
  ['ULT', 'lyrics'],
])

function syncSafe(bytes: Buffer, start: number) {
  let size = 0
  for (const byte of bytes.subarray(start, start + 4)) {
    if (byte > 127) return -1
    size = size * 128 + byte
  }
  return size
}

function decodeText(encoding: number, bytes: Buffer): string | undefined {
  if (encoding === 0) return bytes.toString('latin1')
  if (encoding === 3) return bytes.toString('utf8')
  let data = Buffer.from(bytes)
  if (encoding > 2 || data.length < 2 || data.length % 2) return
  const bom = data.readUInt16BE()
  if (encoding === 1 && bom !== 0xfeff && bom !== 0xfffe) return
  if (encoding === 1) data = data.subarray(2)
  if (encoding === 2 || bom === 0xfeff) data.swap16()
  return data.toString('utf16le')
}

function lyricsFrame(tags: AudioEvidence, frame: Buffer) {
  const encoding = frame[0]
  const wide = encoding === 1 || encoding === 2
  let end = 4
  while (end < frame.length && (wide ? frame[end] || frame[end + 1] : frame[end])) end += wide ? 2 : 1
  const text = decodeText(encoding, frame.subarray(Math.min(frame.length, end + (wide ? 2 : 1))))
  if (text) addTag(tags, 'lyrics', text.replace(/\0+$/, ''))
}

function textFrame(tags: AudioEvidence, field: string, frame: Buffer) {
  if (field === 'lyrics') return lyricsFrame(tags, frame)
  const text = decodeText(frame[0], frame.subarray(1))
  if (text === undefined) return
  const values = text.split('\0', 17)
  if (field === 'custom') {
    if (values.shift()?.toUpperCase() !== 'ISRC') return
    field = 'isrc'
  }
  for (const value of values) addTag(tags, field, value)
}

async function id3(file: AudioSample, tags: AudioEvidence, version: number, flags: number, end: number) {
  if (version < 4 && flags & 0x80) return
  let offset = 10
  if (flags & 0x40) {
    if (version === 2 || end < 14) return
    const extended = await file.read(offset, 4)
    if (!extended) return
    const size = version === 4 ? syncSafe(extended, 0) : 4 + extended.readUInt32BE()
    if (size < 6) return
    offset += size
  }
  const headerSize = version === 2 ? 6 : 10
  for (let i = 0; i < 512 && offset + headerSize <= end; i++) {
    const header = await file.read(offset, headerSize)
    if (!header) return
    const name = header.toString('latin1', 0, version === 2 ? 3 : 4)
    if (!/^[A-Z0-9]+$/.test(name)) return
    const length =
      version === 2 ? header.readUIntBE(3, 3) : version === 3 ? header.readUInt32BE(4) : syncSafe(header, 4)
    offset += headerSize
    if (length <= 0 || offset + length > end) return
    const field = fields.get(name)
    if (field && length <= (field === 'lyrics' ? LYRICS_BYTES : 4096) && !header[9] && !(flags & 0x80)) {
      const frame = await file.read(offset, length)
      if (frame) textFrame(tags, field, frame)
    }
    offset += length
  }
}

export async function readMp3(file: AudioSample, tags: AudioEvidence, header: Buffer) {
  let offset = 0
  if (header.toString('latin1', 0, 3) === 'ID3') {
    const version = header[3]
    const size = syncSafe(header, 6)
    if (version < 2 || version > 4 || size < 0 || size + 10 > file.size) return
    await id3(file, tags, version, header[5], size + 10)
    offset = size + 10 + (version === 4 && header[5] & 0x10 ? 10 : 0)
  }

  const frame = await file.read(offset, Math.min(192, file.size - offset))
  if (!frame || frame.length < 54 || frame[0] !== 0xff || (frame[1] & 0xe6) !== 0xe2) return
  const version = (frame[1] >> 3) & 3
  const bitrate = frame[2] >> 4
  const baseRate = [44100, 48000, 32000][(frame[2] >> 2) & 3]
  if (version === 1 || !baseRate || bitrate === 0 || bitrate === 15) return
  const rate = baseRate / (version === 3 ? 1 : version === 2 ? 2 : 4)
  const mono = frame[3] >> 6 === 3
  const xing = 4 + (version === 3 ? (mono ? 17 : 32) : mono ? 9 : 17)
  const marker = frame.toString('latin1', xing, xing + 4)
  let frames: number
  let bytes = file.size - offset
  let padding = 0
  if (marker === 'Xing' || marker === 'Info') {
    const flags = frame.readUInt32BE(xing + 4)
    if (!(flags & 1)) return
    frames = frame.readUInt32BE(xing + 8)
    if (flags & 2) bytes = frame.readUInt32BE(xing + 12)
    const encoder = xing + 12 + (flags & 2 ? 4 : 0) + (flags & 4 ? 100 : 0) + (flags & 8 ? 4 : 0)
    if (encoder + 24 <= frame.length && /^(LAME|Lavc|Lavf)/.test(frame.toString('latin1', encoder, encoder + 4))) {
      const gap = frame.readUIntBE(encoder + 21, 3)
      padding = (gap >>> 12) + (gap & 4095)
    }
  } else if (frame.toString('latin1', 36, 40) === 'VBRI' && frame.readUInt16BE(40) === 1) {
    bytes = frame.readUInt32BE(46)
    frames = frame.readUInt32BE(50)
  } else return
  const samples = frames * (version === 3 ? 1152 : 576)
  const kbps = (bytes * 8 * rate) / (samples * 1000)
  if (bytes > file.size - offset || kbps < (version === 3 ? 31 : 7) || kbps > (version === 3 ? 325 : 165)) return
  duration(tags, samples - padding, rate)
}
