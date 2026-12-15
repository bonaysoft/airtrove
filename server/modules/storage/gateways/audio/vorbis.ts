import type { Buffer } from 'node:buffer'
import type { AudioSample } from './sample'
import { type AudioEvidence, addTag, duration, LYRICS_BYTES } from './tags'

function comments(tags: AudioEvidence, data: Buffer) {
  if (data.length < 8) return
  let offset = 4 + data.readUInt32LE(0)
  if (offset + 4 > data.length) return
  const count = data.readUInt32LE(offset)
  offset += 4
  for (let i = 0; i < Math.min(count, 512) && offset + 4 <= data.length; i++) {
    const length = data.readUInt32LE(offset)
    offset += 4
    if (offset + length > data.length) return
    if (length <= LYRICS_BYTES) {
      const entry = data.toString('utf8', offset, offset + length)
      const separator = entry.indexOf('=')
      if (separator > 0) addTag(tags, entry.slice(0, separator), entry.slice(separator + 1))
    }
    offset += length
  }
}

export async function readFlac(file: AudioSample, tags: AudioEvidence) {
  const info = await file.read(4, 38)
  if (!info || (info[0] & 127) !== 0 || info.readUIntBE(1, 3) !== 34) return
  const rate = info.readUIntBE(14, 3) >>> 4
  const samples = info.readUIntBE(17, 5) % 2 ** 36
  duration(tags, samples, rate)
  if (info[0] & 128) return
  let offset = 42
  for (let i = 0; i < 128; i++) {
    const block = await file.read(offset, 4)
    if (!block) return
    const length = block.readUIntBE(1, 3)
    offset += 4
    if (offset + length > file.size) return
    if ((block[0] & 127) === 4) {
      const data = await file.read(offset, Math.min(length, LYRICS_BYTES))
      if (data) comments(tags, data)
      return
    }
    if (block[0] & 128) return
    offset += length
  }
}

export async function readOgg(file: AudioSample, tags: AudioEvidence) {
  const head = await file.read(0, file.window)
  if (!head || head.length < 48 || head[4] !== 0 || head[5] !== 2 || head[26] !== 1) return
  const opus = head.toString('latin1', 28, 36) === 'OpusHead'
  const flac = head[27] === 51 && head.toString('latin1', 28, 33) === '\x7fFLAC'
  const vorbis = head[27] === 30 && head.toString('latin1', 28, 35) === '\x01vorbis'
  if (!vorbis && !flac && !(opus && head[27] >= 19)) return
  if (flac && head.length < 79) return
  const rate = opus ? 48000 : flac ? head.readUIntBE(55, 3) >>> 4 : head.readUInt32LE(40)
  const skip = opus ? head.readUInt16LE(38) : 0
  const serial = head.readUInt32LE(14)
  const page = head.subarray(28 + head[27])
  if (page.length < 28 || page.toString('latin1', 0, 4) !== 'OggS' || page[5] & 1 || page.readUInt32LE(14) !== serial)
    return
  const segments = page.subarray(27, 27 + page[26])
  let size = 0
  for (const segment of segments) {
    size += segment
    if (segment < 255) break
  }
  const start = 27 + segments.length
  const packet = page.subarray(start, start + size)
  const prefix = opus ? 'OpusTags' : '\x03vorbis'
  if (flac) {
    if (packet.length < 4 || (packet[0] & 127) !== 4 || packet.readUIntBE(1, 3) !== size - 4) return
    comments(tags, packet.subarray(4))
  } else {
    if (packet.toString('latin1', 0, prefix.length) !== prefix) return
    comments(tags, packet.subarray(prefix.length))
  }

  const length = Math.min(27 + 255 + 255 * 255, Math.floor(file.size / 2) - file.window)
  const tail = await file.read(file.size - length, length)
  if (!tail) return
  const end = tail.lastIndexOf('OggS')
  if (end < 0 || end + 27 > tail.length || !(tail[end + 5] & 4) || tail.readUInt32LE(end + 14) !== serial) return
  const lacing = tail.subarray(end + 27, end + 27 + tail[end + 26])
  if (end + 27 + tail[end + 26] + lacing.reduce((sum, byte) => sum + byte, 0) !== tail.length) return
  duration(tags, Number(tail.readBigUInt64LE(end + 6)) - skip, rate)
}
