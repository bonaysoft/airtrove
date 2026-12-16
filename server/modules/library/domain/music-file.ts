import { matchTrackName } from '@shared/music-names'
import type { MusicExternalId } from '@shared/types/metadata'
import { extensionOf, fileNameOf, stemOf } from './scan-path'

const AUDIO_EXTENSIONS = new Set(['flac', 'mp3', 'm4a', 'aac', 'ogg', 'oga', 'opus', 'wav', 'alac', 'ape', 'wv', 'dsf'])

export interface AlbumTrack {
  names?: readonly string[]
  artists?: readonly string[]
  discNumber: number
  trackNumber: number
  title: string
  songKey: string | null
  externalIds?: MusicExternalId[]
  durationMs: number | null
}

export interface AudioResolution {
  bitDepth: number | null
  sampleRateHz: number | null
}

const LOSSLESS_FORMATS = new Set(['flac', 'alac', 'm4a', 'wav', 'ape', 'wv', 'dsf'])

const BIT_DEPTH = '(16|24|32)'
const SAMPLE_RATE_KHZ = '(44\\.1|48|88\\.2|96|176\\.4|192|352\\.8|384)'
const PAIR = new RegExp(
  `(?<![\\d.])${BIT_DEPTH}[\\s_]*(?:bits?)?[\\s_]*[-/][\\s_]*${SAMPLE_RATE_KHZ}(?:[\\s_]*khz)?(?![\\d.])`,
  'i',
)
const BITS = new RegExp(`(?<![\\d.])${BIT_DEPTH}[\\s_-]?bits?(?![a-z])`, 'i')
const RATE = new RegExp(`(?<![\\d.])${SAMPLE_RATE_KHZ}[\\s_-]?khz(?![a-z])`, 'i')

export function readAudioResolution(format: string, ...names: Array<string | null>): AudioResolution {
  const none = { bitDepth: null, sampleRateHz: null }
  if (!LOSSLESS_FORMATS.has(format)) return none
  for (const name of names) {
    if (!name) continue
    const pair = name.match(PAIR)
    if (pair) return { bitDepth: Number(pair[1]), sampleRateHz: toHz(pair[2]) }
    const bits = name.match(BITS)
    const rate = name.match(RATE)
    if (bits || rate) {
      return { bitDepth: bits ? Number(bits[1]) : null, sampleRateHz: rate ? toHz(rate[1]) : null }
    }
  }
  return none
}

function toHz(khz: string): number {
  return Math.round(Number(khz) * 1000)
}

export function isAudioFile(fileName: string, contentType: string | null): boolean {
  if (contentType?.startsWith('audio/')) return true
  return AUDIO_EXTENSIONS.has(extensionOf(fileName))
}

export function audioFormat(fileName: string): string {
  return extensionOf(fileName) || 'audio'
}

export function readTrackPosition(path: string): { discNumber: number | null; trackNumber: number } | null {
  const segments = path.replaceAll('\\', '/').split('/')
  const name = stemOf(segments.at(-1) ?? '')
  const folderDisc = segments
    .slice(0, -1)
    .reverse()
    .map((part) => part.match(/(?:^|[\s._-])(?:cd|disc|disk)[\s._-]*(\d{1,2})(?!\d)/i))
    .find(Boolean)
  const disc = folderDisc ? Number(folderDisc[1]) : null
  const discTrack = name.match(/^(\d{1,2})[-.](\d{1,3})(?!\d)/)
  if (discTrack) return { discNumber: Number(discTrack[1]), trackNumber: Number(discTrack[2]) }
  const leading = name.match(/^(?:track[\s._-]*)?(\d{1,3})(?!\d)/i)
  if (leading) return { discNumber: disc, trackNumber: Number(leading[1]) }
  const inner = name.match(/\s-\s(\d{1,3})(?:\s*[-.]\s*|\s+)\S/)
  if (inner) return { discNumber: disc, trackNumber: Number(inner[1]) }
  return null
}

export function readTrackTitle(fileName: string): string {
  const name = stemOf(fileName.replaceAll('\\', '/').split('/').at(-1) ?? '')
    .replace(/_/g, ' ')
    .trim()
  const numbered = name.match(/^(?:track[\s.-]*)?(?:\d{1,2}[-.])?\d{1,3}(?:\s*[-.)]\s*|\s+)(.+)$/i)
  if (numbered) return numbered[1].trim()
  const inner = name.match(/\s-\s\d{1,3}(?:\s*[-.]\s*|\s+)(.+)$/)
  if (inner) return inner[1].trim()
  return name
}

const POSITION_ONLY = /^(?:track[\s._-]*)?(?:\d{1,2}[-.])?\d{1,3}$/iu

interface PlaceOptions {
  artists?: readonly string[]
  recording?: { key: string; title: string }
  allowNumber?: boolean
}

export function placeAudioFile(
  path: string,
  tracks: readonly AlbumTrack[],
  options: PlaceOptions = {},
): (AlbumTrack & { format: string }) | null {
  const fileName = fileNameOf(path)
  const stem = stemOf(fileName).normalize('NFKC').replaceAll('_', ' ').trim()
  const numbered = POSITION_ONLY.test(stem)
  if (numbered && !options.allowNumber) return null
  const title = stem
    .replace(/^(.+?\s+[-–—]\s+)\d{1,3}\s+[-–—]\s+(?=\S)/u, '$1')
    .replace(/^(?:track[\s.-]*)?(?:\d{1,2}[-.])?\d{1,3}(?:\s*[-–—.)]\s*|\s+)(?=\S)/iu, '')
  const track = pickTrack(title, readTrackPosition(path), numbered, tracks, options)
  return track ? { ...track, format: audioFormat(fileName) } : null
}

export function placeTaggedAudio(
  tags: { title: string; discNumber?: number; trackNumber?: number },
  tracks: readonly AlbumTrack[],
  options: Omit<PlaceOptions, 'allowNumber'> = {},
): AlbumTrack | null {
  const position = tags.trackNumber ? { discNumber: tags.discNumber ?? null, trackNumber: tags.trackNumber } : null
  return pickTrack(tags.title.normalize('NFKC').trim(), position, false, tracks, options)
}

function pickTrack(
  title: string,
  position: { discNumber: number | null; trackNumber: number } | null,
  numbered: boolean,
  tracks: readonly AlbumTrack[],
  { artists = [], recording }: PlaceOptions,
): AlbumTrack | null {
  const atPosition = (track: AlbumTrack) =>
    position !== null &&
    track.trackNumber === position.trackNumber &&
    (position.discNumber === null || track.discNumber === position.discNumber)
  const named = tracks.filter((track) => matchTrackName({ title, artists, positionMatched: atPosition(track) }, track))
  const alias =
    recording &&
    named.length === 0 &&
    matchTrackName({ title, artists, positionMatched: false }, { title: recording.title })
  const matching = (numbered || alias ? tracks : named).filter((track) => !recording || track.songKey === recording.key)
  const candidates = !numbered && matching.length === 1 ? matching : matching.filter(atPosition)
  return candidates.length === 1 ? candidates[0]! : null
}
