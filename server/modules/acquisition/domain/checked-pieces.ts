import { type ByteRange, pieceSize, type StreamFile, type StreamLayout } from './download-stream'

const MiB = 1024 * 1024
const PIECES = 3
const READ_BUDGET_BYTES = 12 * MiB
const MAX_PIECE_BYTES = 16 * MiB

export interface CheckedPiece {
  index: number
  range: ByteRange
}

export interface FilePlacement {
  sourcePath: string
  path: string
  fileName: string
  contentType: string
  sizeBytes: number
  fileIdx: number | null
}

export interface TorrentLookUp {
  placement: FilePlacement
  fileCount: number
  pieces: (CheckedPiece & { sha1: string })[]
}

// [spec: downloads/hash-cache/torrents/torrent-needs-check]
export function piecesToCheck(layout: StreamLayout, file: StreamFile, random: () => number): CheckedPiece[] {
  const { pieceLength } = layout
  if (pieceLength > MAX_PIECE_BYTES) return []
  const end = file.offset + file.length
  const whole: number[] = []
  for (let index = Math.ceil(file.offset / pieceLength); index < layout.pieceCount; index++) {
    if (index * pieceLength + pieceSize(layout, index) > end) break
    whole.push(index)
  }
  const wanted = Math.min(PIECES, Math.max(1, Math.floor(READ_BUDGET_BYTES / pieceLength)), whole.length)
  return Array.from({ length: wanted }, () => {
    const [index] = whole.splice(Math.floor(random() * whole.length), 1)
    const start = index * pieceLength - file.offset
    return { index, range: { start, end: start + pieceSize(layout, index) - 1 } }
  })
}
