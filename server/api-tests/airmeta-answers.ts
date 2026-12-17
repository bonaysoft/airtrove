export const mb = (mbid: string) => `mb-${mbid}`

export function identity(id: string, aliases: string[] = []) {
  return { id, kind: 'album', aliases, source: 'musicbrainz', upstream: true, externalIds: [] }
}

export function artistAnswer(
  id: string,
  name: string,
  options: { imageUrl?: string | null; mbid?: string | null; requestedId?: string } = {},
) {
  const imageUrl = options.imageUrl ?? null
  return {
    airmetaId: id,
    identity: identity(id),
    mbid: options.mbid === undefined ? (id.startsWith('mb-') ? id.slice(3) : null) : options.mbid,
    requestedId: options.requestedId ?? id,
    name,
    type: null,
    country: null,
    disambiguation: null,
    beginYear: null,
    endYear: null,
    genres: [],
    imageUrl,
    thumbnailUrl: null,
    imageSource: imageUrl ? 'deezer' : null,
    backgroundUrl: null,
    biography: null,
    links: { deezerId: null, wikidataId: null },
    members: [],
    groups: [],
    listens: null,
    degraded: false,
  }
}

export interface AnswerTrack {
  position: number
  title: string
  discNumber?: number
  song: string | null
  recording?: string | null
  length?: number | null
  isrcs?: string[]
}

export interface AlbumAnswer {
  id: string
  requestedId?: string
  aliases?: string[]
  releaseGroup?: string | null
  title: string
  artist: { id: string; name: string }
  firstReleaseDate?: string | null
  primaryType?: string | null
  secondaryTypes?: string[]
  genres?: string[]
  release?: { mbid: string; title?: string; date?: string | null; formats?: string[] } | null
  imageUrl?: string | null
  tracks: AnswerTrack[]
}

export function albumAnswer(album: AlbumAnswer) {
  const releaseGroup =
    album.releaseGroup === undefined ? (album.id.startsWith('mb-') ? album.id.slice(3) : null) : album.releaseGroup
  const release = album.release
    ? {
        mbid: album.release.mbid,
        title: album.release.title ?? album.title,
        date: album.release.date ?? album.firstReleaseDate ?? null,
        country: 'XW',
        status: 'Official',
      }
    : null
  const discs = [...new Set(album.tracks.map((track) => track.discNumber ?? 1))]
  return {
    airmetaId: album.id,
    identity: identity(album.id, album.aliases ?? []),
    requestedId: album.requestedId ?? album.id,
    releaseGroup,
    title: album.title,
    names: [],
    aliases: [],
    disambiguation: null,
    artist: album.artist.name,
    artists: [
      {
        airmetaId: album.artist.id,
        mbid: album.artist.id.startsWith('mb-') ? album.artist.id.slice(3) : null,
        name: album.artist.name,
        joinPhrase: '',
      },
    ],
    firstReleaseDate: album.firstReleaseDate ?? null,
    primaryType: album.primaryType ?? 'Album',
    secondaryTypes: album.secondaryTypes ?? [],
    genres: album.genres ?? [],
    preferredRelease: release && {
      ...release,
      barcode: null,
      formats: album.release?.formats ?? ['CD'],
    },
    editions: release ? [release] : [],
    degraded: false,
    imageUrl: album.imageUrl ?? null,
    thumbnailUrl: album.imageUrl ?? null,
    fallbackImageUrl: null,
    backImageUrl: null,
    discs: discs.map((discNumber) => ({ discNumber, title: null, format: 'CD' })),
    tracks: album.tracks.map((track) => ({
      position: track.position,
      discNumber: track.discNumber ?? 1,
      title: track.title,
      names: [],
      airmetaId: track.song,
      recording:
        track.recording === undefined ? (track.song?.startsWith('mb-') ? track.song.slice(3) : null) : track.recording,
      length: track.length === undefined ? 240_000 : track.length,
      isrcs: track.isrcs ?? [],
    })),
  }
}

export function songAnswer(song: {
  id: string
  requestedId?: string
  title: string
  artist: { id: string; name: string }
  album?: { id: string; title: string; year?: number | null } | null
  length?: number | null
  isrcs?: string[]
}) {
  return {
    airmetaId: song.id,
    identity: identity(song.id),
    requestedId: song.requestedId ?? song.id,
    recording: song.id.startsWith('mb-') ? song.id.slice(3) : null,
    title: song.title,
    artists: [{ airmetaId: song.artist.id, name: song.artist.name, joinPhrase: '' }],
    length: song.length ?? 240_000,
    isrcs: song.isrcs ?? [],
    disambiguation: null,
    editions: [],
    album: song.album
      ? { airmetaId: song.album.id, title: song.album.title, year: song.album.year ?? null, primaryType: 'Album' }
      : null,
    degraded: false,
    imageUrl: null,
    thumbnailUrl: null,
    fallbackImageUrl: null,
  }
}

export function genreAnswer() {
  const links: Record<string, string[]> = {
    'post-grunge': ['alternative rock'],
    'alternative rock': ['rock'],
    'art rock': ['rock'],
    mandopop: ['c-pop'],
    'c-pop': ['pop'],
    industrial: [],
  }
  return Response.json({
    genres: Object.entries(links).map(([name, parents]) => ({
      id: crypto.randomUUID(),
      name,
      parents,
      fusionOf: [],
      ancestors: parents,
    })),
  })
}
