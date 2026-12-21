# 0040. A music index is an indexer whose releases are files

Status: Accepted; its Torznab extension is retired and superseded by [ADR 0051](0051-airtrove-speaks-torznab-newznab-and-anynab.md)

## Context

Films, series and books reach the library through one chain: the indexers are searched, the rules match, grade and pick a release, and the picked release downloads on a node, or to a member's device, before it is filed. Music had a second chain of its own, with music sources, an index origin set as Worker secrets, per-song availability checks, platform providers and its own tagging, and every rule written for the first chain had to be written again for it. A music index such as airindex can instead answer Torznab like any indexer, listing each song once per format with a link to the file rather than a magnet.

## Decision

A music index is added on Indexers as a Torznab indexer, with music among its media kinds. Its releases carry the `http` protocol and a download link, and they go through the same search, rules, release search and request fulfilment as any release. The only difference is at the download. A file release has no seeders, so the rules accept it without them and grade it by the format its title names. It downloads from its link: a node fetches it and names it by the `Content-Disposition` the index sends, and a download to the device goes through Airtrove's download ticket, so the browser never sees the index's link or key. The index tags the files it serves, and Airtrove files them by their tags and its AirMeta album like any music release.

Airtrove keeps no music service account, session or source, and no per-song availability. Playlist sync reads public playlists on its own and does not depend on any index.

## Consequences

A music index needs no configuration beyond that of any indexer, and every change to the rules, the release search or the downloaders applies to music too. Whether a song can be fetched is known only when the indexers are searched for it, as for any title. The music sources and their availability are dropped by a migration, and a deployment that set the music index as Worker secrets adds it as an indexer instead.
