export interface PlaylistEntry {
  url: string | null
  playlist: boolean
}

const URI_ATTRIBUTE = /URI="([^"]*)"/
const PLAYLIST_TAGS = new Set(['EXT-X-MEDIA', 'EXT-X-I-FRAME-STREAM-INF', 'EXT-X-RENDITION-REPORT'])

function visit(text: string, base: string, replace: (entry: PlaylistEntry, index: number) => string): string {
  let index = 0
  let variant = false
  return text
    .split(/\r?\n/)
    .map((line) => {
      const trimmed = line.trim()
      if (!trimmed) return line
      if (trimmed.startsWith('#')) {
        const tag = /^#([A-Z0-9-]+)/.exec(trimmed)?.[1] ?? ''
        if (tag === 'EXT-X-STREAM-INF') variant = true
        const uri = URI_ATTRIBUTE.exec(trimmed)?.[1]
        if (uri === undefined) return line
        const entry = { url: resolve(uri, base), playlist: PLAYLIST_TAGS.has(tag) }
        return line.replace(URI_ATTRIBUTE, `URI="${replace(entry, index++)}"`)
      }
      const entry = { url: resolve(trimmed, base), playlist: variant }
      variant = false
      return replace(entry, index++)
    })
    .join('\n')
}

function resolve(uri: string, base: string): string | null {
  const url = URL.parse(uri, base)
  return url?.protocol === 'https:' ? url.href : null
}

export function rewritePlaylist(text: string, base: string, link: (index: number) => string): string {
  return visit(text, base, (_entry, index) => link(index))
}

export function playlistEntry(text: string, base: string, index: number): PlaylistEntry | null {
  let found: PlaylistEntry | null = null
  visit(text, base, (entry, at) => {
    if (at === index) found = entry
    return ''
  })
  return found
}
