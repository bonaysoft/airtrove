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
  // This 1902 public-domain short is reserved for repeat archiving. The Archive torrent has HTTP web seeds and one 51 MB MP4.
  acquisition: {
    title: 'A Trip to the Moon',
    query: 'Le Voyage dans la Lune 1902',
    tmdbId: 775,
    mediaKey: 'tmdb:movie:775',
    releaseTitle: 'A Trip To The Moon (Le Voyage Dans La Lune) (1902)',
    releaseUrl: 'https://archive.org/details/a-trip-to-the-moon-le-voyage-dans-la-lune-1902',
    releaseBytes: 52_417_666,
    fileBytes: 51_306_229,
    archivePath: 'movies/A Trip to the Moon (1902) [tmdbid-775]/A Trip to the Moon (1902).mp4',
  },
} as const
