import { MAX_LYRICS_BYTES } from '@shared/lyrics'

export interface AudioEvidence {
  title?: string
  artists?: string[]
  album?: string
  durationMs?: number
  isrcs?: string[]
  lyrics?: string
}

export const LYRICS_BYTES = MAX_LYRICS_BYTES

const LYRICS_KEYS = new Set(['LYRICS', 'UNSYNCEDLYRICS'])

function addLyrics(tags: AudioEvidence, value: string) {
  const text = value.replace(/\r\n?/g, '\n').trim()
  if (!text || text.length > LYRICS_BYTES || /(?![\n\t])[\p{Cc}\p{Cs}\uFFFD]/u.test(text)) return
  tags.lyrics ??= text
}

export function addTag(tags: AudioEvidence, key: string, value: string) {
  if (LYRICS_KEYS.has(key.toUpperCase())) return addLyrics(tags, value)
  const text = value.trim()
  if (!text || text.length > 512 || /[\p{Cc}\p{Cs}\uFFFD]/u.test(text)) return
  switch (key.toUpperCase()) {
    case 'TITLE':
      tags.title ??= text
      break
    case 'ALBUM':
      tags.album ??= text
      break
    case 'ARTIST':
    case 'ARTISTS':
      tags.artists ??= []
      append(tags.artists, text)
      break
    case 'ISRC':
      for (const code of text.split(/[;,]/)) {
        const isrc = code.trim().toUpperCase()
        if (/^[A-Z]{2}-?[A-Z0-9]{3}-?\d{2}-?\d{5}$/.test(isrc)) {
          tags.isrcs ??= []
          append(tags.isrcs, isrc.replaceAll('-', ''))
        }
      }
  }
}

function append(list: string[], value: string) {
  if (list.length < 16 && !list.includes(value)) list.push(value)
}

export function duration(tags: AudioEvidence, samples: number, rate: number) {
  const ms = Math.round((samples * 1000) / rate)
  if (ms > 0 && ms <= 24 * 60 * 60 * 1000) tags.durationMs = ms
}
