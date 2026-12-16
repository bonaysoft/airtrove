# ADR 0036: AirMeta ids are the identity of music and books

- Status: accepted; it supersedes [ADR 0016](0016-music-is-got-by-request-on-musicbrainz.md)
- Date: 2026-12-15

## Context

ADR 0016 made MusicBrainz the identity of music, and books used Open Library, Douban or an ISBN, whichever knew the book first. Music MusicBrainz lacks could not be requested at all, and a book changed identity when Open Library learnt of it later, stranding its files and progress (#236). AirMeta now gives every music and book entity one id of its own and answers every upstream id as an external id of it (AirMeta ADR 0012).

## Decision

1. **Airtrove keeps only AirMeta ids for artists, albums, songs, books and book authors**, in requests, the library, playlists, saved marks, reading progress and every other row. They are its media keys (`airmeta:<kind>:<id>`), treated as opaque.
2. **An upstream id is only ever an input or an output.** A synced NetEase song, an ISBN typed in search or an old address is turned into its AirMeta id at the edge; a Jellyfin client's MusicBrainz provider id is an external id read from AirMeta. Neither is a key Airtrove stores identity under.
3. **A song, album or book is requestable whether or not MusicBrainz or Open Library holds it.** Acquisition asks AirMeta for the source ids of the AirMeta song it wants.
4. **Rows are found by an answer's id and its aliases**, so an AirMeta merge never strands a row and Airtrove never rewrites identity.

5. **A synced song is requested and downloaded by the id it was synced with, before AirMeta need know it.** Its request names the synced song. It takes the AirMeta song id when AirMeta answers, and dedupes on that id from then on. Its file is filed under the AirMeta album once AirMeta knows the song. Until then the file waits, and filing is tried again at AirMeta's `Retry-After`. No scheduled job matches songs, and a request starts its search when it is made.

## Consequences

- Music and book identity never migrates again; upstream catalogs only enrich what an id answers.
- Every module asks AirMeta to turn an upstream id into an AirMeta id at its edge, instead of matching names itself.
