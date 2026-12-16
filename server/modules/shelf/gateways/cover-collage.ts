import { fetchNeteaseCoverBytes, isNeteaseCoverUrl, readResponseBytes } from '@server/modules/library'
import type { CoverCollage } from '../ports'

const SIDE = 600
const CELL = SIDE / 2
const CELLS = [
  { left: 0, top: 0 },
  { left: CELL, top: 0 },
  { left: 0, top: CELL },
  { left: CELL, top: CELL },
]

const COVER_BYTES = 1024 * 1024
const COVER_TIMEOUT_MS = 5000
const NETEASE_COVER_DIMENSIONS = [CELL, 200, 130]

export const PLAYLIST_COVERS_PATH = '/api/playlist-covers'

export function createCoverCollage(input: {
  images: ImagesBinding | undefined
  origin: string | undefined
  fetchFn?: typeof fetch
}): CoverCollage {
  const fetchFn = input.fetchFn ?? fetch
  return {
    async addressOf(listId, sources) {
      if (!input.origin) return null
      return new URL(`${PLAYLIST_COVERS_PATH}/${listId}/${await digest(sources)}.jpg`, input.origin).toString()
    },

    isAddressOf(url, listId) {
      return url.includes(`${PLAYLIST_COVERS_PATH}/${listId}/`)
    },

    async compose(sources) {
      const images = input.images
      if (!images) return unavailable('no-binding')
      try {
        const covers = (await Promise.all(sources.map((source) => read(fetchFn, source)))).filter(
          (cover): cover is ArrayBuffer => cover !== null,
        )
        const [first] = covers
        if (!first) return unavailable('no-cover-readable')
        const square = (bytes: ArrayBuffer, side: number) =>
          images.input(stream(bytes)).transform({ width: side, height: side, fit: 'cover' })
        let canvas = square(first, SIDE)
        if (covers.length > 1) {
          CELLS.forEach((cell, index) => {
            canvas = canvas.draw(square(covers[index % covers.length] as ArrayBuffer, CELL), cell)
          })
        }
        return (await canvas.output({ format: 'image/jpeg' })).response()
      } catch (error) {
        return unavailable('images-error', error)
      }
    },
  }
}

async function read(fetchFn: typeof fetch, source: string): Promise<ArrayBuffer | null> {
  const signal = AbortSignal.timeout(COVER_TIMEOUT_MS)
  try {
    if (isNeteaseCoverUrl(source)) {
      return buffer(
        await fetchNeteaseCoverBytes(source, { dimensions: NETEASE_COVER_DIMENSIONS, maxBytes: COVER_BYTES, signal }),
      )
    }
    const response = await fetchFn(source, { signal })
    if (!response.ok) {
      await response.body?.cancel()
      return unreadable(source, `HTTP ${response.status}`)
    }
    const bytes = await readResponseBytes(response, COVER_BYTES)
    return bytes ? buffer(bytes) : unreadable(source, `over ${COVER_BYTES} bytes`)
  } catch (error) {
    return unreadable(source, String(error))
  }
}

function buffer(bytes: Uint8Array): ArrayBuffer {
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer
}

function unreadable(source: string, error: string): null {
  console.warn(JSON.stringify({ event: 'playlist_cover.cover_unreadable', source, error }))
  return null
}

function stream(bytes: ArrayBuffer): ReadableStream<Uint8Array> {
  return new Response(bytes).body as ReadableStream<Uint8Array>
}

async function digest(sources: readonly string[]): Promise<string> {
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(sources.join('\n'))))
  return [...hash.slice(0, 8)].map((byte) => byte.toString(16).padStart(2, '0')).join('')
}

function unavailable(reason: string, error?: unknown): null {
  console.warn(
    JSON.stringify({
      event: 'playlist_cover.collage_unavailable',
      reason,
      ...(error ? { code: (error as { code?: number }).code ?? null, error: String(error) } : {}),
    }),
  )
  return null
}
