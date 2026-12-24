import type { MediaFileTech } from '@shared/types/views'
import { inJellyfinDesktop } from '@/shared/lib/jellyfin-desktop'

export type CanPlayType = (type: string) => string

const CONTAINER_TYPES: Record<string, string> = {
  mp4: 'video/mp4',
  webm: 'video/webm',
  mkv: 'video/x-matroska',
  mov: 'video/quicktime',
}

const VIDEO_CODECS: Record<string, string | null> = {
  h264: 'avc1.640028',
  hevc: 'hvc1.2.4.L153.B0',
  av1: 'av01.0.08M.08',
  vp9: 'vp09.00.40.08',
  vc1: null,
  mpeg2: null,
}
const DOLBY_VISION = 'dvh1.08.06'

const AUDIO_CODECS: Record<string, string | null> = {
  aac: 'mp4a.40.2',
  mp3: 'mp4a.69',
  ac3: 'ac-3',
  eac3: 'ec-3',
  opus: 'opus',
  flac: 'flac',
  truehd: null,
  dts: null,
  'dts-hd': null,
}

let probe: HTMLVideoElement | null = null

function documentCanPlayType(type: string): string {
  if (typeof document === 'undefined') return ''
  probe ??= document.createElement('video')
  return probe.canPlayType(type)
}

export function browserCanPlay(
  tech: MediaFileTech,
  canPlayType: CanPlayType = documentCanPlayType,
  desktop: boolean = inJellyfinDesktop(),
): boolean {
  if (desktop) return true
  const mime = tech.container ? CONTAINER_TYPES[tech.container] : undefined
  if (!mime) return false
  const codecs: string[] = []
  if (tech.videoCodec) {
    const video = tech.hdr === 'dv' && tech.videoCodec === 'hevc' ? DOLBY_VISION : VIDEO_CODECS[tech.videoCodec]
    if (!video) return false
    codecs.push(video)
  }
  if (tech.audioCodec) {
    const audio = AUDIO_CODECS[tech.audioCodec]
    if (!audio) return false
    codecs.push(audio)
  }
  const type = codecs.length ? `${mime}; codecs="${codecs.join(', ')}"` : mime
  return canPlayType(type) !== ''
}

const VIDEO_LABELS: Record<string, string> = {
  h264: 'H.264',
  hevc: 'HEVC',
  av1: 'AV1',
  vp9: 'VP9',
  vc1: 'VC-1',
  mpeg2: 'MPEG-2',
}
const HDR_LABELS: Record<string, string> = { dv: 'Dolby Vision', 'hdr10+': 'HDR10+', hdr10: 'HDR10', hlg: 'HLG' }
const AUDIO_LABELS: Record<string, string> = {
  truehd: 'TrueHD',
  'dts-hd': 'DTS-HD',
  dts: 'DTS',
  eac3: 'E-AC-3',
  ac3: 'AC-3',
  flac: 'FLAC',
  opus: 'Opus',
  aac: 'AAC',
  mp3: 'MP3',
}

export function techLabel(tech: MediaFileTech): string {
  const video = tech.videoCodec
    ? [VIDEO_LABELS[tech.videoCodec] ?? tech.videoCodec.toUpperCase(), tech.bitDepth ? `${tech.bitDepth}bit` : null]
        .filter(Boolean)
        .join(' ')
    : null
  const audio = tech.audioCodec
    ? [AUDIO_LABELS[tech.audioCodec] ?? tech.audioCodec.toUpperCase(), tech.audioChannels].filter(Boolean).join(' ')
    : null
  return [
    tech.container?.toUpperCase(),
    video,
    tech.hdr ? (HDR_LABELS[tech.hdr] ?? tech.hdr.toUpperCase()) : null,
    audio,
  ]
    .filter(Boolean)
    .join(' · ')
}
