import type { MediaFileQuality } from '@shared/types/library'
import type { AvailabilityDownload, MediaFileTech, MediaVersion, TitleAvailability } from '@shared/types/views'
import { browserCanPlay } from '@/shared/lib/playability'

export type TitleAction =
  | { kind: 'play'; version: MediaVersion }
  | { kind: 'playExternal'; version: MediaVersion }
  | { kind: 'playNow'; download: AvailabilityDownload; progress: number | null }
  | { kind: 'arriving'; progress: number | null }
  | { kind: 'awaitingApproval' }
  | { kind: 'awaitingRelease' }
  | { kind: 'get' }

export function chosenVersion(
  versions: readonly MediaVersion[],
  versionId?: string | null,
  canPlay: (version: MediaVersion) => boolean = canPlayInBrowser,
): MediaVersion | undefined {
  return versions.find((version) => version.id === versionId) ?? versions.find(canPlay) ?? versions[0]
}

export function canPlayInBrowser(version: Pick<MediaVersion, 'tech'>): boolean {
  return browserCanPlay(version.tech)
}

export function titleAction(
  availability: TitleAvailability | undefined,
  versionId?: string | null,
  canPlay: (version: MediaVersion) => boolean = canPlayInBrowser,
): TitleAction {
  if (!availability) return { kind: 'get' }
  switch (availability.state) {
    case 'available': {
      const version = chosenVersion(availability.versions, versionId, canPlay)
      if (!version) return { kind: 'get' }
      return canPlay(version) ? { kind: 'play', version } : { kind: 'playExternal', version }
    }
    case 'downloading': {
      const playable = availability.downloads.find((download) => download.playable && download.links)
      if (playable) return { kind: 'playNow', download: playable, progress: playable.progress }
      return { kind: 'arriving', progress: availability.downloads[0]?.progress ?? null }
    }
    case 'requested': {
      const request = availability.requests[0]
      return request?.status === 'approved' ? { kind: 'awaitingRelease' } : { kind: 'awaitingApproval' }
    }
    default:
      return { kind: 'get' }
  }
}

const resolutionLabels: Record<string, string> = {
  '2160p': '4K',
  '1080p': '1080p',
  '720p': '720p',
  '480p': '480p',
  '360p': '360p',
}

const sourceLabels: Record<string, string> = {
  remux: 'REMUX',
  bdmv: 'BDMV',
  'uhd-bluray': 'UHD BluRay',
  bluray: 'BluRay',
  dcprip: 'DCPRip',
  webdl: 'WEB-DL',
  webrip: 'WEBRip',
  hdtv: 'HDTV',
  hdrip: 'HDRip',
}

export function resolutionLabel(quality: MediaFileQuality, tech?: MediaFileTech): string | null {
  const resolution = resolutionLabels[quality.resolution]
  if (!resolution) return tech?.hdr ? 'HDR' : null
  return tech?.hdr ? `${resolution} HDR` : resolution
}

export function sourceLabel(quality: MediaFileQuality): string | null {
  return sourceLabels[quality.source] ?? null
}

export function qualityLabel(quality: MediaFileQuality, tech?: MediaFileTech): string {
  return [resolutionLabel(quality, tech), sourceLabel(quality)].filter(Boolean).join(' · ')
}

export function iinaUrl(address: string): string {
  return `iina://open?url=${encodeURIComponent(address)}`
}

export function percent(progress: number | null): string | null {
  if (progress === null) return null
  return `${Math.max(0, Math.min(100, Math.floor(progress * 100)))}%`
}
