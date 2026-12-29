import { Buffer } from 'node:buffer'
import type { EmbeddedTrack } from '@shared/types/library'
import { type Box, boxes } from '../audio/mp4'
import type { RangeSample } from '../audio/sample'
import { normalizeLanguage, normalizeTitle } from './normalize'

class IncompleteContainer extends Error {}

const AUDIO_HANDLERS = new Set(['soun'])
const SUBTITLE_HANDLERS = new Set(['sbtl', 'subt', 'text', 'subp', 'clcp'])
const MAX_TRACKS = 200
const MAX_TITLE_BYTES = 4096
const MAX_CHAPTER_BYTES = 4096

interface Mp4Track {
  id: number | null
  handler: string
  language: string
  title: string | null
  isDefault: boolean
  chapters: number[]
}

async function* children(file: RangeSample, parent: Box): AsyncGenerator<Box> {
  let lastEnd = parent.start
  for await (const box of boxes(file, parent)) {
    lastEnd = box.end
    yield box
  }
  if (parent.end - lastEnd >= 8) throw new IncompleteContainer()
}

async function payload(file: RangeSample, box: Box, max: number): Promise<Buffer> {
  const length = Math.min(box.end - box.start, max)
  if (length <= 0) return Buffer.alloc(0)
  const data = await file.read(box.start, length)
  if (!data) throw new IncompleteContainer()
  return data
}

function decodePackedLanguage(code: number): string {
  if (code < 0x400 || code === 0x7fff) return 'und'
  const chars = [((code >> 10) & 0x1f) + 0x60, ((code >> 5) & 0x1f) + 0x60, (code & 0x1f) + 0x60]
  return String.fromCharCode(...chars)
}

async function parseTrak(file: RangeSample, trak: Box): Promise<Mp4Track> {
  let id: number | null = null
  let isDefault = false
  let handler = ''
  let mdhdLanguage = 'und'
  let elngLanguage: string | null = null
  let title: string | null = null
  const chapters: number[] = []

  for await (const child of children(file, trak)) {
    if (child.type === 'tkhd') {
      const data = await payload(file, child, 24)
      if (data.length < 4) throw new IncompleteContainer()
      isDefault = (data.readUIntBE(1, 3) & 1) !== 0
      const version = data[0]
      if (version === 1) {
        if (data.length < 24) throw new IncompleteContainer()
        id = data.readUInt32BE(20)
      } else if (version === 0) {
        if (data.length < 16) throw new IncompleteContainer()
        id = data.readUInt32BE(12)
      } else {
        throw new IncompleteContainer()
      }
    } else if (child.type === 'tref') {
      for await (const entry of children(file, child)) {
        if (entry.type !== 'chap') continue
        const data = await payload(file, entry, MAX_CHAPTER_BYTES)
        for (let offset = 0; offset + 4 <= data.length; offset += 4) chapters.push(data.readUInt32BE(offset))
      }
    } else if (child.type === 'mdia') {
      for await (const entry of children(file, child)) {
        if (entry.type === 'hdlr') {
          const data = await payload(file, entry, 12)
          if (data.length < 12) throw new IncompleteContainer()
          handler = data.toString('latin1', 8, 12)
        } else if (entry.type === 'mdhd') {
          const data = await payload(file, entry, 34)
          if (data.length < 4) throw new IncompleteContainer()
          const version = data[0]
          if (version === 0) {
            if (data.length < 22) throw new IncompleteContainer()
            mdhdLanguage = decodePackedLanguage(data.readUInt16BE(20))
          } else if (version === 1) {
            if (data.length < 34) throw new IncompleteContainer()
            mdhdLanguage = decodePackedLanguage(data.readUInt16BE(32))
          } else {
            throw new IncompleteContainer()
          }
        } else if (entry.type === 'elng') {
          const data = await payload(file, entry, 256)
          if (data.length === 0) throw new IncompleteContainer()
          const text = data.length >= 4 && data.readUInt32BE(0) === 0 ? data.subarray(4) : data
          const value = text.toString('utf8').replace(/\0+$/u, '')
          if (value) elngLanguage = value
        }
      }
    } else if (child.type === 'udta') {
      try {
        for await (const entry of children(file, child)) {
          if (entry.type !== 'name') continue
          const data = await payload(file, entry, MAX_TITLE_BYTES)
          const value = data.toString('utf8')
          title = value.includes('\uFFFD') ? null : value
        }
      } catch (error) {
        if (!(error instanceof IncompleteContainer)) throw error
        title = null
      }
    }
  }

  return {
    id,
    handler,
    language: elngLanguage ?? mdhdLanguage,
    title,
    isDefault,
    chapters,
  }
}

export async function readMp4Tracks(file: RangeSample): Promise<EmbeddedTrack[] | null> {
  try {
    let moov: Box | null = null
    for await (const box of boxes(file, { type: '', start: 0, end: file.size })) {
      if (box.type === 'moov') {
        moov = box
        break
      }
    }
    if (!moov) return null
    const tracks: Mp4Track[] = []
    for await (const child of children(file, moov)) {
      if (child.type === 'trak') tracks.push(await parseTrak(file, child))
    }
    const chapterIds = new Set<number>()
    for (const track of tracks) for (const id of track.chapters) chapterIds.add(id)
    const result: EmbeddedTrack[] = []
    const counts = { audio: 0, subtitle: 0 }
    for (const track of tracks) {
      if (track.id !== null && chapterIds.has(track.id)) continue
      const kind = AUDIO_HANDLERS.has(track.handler)
        ? 'audio'
        : SUBTITLE_HANDLERS.has(track.handler)
          ? 'subtitle'
          : null
      if (!kind) continue
      if (result.length >= MAX_TRACKS) break
      counts[kind]++
      result.push({
        kind,
        index: counts[kind],
        language: normalizeLanguage(track.language),
        title: normalizeTitle(track.title),
        isDefault: track.isDefault,
        isForced: false,
      })
    }
    return result
  } catch (error) {
    if (error instanceof IncompleteContainer) return null
    throw error
  }
}

export async function readMp4Length(file: RangeSample): Promise<number | null> {
  for await (const moov of boxes(file, { type: '', start: 0, end: file.size })) {
    if (moov.type !== 'moov') continue
    for await (const box of boxes(file, moov)) {
      if (box.type !== 'mvhd') continue
      const data = await file.read(box.start, Math.min(box.end - box.start, 32))
      if (!data) return null
      const isLong = data[0] === 1
      if (data.length < (isLong ? 32 : 20)) return null
      const timescale = data.readUInt32BE(isLong ? 20 : 12)
      const ticks = isLong ? Number(data.readBigUInt64BE(24)) : data.readUInt32BE(16)
      const isUnknown = !isLong && ticks === 0xffffffff
      return timescale > 0 && ticks > 0 && !isUnknown ? Math.round((ticks * 1000) / timescale) : null
    }
    return null
  }
  return null
}
