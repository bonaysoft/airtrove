# 0057 A spot check is answered from the source

Status: Accepted; extends [ADR 0055](0055-a-look-up-adds-to-what-is-known-of-a-share.md) and [ADR 0056](0056-a-torrent-is-looked-up-while-it-downloads.md)

## Context

Some drives take an instant upload only from someone who holds the file: beside its hashes they ask for a few bytes of it, at a place they choose. The hash cache knows no content, so its hashes alone cannot answer. The bytes can still be read from the file's source, if they arrive while the question is valid.

Measured on 2026-12-22 on production:

| Drive | Asks for | Valid for | Reading it |
| --- | --- | --- | --- |
| Aliyun Drive | 8 bytes, placed by the MD5 of the access token | the token's life, about two hours | 0.4 to 1.9 s for 14 random places of a torrent, from its first second on |
| UC, web sign-in | nothing: md5 and sha1 alone saved both files sent to it | | |

Quark's Open Platform asks for 16 bytes and 115 for a range; no account was there to measure either. Quark's web sign-in uploads by the same calls as UC, but the only account was full.

## Decision

**The instance answers from the source.** Such a drive's gateway declares `proveContent`, which is given a way to read a range of the source and returns the proof. For a share that is an HTTP range of the share itself, so [ADR 0048](0048-instant-upload-is-an-outcome-of-known-digests.md) holds: no share is downloaded. For a torrent the node fetches the piece that holds the bytes first, over the messages that play a download while it runs, so nodes need no change.

**A question unanswered in ten seconds is dropped before the drive is asked.** The ingest then goes on, and no outcome is reported, because the drive said nothing about the hashes.

**What cannot be answered is not looked up.** A look-up that hits costs a hit. A share on a drive that serves no ranges, and a torrent on an instance without a stream buffer, are left out for these drives.

**Aliyun Drive is asked only where nothing is stored.** Saving a file there replaces one of the same name, and a file that then fails its check would have cost the older one.

**Drives nobody could measure are left out.** Quark and 115 take no looked-up hashes. Quark needs more than a measurement: Airtrove plays its videos as transcodes, so the landing check must first be able to read the original.

## Consequences

- A torrent bound for Aliyun Drive sends one or two pieces through the stream buffer for each file the cache knows.
- Another drive that asks for bytes joins by declaring `proveContent`, once its question is known to outlast the read.
- UC hands a free account an advert clip in place of any video. Where UC lets the account stream the file itself, the landing check reads it; where UC offers only a transcode or nothing, it still reads nothing, so what UC saved there is filed unchecked and reported as a hit.
