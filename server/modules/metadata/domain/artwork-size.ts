// [spec: music/library/card-artwork-size]
const IDENTITY_ARTWORK_PATH = /^\/api\/music\/(?:albums\/[0-9a-f-]{36}\/cover|artists\/[0-9a-f-]{36}\/portrait)$/i

const LARGEST_ARTWORK_SIZE = 1200
const ARTWORK_SIZES = [250, 400, 640, LARGEST_ARTWORK_SIZE] as const

export function artworkAtSize(url: string, size: number): string {
  const parsed = URL.parse(url)
  if (!parsed || !IDENTITY_ARTWORK_PATH.test(parsed.pathname)) return url
  parsed.searchParams.set('size', String(size))
  return parsed.toString()
}

export function artworkSizeForWidth(width: number): number | null {
  if (!Number.isFinite(width) || width <= 0) return null
  return ARTWORK_SIZES.find((size) => size >= width) ?? LARGEST_ARTWORK_SIZE
}
