import { describe, expect, it } from 'vitest'
import { piecesToCheck } from './checked-pieces'
import type { StreamLayout } from './download-stream'

const MiB = 1024 * 1024

function layout(pieceLength: number, lengths: number[]): StreamLayout {
  const totalLength = lengths.reduce((sum, length) => sum + length, 0)
  let offset = 0
  const files = lengths.map((length, fileIdx) => {
    const file = { fileIdx, path: `Pack/${fileIdx}.mkv`, offset, length }
    offset += length
    return file
  })
  return { pieceLength, pieceCount: Math.ceil(totalLength / pieceLength), totalLength, files }
}

const first = () => 0
const last = () => 0.999

describe('the pieces a saved file is checked by [spec: downloads/hash-cache/torrents/torrent-needs-check]', () => {
  it('are pieces that hold nothing of the files beside it', () => {
    const pack = layout(100, [250, 480, 270])
    expect(piecesToCheck(pack, pack.files[1], first)).toEqual([
      { index: 3, range: { start: 50, end: 149 } },
      { index: 4, range: { start: 150, end: 249 } },
      { index: 5, range: { start: 250, end: 349 } },
    ])
    expect(piecesToCheck(pack, pack.files[1], last).map(({ index }) => index)).toEqual([6, 5, 4])
  })

  it('include the short piece at the end of the torrent', () => {
    const pack = layout(100, [250, 20])
    expect(piecesToCheck(pack, pack.files[1], first)).toEqual([])
    const single = layout(100, [40])
    expect(piecesToCheck(single, single.files[0], first)).toEqual([{ index: 0, range: { start: 0, end: 39 } }])
  })

  it('are fewer when they are large, and none when one is too large to read', () => {
    const count = (pieceMiB: number) => {
      const film = layout(pieceMiB * MiB, [pieceMiB * MiB * 10])
      return piecesToCheck(film, film.files[0], Math.random).length
    }
    expect([1, 4, 8, 16, 32, 64].map(count)).toEqual([3, 3, 1, 1, 0, 0])
  })
})
