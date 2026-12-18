# ADR 0004: One Airtrove downloader, and streaming from an R2 buffer

- Status: accepted; decision 3 amended by [ADR 0044](0044-the-stream-buffer-is-optional.md)
- Date: 2026-12-01

## Context

The product's main path is: discover a title, find a release, download it, stream it while it downloads, archive the finished file to the operator's own storage, index it, and play it from Jellyfin clients and Stremio. External downloaders such as qBittorrent, Transmission and aria2 leave files on a machine Airtrove cannot see. They cannot archive, index or stream, so they do not fit that path.

Streaming while downloading needs a player's HTTP `Range` requests answered before the whole file exists. That needs a buffer the Worker can read with low latency and no egress cost, and the pieces the player waits for fetched first.

## Decision

1. **Every downloader is the Airtrove node in `downloader/`.** No external downloader kind is supported; a downloader the operator runs and one a hosting service runs are the same binary. [rule: app/one-downloader-binary]
2. **The node fetches BitTorrent with `anacrolix/torrent`**, which can raise the priority of the pieces of a byte range a stream waits for, plus a resumable HTTP engine. [rule: app/node-engine-is-anacrolix]
3. **A file still downloading streams through the Worker from one R2 bucket.** The node writes verified pieces to `STREAM_BUFFER`, and the Worker answers `Range` requests from it. [rule: app/stream-buffer-in-r2]
4. **An archived file plays directly from its storage.** Playback is a redirect to a short-lived direct link; only a storage with no credential-free link, Google Drive, is proxied by the Worker, and its token stays there.

## Consequences

- Only bytes of files still downloading cross the Worker, and only while someone watches them.
- Operators who relied on qBittorrent, Transmission, aria2 or ZPan's offline download as downloaders run the Airtrove node instead.
