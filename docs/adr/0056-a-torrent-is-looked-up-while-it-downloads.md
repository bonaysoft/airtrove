# 0056 A torrent is looked up while it downloads

Status: Accepted; adds a method to those of [ADR 0052](0052-a-node-reports-its-state-in-aria2-rpc.md)

## Context

The hash cache knows a file by its torrent and its path there, so a drive can save a torrent's file before a byte of it was downloaded. Which files a torrent holds is known only once a node has read its metadata, because a magnet link names none. By then the node has begun, and it uploads what it downloaded through the manifest of the download. There is no share to compare the saved file with, as [ADR 0055](0055-a-look-up-adds-to-what-is-known-of-a-share.md) does.

## Decision

**The instance looks up beside the node, and the node never waits.** When a node sends a torrent's metadata, `DownloaderHub` plans the files as the manifest would and looks them up one after another, while the node downloads. A hit costs the download nothing but the bytes already fetched, and a miss costs it no time. Holding the node back until the answers were in would have made every torrent the cache does not know slower, and needed a new message that older nodes do not send.

**The torrent's piece hashes are the check.** The node tells the instance the SHA-1 of a few random pieces through `airtrove.getPieceHashes`, a read method beside aria2's own. The instance asks for them before it looks anything up, and reads those pieces of the saved file back. Only pieces that lie wholly inside the file are used, three at most and about 12 MiB together, and none above 16 MiB. Without such a piece, or from a node that cannot tell its hash, a file is not looked up at all, because the instance would pay for a hash whose result nobody can judge. This leaves out torrents of BitTorrent v2 alone, which have no SHA-1 pieces.

**A saved file is a finished upload of the download.** It is recorded in `download_uploads` under the key the manifest gives that file, so the manifest answers it as complete and the node uploads the others. When all are complete the download is, and the node's task is cancelled. No second path files media or completes downloads.

**The record is made before the drive is asked.** A drive refuses an upload to a path that is taken, so a copy nobody recorded, because the hub stopped or the drive listed it late, would fail the node's own upload. The record starts open, and only where nothing was on the drive. When the manifest finds it still open, it removes a file of that size from the path and uploads the node's.

**One of the two saves a file at a time.** Each look-up holds a lease on the download. The manifest first marks the download as uploading, which ends the look-ups after the current file, and then waits up to 45 seconds for the lease. After that it answers 503, which a node retries. It does not keep the lease, so a manifest whose connection broke cannot block its own retry.

**Each file is looked up in a request of its own to the hub.** Cloudflare counts outgoing requests for each invocation, 50 on the free plan, and one file takes up to about twenty. A season in one invocation would run out in its third episode.

**An album is not looked up.** Its files are placed by their tags and lengths, which nobody knows before the files are read.

## Consequences

- The look-ups run in the hub's object. When it stops, the rest of them are lost and the node's download goes on as it would have.
- A film the drive has is filed in seconds, and the node has fetched a part of it for nothing.
- A drive that takes no looked-up hashes is unaffected.
