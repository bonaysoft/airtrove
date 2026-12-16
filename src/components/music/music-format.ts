import { type AirMetaKind, airMetaIdOf, isAirMetaId, isMusicBrainzId, parseEditionKey } from '@shared/media-key'
import type { MusicChartItem } from '@shared/types/metadata'

function idOf(key: string, kind: AirMetaKind): string | null {
  if (isAirMetaId(key)) return key
  if (isMusicBrainzId(key)) return `mb-${key.toLowerCase()}`
  return airMetaIdOf(key, kind)
}

export function albumPath(key: string): string {
  const edition = parseEditionKey(key)
  if (edition) return `/music/editions/${edition}`
  return `/music/albums/${idOf(key, 'album') ?? encodeURIComponent(key)}`
}

export function songPath(songKey: string | null | undefined): string | null {
  const id = songKey ? idOf(songKey, 'song') : null
  return id ? `/music/songs/${id}` : null
}

export function artistPath(artistKey: string): string {
  return `/music/artists/${idOf(artistKey, 'artist') ?? encodeURIComponent(artistKey)}`
}

const CHART_PAGES = { track: 'songs', album: 'albums', artist: 'artists' } as const
const CHART_KINDS = { track: 'song', album: 'album', artist: 'artist' } as const

export function chartItemPath(item: Pick<MusicChartItem, 'resourceType' | 'pageKey'>): string {
  const section = CHART_PAGES[item.resourceType]
  const id = airMetaIdOf(item.pageKey, CHART_KINDS[item.resourceType])
  if (id) return `/music/${section}/${id}`
  if (parseEditionKey(item.pageKey)) return albumPath(item.pageKey)
  const [provider, , sourceId] = item.pageKey.split(':')
  if (provider === 'listenbrainz' && isMusicBrainzId(sourceId)) return `/music/${section}/${sourceId}`
  return `/music/${section}/${provider && sourceId ? `${provider}-${encodeURIComponent(sourceId)}` : encodeURIComponent(item.pageKey)}`
}

export function albumSaveKey(pageKey: string): string | null {
  return airMetaIdOf(pageKey, 'album') ? pageKey : null
}

export function formatClock(seconds: number): string {
  const whole = Number.isFinite(seconds) && seconds > 0 ? Math.round(seconds) : 0
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, '0')}`
}

export function totalMinutes(durationMs: number): number {
  return Math.round(durationMs / 60_000)
}

export function formatLabel(format: string): string {
  return format.toUpperCase()
}

export function resolutionLabel(track: { bitDepth: number | null; sampleRateHz: number | null }): string | null {
  const parts = [
    track.bitDepth ? `${track.bitDepth}-bit` : null,
    track.sampleRateHz ? `${Number((track.sampleRateHz / 1000).toFixed(1))} kHz` : null,
  ].filter(Boolean)
  return parts.length > 0 ? parts.join(' / ') : null
}

export function albumQualityLabel(
  formats: readonly string[],
  tracks: ReadonlyArray<{ bitDepth: number | null; sampleRateHz: number | null }>,
): string | null {
  const counts = new Map<string, number>()
  for (const track of tracks) {
    const label = resolutionLabel(track)
    if (label) counts.set(label, (counts.get(label) ?? 0) + 1)
  }
  const resolution = [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null
  const label = [formats.map(formatLabel).join(' / '), resolution].filter(Boolean).join(' ')
  return label || null
}
