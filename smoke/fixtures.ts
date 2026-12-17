export const fixtures = {
  // This held MP4 is in the film library. Its IMDb and library IDs also cover Stremio and Jellyfin.
  film: { title: 'Cast Away', tmdbId: 8358, imdbId: 'tt0162222', itemId: '01a26863f76f703a8665dfe4802a6d7f' },
  // This held episode lets the series check open a particular episode as well as the show's metadata.
  series: {
    title: "Georgie & Mandy's First Marriage",
    tmdbId: 243875,
    episode: { season: 1, number: 15, title: 'Goddess of the Music Store' },
  },
  // This held album has an unambiguous AirMeta match by title and artist.
  album: { title: 'OK Computer', artist: 'Radiohead', id: '01a27dfb-346d-7451-9a1a-52db1e10ce63' },
  // This held recording from that album has a small browser-compatible MP3.
  song: { title: 'Fitter Happier', id: '01a27dfb-346d-71ec-a667-3418ef06b050' },
  // This held EPUB has an AirMeta work with an identifiable author.
  book: { title: 'Pride and Prejudice', author: 'Jane Austen', id: '01a27d59-47f0-7939-9fca-d7f18980c2d0' },
  // Production holds earlier Fallout seasons. Season 3 can be requested and withdrawn while it is unaired.
  request: { title: 'Fallout', tmdbId: 106379, mediaKey: 'tmdb:tv:106379', season: 3 },
  // This 1902 public-domain short is absent from the production library and has indexed releases.
  // https://commons.wikimedia.org/wiki/File:Le_Voyage_Dans_La_Lune.ogv
  acquisition: { title: 'A Trip to the Moon', query: 'A Trip to the Moon 1902', tmdbId: 775 },
} as const
