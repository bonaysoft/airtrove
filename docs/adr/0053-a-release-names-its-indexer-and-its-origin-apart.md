# 0053 A release names its indexer and its origin apart

Status: Accepted

## Context

A release carried one name, `indexer`, and each gateway filled it with whatever its upstream called the place it came from: Prowlarr's tracker name, Torznab's `jackettindexer`, an Anynab release's `source.name`. Only when that was empty did Airtrove put in the name of the indexer row that was searched. So a NabMux addon showed as dozens of "indexers", one per Telegram channel or tracker behind it, with names its implementation had composed such as `Telegram @channel` or `Knaben (1337x)`, and the indexer an administrator had added was nowhere on the result. The filter by indexer grouped by those strings, and the fulfilment summary recorded them.

Cloud-drive shares had the same confusion one level down. The Anynab text listed the drives NabMux supports as if they were the protocol's, while another addon may serve other drives under its own identifiers.

## Decision

A release names two things, kept apart:

- `indexer` is always the indexer Airtrove searched, by its name in Airtrove. Gateways leave it empty, and the search use case fills it from the row.
- `origin` is the place the indexer found the release, a tracker, a channel, a platform or a site, as `{ name, url }`. A gateway fills it from what its protocol says: Anynab's `source` (`name`, and `url` when it is a web page), Prowlarr's `indexer`, Torznab's `jackettindexer`. It is absent when the indexer is itself the place, so the built-in single-site addons give none, and an origin named like its indexer is dropped.

Wherever one label is needed, such as the fulfilment summary and the check that an indexer answered the query, it is `releaseSourceLabel`, the indexer then the origin. The check that a source ignored the query counts by that label, so one channel of an addon is still passed over on its own.

A share's drive is the addon's identifier, `provider`, which Airtrove matches against its own storage kinds to decide whether it can bring the share in, and a drive Airtrove knows is named in the member's language. Airtrove keeps no list of the drives an addon may serve: an identifier it does not know is shown by the name the addon declares in its manifest's `shares.providers`, with its link only. The addon's name is not preferred for a known drive because Airtrove reads the manifest once for every member, in no one language.

The alternative was to keep one field and have every gateway compose a label. It lost because the label then means something different per protocol, and the indexer an administrator configured, the thing they can switch, reorder and filter by, disappears from the result.

## Consequences

- A new gateway sets `origin` from its upstream and never `indexer`.
- The manual search shows each release as "indexer · origin", linking the origin when its page is known, and filters by indexer or by an origin within it.
- An addon names its drives itself, so supporting a new drive needs no change to Airtrove unless Airtrove is to bring it in.
