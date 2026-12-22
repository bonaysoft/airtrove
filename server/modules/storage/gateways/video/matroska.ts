import type { EmbeddedTrack } from '@shared/types/library'
import type { RangeSample } from '../audio/sample'
import { normalizeLanguage, normalizeTitle } from './normalize'

const ID_EBML = 0x1a45dfa3
const ID_SEGMENT = 0x18538067
const ID_SEEK_HEAD = 0x114d9b74
const ID_SEEK = 0x4dbb
const ID_SEEK_ID = 0x53ab
const ID_SEEK_POSITION = 0x53ac
const ID_TRACKS = 0x1654ae6b
const ID_TRACK_ENTRY = 0xae
const ID_TRACK_TYPE = 0x83
const ID_FLAG_DEFAULT = 0x88
const ID_FLAG_FORCED = 0x55aa
const ID_LANGUAGE = 0x22b59c
const ID_LANGUAGE_BCP47 = 0x22b59d
const ID_NAME = 0x536e
const ID_CLUSTER = 0x1f43b675

const MAX_TRACKS = 200
const MAX_TITLE_BYTES = 4096

interface Element {
  id: number
  size: number | null
  start: number
  next: number | null
}

interface RawTrack {
  type: number
  language: string
  title: string | null
  isDefault: boolean
  isForced: boolean
}

function vintLength(first: number, max: number): number {
  for (let length = 1; length <= max; length++) {
    if (first & (0x80 >> (length - 1))) return length
  }
  return 0
}

async function headerAt(file: RangeSample, offset: number, limit: number): Promise<Element | null> {
  const available = Math.min(12, limit - offset, file.size - offset)
  if (available < 2) return null
  const bytes = await file.read(offset, available)
  if (!bytes || bytes.length < 2) return null
  const idLength = vintLength(bytes[0] as number, 4)
  if (!idLength || idLength > bytes.length) return null
  const id = bytes.readUIntBE(0, idLength)
  const sizeOffset = idLength
  if (sizeOffset >= bytes.length) return null
  const sizeLength = vintLength(bytes[sizeOffset] as number, 8)
  if (!sizeLength || sizeOffset + sizeLength > bytes.length) return null
  let size = BigInt((bytes[sizeOffset] as number) & (0xff >> sizeLength))
  for (let i = 1; i < sizeLength; i++) size = (size << 8n) | BigInt(bytes[sizeOffset + i] as number)
  const unknown = size === (1n << BigInt(7 * sizeLength)) - 1n
  const start = offset + sizeOffset + sizeLength
  if (!unknown && BigInt(start) + size > BigInt(limit)) return null
  return {
    id,
    size: unknown ? null : Number(size),
    start,
    next: unknown ? null : start + Number(size),
  }
}

async function uintAt(file: RangeSample, element: Element): Promise<number | null> {
  if (element.size === null || element.size > 8) return null
  if (element.size === 0) return 0
  const data = await file.read(element.start, element.size)
  if (!data) return null
  let value = 0n
  for (const byte of data) value = (value << 8n) | BigInt(byte)
  return value > BigInt(Number.MAX_SAFE_INTEGER) ? null : Number(value)
}

async function stringAt(file: RangeSample, element: Element, maxBytes: number): Promise<string | null> {
  if (element.size === null) return null
  const length = Math.min(element.size, maxBytes)
  if (length === 0) return ''
  const data = await file.read(element.start, length)
  if (!data) return null
  return data.toString('utf8').replace(/\0+$/u, '')
}

async function parseTrackEntry(file: RangeSample, entry: Element): Promise<RawTrack | null> {
  if (entry.size === null || entry.next === null) return null
  const end = entry.next
  let offset = entry.start
  let type = 0
  let language: string | null = null
  let bcp47: string | null = null
  let title: string | null = null
  let isDefault = true
  let isForced = false
  while (offset < end) {
    const child = await headerAt(file, offset, end)
    if (!child || child.size === null || child.next === null || child.next > end) return null
    switch (child.id) {
      case ID_TRACK_TYPE: {
        const value = await uintAt(file, child)
        if (value === null) return null
        type = value
        break
      }
      case ID_FLAG_DEFAULT: {
        const value = await uintAt(file, child)
        if (value === null) return null
        isDefault = value !== 0
        break
      }
      case ID_FLAG_FORCED: {
        const value = await uintAt(file, child)
        if (value === null) return null
        isForced = value !== 0
        break
      }
      case ID_LANGUAGE: {
        const value = await stringAt(file, child, 256)
        if (value === null) return null
        language = value
        break
      }
      case ID_LANGUAGE_BCP47: {
        const value = await stringAt(file, child, 256)
        if (value === null) return null
        bcp47 = value
        break
      }
      case ID_NAME: {
        const value = await stringAt(file, child, MAX_TITLE_BYTES)
        if (value === null) return null
        title = value
        break
      }
      default:
        break
    }
    offset = child.next
  }
  if (offset !== end) return null
  return { type, language: bcp47 || language || 'eng', title, isDefault, isForced }
}

async function parseTracks(file: RangeSample, tracks: Element): Promise<EmbeddedTrack[] | null> {
  if (tracks.size === null || tracks.next === null) return null
  const end = tracks.next
  const result: EmbeddedTrack[] = []
  const counts = { audio: 0, subtitle: 0 }
  let offset = tracks.start
  while (offset < end) {
    const child = await headerAt(file, offset, end)
    if (!child || child.size === null || child.next === null || child.next > end) return null
    if (child.id === ID_TRACK_ENTRY) {
      const parsed = await parseTrackEntry(file, child)
      if (!parsed) return null
      const kind = parsed.type === 2 ? 'audio' : parsed.type === 17 ? 'subtitle' : null
      if (kind) {
        counts[kind]++
        if (result.length < MAX_TRACKS) {
          result.push({
            kind,
            index: counts[kind],
            language: normalizeLanguage(parsed.language),
            title: normalizeTitle(parsed.title),
            isDefault: parsed.isDefault,
            isForced: parsed.isForced,
          })
        }
      }
    }
    offset = child.next
  }
  return offset === end ? result : null
}

async function parseSeek(file: RangeSample, seek: Element): Promise<{ id: number; position: number } | null> {
  if (seek.size === null || seek.next === null) return null
  const end = seek.next
  let offset = seek.start
  let id: number | null = null
  let position: number | null = null
  while (offset < end) {
    const child = await headerAt(file, offset, end)
    if (!child || child.size === null || child.next === null || child.next > end) return null
    if (child.id === ID_SEEK_ID) {
      if (child.size < 1 || child.size > 4) return null
      const bytes = await file.read(child.start, child.size)
      if (!bytes) return null
      id = bytes.readUIntBE(0, child.size)
    } else if (child.id === ID_SEEK_POSITION) {
      const value = await uintAt(file, child)
      if (value === null) return null
      position = value
    }
    offset = child.next
  }
  if (offset !== end || id === null || position === null) return null
  return { id, position }
}

async function seekTracksPosition(file: RangeSample, seekHead: Element, segmentStart: number): Promise<number | null> {
  if (seekHead.size === null || seekHead.next === null) return null
  const end = seekHead.next
  let offset = seekHead.start
  let found: number | null = null
  while (offset < end) {
    const child = await headerAt(file, offset, end)
    if (!child || child.size === null || child.next === null || child.next > end) return null
    if (child.id === ID_SEEK) {
      const seek = await parseSeek(file, child)
      if (!seek) return null
      if (seek.id === ID_TRACKS) found = segmentStart + seek.position
    }
    offset = child.next
  }
  return offset === end ? found : null
}

export async function readMatroska(file: RangeSample): Promise<EmbeddedTrack[] | null> {
  const ebml = await headerAt(file, 0, file.size)
  if (!ebml || ebml.id !== ID_EBML || ebml.size === null || ebml.next === null) return null
  const segment = await headerAt(file, ebml.next, file.size)
  if (!segment || segment.id !== ID_SEGMENT) return null
  const segmentStart = segment.start
  const segmentEnd = segment.next ?? file.size
  let offset = segmentStart
  let seekPosition: number | null = null
  let jumped = false
  while (offset < segmentEnd) {
    const child = await headerAt(file, offset, segmentEnd)
    if (!child) return null
    if (child.id === ID_TRACKS) return parseTracks(file, child)
    if (child.id === ID_SEEK_HEAD) {
      const found = await seekTracksPosition(file, child, segmentStart)
      if (found !== null) seekPosition = found
    } else if (child.id === ID_CLUSTER) {
      if (seekPosition === null || jumped || seekPosition <= offset) return null
      jumped = true
      offset = seekPosition
      continue
    }
    if (child.next === null || child.next > segmentEnd) return null
    offset = child.next
  }
  return null
}
