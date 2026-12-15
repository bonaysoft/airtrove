import { trackNameKey } from '@shared/music-names'
import type { AlbumTrack } from './music-file'

export interface AlbumTrackItem {
  id: string
  discNumber: number
  trackNumber: number | null
  title: string
  recordingKey: string | null
  held: boolean
}

export interface AlignedTrackItem extends AlbumTrackItem {
  durationMs?: number | null
  changed: boolean
}

export interface AlbumAlignment {
  items: AlignedTrackItem[]
  missing: AlbumTrack[]
}

export function alignAlbumTracks(items: readonly AlbumTrackItem[], tracks: readonly AlbumTrack[]): AlbumAlignment {
  const taken = new Map<AlbumTrack, AlbumTrackItem>()
  const placed = new Set<string>()
  const take = (track: AlbumTrack, item: AlbumTrackItem) => {
    taken.set(track, item)
    placed.add(item.id)
  }

  for (const track of tracks) {
    if (!track.recordingKey) continue
    const item = items.find((candidate) => !placed.has(candidate.id) && candidate.recordingKey === track.recordingKey)
    if (item) take(track, item)
  }
  for (const track of tracks) {
    if (taken.has(track)) continue
    const names = new Set([track.title, ...(track.names ?? [])].map(trackNameKey).filter(Boolean))
    const named = items.filter((item) => !placed.has(item.id) && names.has(trackNameKey(item.title)))
    const [item] = named.sort(
      (a, b) =>
        Number(b.held) - Number(a.held) ||
        Number(isAt(b, track)) - Number(isAt(a, track)) ||
        Number(a.recordingKey !== null) - Number(b.recordingKey !== null),
    )
    if (item) take(track, item)
  }

  const trackOf = new Map([...taken].map(([track, item]) => [item.id, track]))
  return {
    items: items.map((item): AlignedTrackItem => {
      const track = trackOf.get(item.id)
      if (!track) return { ...item, trackNumber: null, changed: item.trackNumber !== null }
      return {
        ...item,
        discNumber: track.discNumber,
        trackNumber: track.trackNumber,
        title: track.title,
        durationMs: track.durationMs,
        changed: !isAt(item, track) || item.title !== track.title,
      }
    }),
    missing: tracks.filter((track) => !taken.has(track)),
  }
}

function isAt(item: AlbumTrackItem, track: AlbumTrack): boolean {
  return item.discNumber === track.discNumber && item.trackNumber === track.trackNumber
}
