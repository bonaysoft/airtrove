# ADR 0037: A platform track is an alias of its song, and identifying it merges the two

- Status: accepted; it refines decisions 2, 4 and 5 of [ADR 0036](0036-airmeta-ids-are-the-identity-of-music-and-books.md)
- Date: 2026-12-16

## Context

ADR 0036 lets a synced song be requested and downloaded by its platform id before AirMeta knows it, so a NetEase track is first catalogued as an item of its own. When AirMeta then answered which song it was, Airtrove recorded the answer in a side table, `song_identities`, and left the platform item in place. A song was then three rows: the platform item the playlist pointed at, the side-table row, and the library item that held the file. Every reader had to translate between them. Jellyfin needed a resolver (#651), and the web playlist page could not play synced songs because it asked the library for platform keys.

## Decision

1. **A song is one catalog item.** A platform track id, such as `netease-track`, is an external id of the song's item, an alias by which the item is found. No table maps one item to another.
2. **Identifying a platform item makes it the AirMeta song.** When no item carries that `airmeta-song` yet, the platform item gains it and is placed under its AirMeta album, so that filing the downloaded file later lands on the same item. When an item already carries it, the platform item is merged into that item: its aliases move there, and the platform item is tombstoned.
3. **A merge is published as `song.merged`, and each module moves its own rows.** The library owns the items. Every module that keeps a reference to a song item, such as playlist entries, favorites and plays, requests, follows, or source availabilities, subscribes to `song.merged` and moves its rows from the old item to the new one, deduplicating where the new item already has a row. A module that starts keeping song references later must subscribe too.
4. **A song's `mediaKey` is its AirMeta key once identified.** A record still carries the platform track it was reached by, so acquisition downloads by the synced id as ADR 0036 decision 5 requires.

The alternative was to keep the side table and resolve it everywhere a song is read. It lost because every new reader repeats the translation, and the web player had already missed it.

## Consequences

- A playlist entry, a favorite and a request on an identified song point at the library's song, so the web, Jellyfin clients and acquisition read it without translation.
- Syncing a playlist again finds an identified song by its alias, without asking AirMeta again and without a second item.
- The migration that dropped `song_identities` folded each identified platform item the same way, merging it into the library's item or turning it into the AirMeta song.
