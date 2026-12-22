# 0055 A look-up adds to what is known of a share

Status: Accepted

## Context

An instant copy needs every hash the target drive asks for, and a share lists at most one ([ADR 0048](0048-instant-upload-is-an-outcome-of-known-digests.md)), so shares on another drive mostly led to a torrent download. The cloud's hash cache turns the one hash into the others for an instance whose nodes report to it ([ADR 0054](0054-nodes-report-hashes-to-the-cloud-themselves.md)). A look-up that finds something costs the account a hit. The answer comes from other accounts, and a drive that takes a hash says only that it holds some file with that hash, not that it is the file of the share.

## Decision

**A look-up widens what may be copied, and leaves the order of ingest alone.** A share whose own hashes are not enough for the target is offered as an instant copy when the instance may look up. It is ranked with the other instant copies, and one that finds nothing gives way to the next release. Because it may find nothing, it does not end the search for shares the way a sure copy does, and one search tries three of them at most: each costs the instance several requests before it knows.

**Every file of a share is looked up before the first is copied.** A film in two parts of which the cache knows one would otherwise be left half copied, and its request would wait instead of downloading. When the drive lacks a later part after all, the parts it saved from looked-up hashes are removed and the request goes on. The episodes of a season stand alone, so each is looked up and copied in turn.

**A hash that is good enough to ask with is not good enough to send.** Baidu lists an obfuscated md5 that decodes to the real one for most files. A gateway declares it in `lookupDigests`, apart from `shareDigests`: asking with a wrong one finds nothing, while sending it could file another film. Quark's listed md5 is never the file's, so it is in neither.

**What a drive saved is compared with the share.** Three random ranges of 64 KiB are read from both. A difference removes the file, tells the cache, which takes those hashes out of service, and counts as a miss. A range that cannot be read says nothing about the content, so the file is kept. Removal goes through the event deliveries of [ADR 0025](0025-modules-call-down-and-publish-up.md), so a drive that refuses it is asked again, and removes nothing but the file it saved. This is the only reading of a share: `readShareRanges` returns bytes, never a link, and refuses more than 1 MiB, so a share is still never downloaded from a cloud drive.

**Only a drive that can be told to remove the file takes looked-up hashes.** Its gateway names the ones it is sent in `lookedUpHashes`. China Mobile's application API has no removal, so an account signed in that way takes none. 115, Quark, UC and Aliyun Drive ask for bytes of the file before they save it, and take none until the instance can answer that.

**The cache may never hold an ingest up.** Every refusal and failure counts as a miss. One that would meet the next file too, such as no hits left or no answer, also stops look-ups for ten minutes, or an hour when the hits are spent, because a season asked file by file would wait out the time limit for each.

**Ids come from the transfer and the file.** A transfer that is tried again asks under the same ids, so the account pays once, and an outcome that could not be sent goes out later the same way.

## Consequences

- An account pays for an answer that the target turns out not to take.
- UC and Aliyun Drive shares are compared with what was saved. The shares of the other drives cannot be read without saving them first, so a copy from them is kept unchecked and reported as a hit.
- After the hits run out, a hit that a node earns is used only when the hour is over.
