import { type ByteRange, pieceSize, type StreamFile, type StreamLayout } from './download-stream'

const MiB = 1024 * 1024
const PIECES = 3
const READ_BUDGET_BYTES = 12 * MiB
const MAX_PIECE_BYTES = 32 * MiB

export interface CheckedPiece {
  index: number
  range: ByteRange
}

// [spec: downloads/hash-cache/torrent-needs-check]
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
