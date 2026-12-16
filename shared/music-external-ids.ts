import type { MusicExternalId } from './types/metadata'

type MusicBrainzType = 'artist' | 'recording' | 'release-group'

export function musicBrainzId(ids: readonly MusicExternalId[] | undefined, type: MusicBrainzType): string | null {
  return ids?.find((entry) => entry.source === 'musicbrainz' && entry.type === type)?.id ?? null
}

export function withMusicBrainzId(
  type: MusicBrainzType,
  id: string | null | undefined,
  ids: MusicExternalId[] = [],
): MusicExternalId[] {
  if (!id) return ids
  return [
    { source: 'musicbrainz', type, id },
    ...ids.filter((entry) => entry.source !== 'musicbrainz' || entry.type !== type || entry.id !== id),
  ]
}
