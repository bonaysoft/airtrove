# 0046 Search cloud shares through the indexer gateway

Status: Accepted; its extraction-code clause is superseded by [ADR 0049](0049-a-manual-search-shows-the-share-page.md); its Torznab extension is retired and superseded by [ADR 0051](0051-airtrove-speaks-torznab-newznab-and-anynab.md)

## Context

A cloud drive share is a release that is already on a drive, so a request for it can be
fulfilled by transferring the file onto the member's own storage instead of downloading it
through a node. Torznab today answers only with torrent and HTTP releases, and the routing
negotiation from ADR 0042 carries the kinds an indexer serves but not which protocols it
answers with.

## Decision

The `<routing>` declaration gains a `protocols` attribute listing the protocols the indexer
serves, comma-separated, such as `protocols="torrent,cloudshare"`. A client that asks for a
single protocol sets a `protocol` query parameter, such as `protocol=cloudshare`, and the
indexer answers only with items of that protocol. Omitting the parameter keeps the existing
torrent search, which never mixes in share results.

A share item is an ordinary `<item>` whose `protocol` attribute is `cloudshare`. It carries
the share link in its `enclosure url`, the drive provider in a `provider` attribute, and an
optional extraction code in a `passcode` attribute. It carries no Airtrove business fields:
the provider is the drive kind the share lives on, and the link and passcode are what a user
holding the share would use.

## Consequences

Airtrove searches shares with a separate `protocol=cloudshare` request, so a normal Torznab
search keeps its existing responsibility and legacy AirIndex mixed results are not
supported. The extraction code is an internal value: it is stored for a retry but never
logged or returned in a response. (Superseded in part by
[ADR 0049](0049-a-manual-search-shows-the-share-page.md): an administrator's manual search
result returns a share's link and extraction code; no other response or log carries them.) AirIndex (AI1) declares the protocols it serves; a key or
an enabled source that does not allow shares simply does not advertise `cloudshare`.
