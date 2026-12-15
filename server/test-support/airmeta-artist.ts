export function artistProfile(mbid: string, name: string, imageUrl: string | null = null) {
  return {
    mbid,
    requestedId: mbid,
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
