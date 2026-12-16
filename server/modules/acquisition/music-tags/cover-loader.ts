import { fetchNeteaseCoverBytes } from '@server/modules/library'
import type { MusicFileCover } from './types.ts'

export const MAX_EMBEDDED_MUSIC_COVER_BYTES = 64 * 1024

const NETEASE_COVER_DIMENSIONS = [600, 500, 400, 300, 200, 130]

export async function fetchNeteaseMusicCover(value: string): Promise<MusicFileCover> {
  const bytes = await fetchNeteaseCoverBytes(value, {
    dimensions: NETEASE_COVER_DIMENSIONS,
    maxBytes: MAX_EMBEDDED_MUSIC_COVER_BYTES,
  })
  return { mimeType: detectCoverMimeType(bytes), bytes }
}

function detectCoverMimeType(bytes: Uint8Array): MusicFileCover['mimeType'] {
  if (bytes.byteLength >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg'
  if (
    bytes.byteLength >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return 'image/png'
  }
  if (
    bytes.byteLength >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return 'image/webp'
  }
  throw new Error('Music cover is not a supported JPEG, PNG, or WebP image.')
}
