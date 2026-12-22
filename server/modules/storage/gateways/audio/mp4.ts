import type { AudioSample, RangeSample } from './sample'
import { type AudioEvidence, addTag, duration, LYRICS_BYTES } from './tags'

export interface Box {
  type: string
  start: number
  end: number
}

export async function* boxes(file: RangeSample, parent: Box) {
  let offset = parent.start
  for (let i = 0; i < 256 && offset + 8 <= parent.end; i++) {
    const header = await file.read(offset, 8)
    if (!header) return
    const type = header.toString('latin1', 4)
    let size = header.readUInt32BE()
    let start = offset + 8
    if (size === 1) {
      const extended = await file.read(start, 8)
      if (!extended) return
      size = Number(extended.readBigUInt64BE())
      start += 8
    }
    if (!size) size = parent.end - offset
    offset += size
    if (offset < start || offset > parent.end) return
    yield { type, start, end: offset }
  }
}

const fields = new Map([
  ['©nam', 'title'],
  ['©ART', 'artist'],
  ['©alb', 'album'],
  ['©lyr', 'lyrics'],
  ['----', 'custom'],
])

async function items(file: AudioSample, tags: AudioEvidence, list: Box) {
  for await (const item of boxes(file, list)) {
    let field = fields.get(item.type)
    if (!field) continue
    for await (const part of boxes(file, item)) {
      const size = part.end - part.start
      if (size <= 4 || size > (field === 'lyrics' ? LYRICS_BYTES : 4096)) continue
      const data = await file.read(part.start, size)
      if (!data) return
      if (field === 'custom' && part.type === 'name' && data.toString('utf8', 4).toUpperCase() === 'ISRC')
        field = 'isrc'
      if (part.type === 'data' && size > 8 && data.readUInt32BE() === 1) addTag(tags, field, data.toString('utf8', 8))
    }
  }
}

async function metadata(file: AudioSample, tags: AudioEvidence, box: Box) {
  for await (const child of boxes(file, { ...box, start: box.start + 4 })) {
    if (child.type === 'ilst') return items(file, tags, child)
  }
}

export async function readMp4(file: AudioSample, tags: AudioEvidence) {
  for await (const box of boxes(file, { type: '', start: 0, end: file.size })) {
    if (box.type !== 'moov') continue
    for await (const child of boxes(file, box)) {
      if (child.type === 'mvhd' && child.end - child.start >= 20) {
        const head = await file.read(child.start, Math.min(32, child.end - child.start))
        if (head?.[0] === 0 && head.readUInt32BE(16) !== 0xffffffff)
          duration(tags, head.readUInt32BE(16), head.readUInt32BE(12))
        if (head?.[0] === 1 && head.length === 32)
          duration(tags, Number(head.readBigUInt64BE(24)), head.readUInt32BE(20))
      }
      if (child.type === 'meta') await metadata(file, tags, child)
      if (child.type === 'udta') {
        for await (const entry of boxes(file, child)) {
          if (entry.type === 'meta') await metadata(file, tags, entry)
        }
      }
    }
    return
  }
}
