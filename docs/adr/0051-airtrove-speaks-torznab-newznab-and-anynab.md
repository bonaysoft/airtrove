# 0051 Airtrove speaks Torznab, Newznab and Anynab

Status: Accepted; supersedes the Torznab-extension parts of [ADR 0040](0040-a-music-index-is-an-indexer-of-files.md), [ADR 0042](0042-indexer-search-intent.md) and [ADR 0046](0046-share-search-protocol.md)

## Context

Airtrove reached every release source through Torznab. Torznab describes a search by categories and text and answers with torrents, so each thing Airtrove needed beyond that became an extension that only NabMux spoke: a file to download over HTTP (ADR 0040), the kind of work wanted and batches of sources (ADR 0042), and cloud-drive shares with their protocols (ADR 0046). A source that is not a torrent tracker had to pretend to be one, and nobody but NabMux could write a source Airtrove understood fully.

NabMux defined Anynab (its `docs/anynab.md` and ADR 0012), a JSON protocol in which a source, an addon, describes itself in a manifest, is searched for a known work by its kind and public identifiers, and answers with typed releases of any protocol, including torrents, files over HTTP and cloud-drive shares, with cursor pages and the sources that failed.

## Decision

Airtrove speaks three indexer protocols: Torznab for torrent trackers and the Jackett and Prowlarr ecosystem, Newznab for Usenet, and Anynab for every other release source and for any search by identity. An Anynab indexer is added by its addon URL. Airtrove reads the addon's manifest for its name, the settings it asks for, the kinds and fields it searches and the protocols it serves, and refuses a URL whose manifest speaks no Anynab version Airtrove speaks.

A search sends the kind and every identifier and descriptive field Airtrove knows that the manifest lists for that kind. Its cursor pages are Airtrove's search batches, so an automatic search stops paging once the rules accept a release. Torrent, file and share releases become the releases every indexer yields and go through the same rules, release search, fulfilment, downloads and share transfers. A file or torrent link is kept as a reference to the release at the addon, so the link is checked at download time and asked of the addon again when it has expired.

Addon answers are untrusted: they are validated and capped in size and time, and a link that leads to a private address is refused unless the administrator marked the addon as trusted. Secret settings are stored with the indexer's sealed credentials and, like share extraction codes, never logged.

## Consequences

- Airtrove speaks no Torznab extension: a Torznab indexer is searched in standard Torznab and yields torrents only. A Torznab indexer whose address also serves an Anynab manifest, as NabMux does, becomes an Anynab indexer at that address, with its key, order, switch and history, the next time Airtrove checks its indexers, since NabMux serves files and shares only over Anynab.
- Airtrove does not work around an addon's departures from Anynab; the addon is fixed instead.
- A new kind of source, or a new protocol of release, is added to Anynab and its addons, not to Torznab.
- Airtrove resolves the host of an addon's link through Cloudflare's DNS-over-HTTPS before it lets a node fetch it.
