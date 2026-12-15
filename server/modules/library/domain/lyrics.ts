export const LYRICS_MISSING_RETRY_MS = 7 * 24 * 60 * 60 * 1000
export const LYRICS_FAILED_RETRY_MS = 60 * 60 * 1000

export function lyricsStem(key: string): string {
  const slash = key.lastIndexOf('/')
  const dot = key.lastIndexOf('.')
  return (dot > slash + 1 ? key.slice(0, dot) : key).toLowerCase()
}

export function sidecarLyricsKey(key: string): string | null {
  const slash = key.lastIndexOf('/')
  const dot = key.lastIndexOf('.')
  return dot > slash + 1 ? `${key.slice(0, dot)}.lrc` : null
}

export function isLyricsFile(key: string): boolean {
  return /\.lrc$/i.test(key)
}
