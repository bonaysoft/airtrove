# 0054 Nodes report hashes to the cloud themselves

Status: Accepted

## Context

A cloud drive files a copy it already holds when it is given the right hashes, and each drive asks for other ones ([ADR 0048](0048-instant-upload-is-an-outcome-of-known-digests.md)). Airtrove often knows one hash of a file, or only the torrent it is in, and learns the rest by downloading it. The cloud keeps a hash cache that turns one identifier into the others, and an account pays for its look-ups with the files its nodes report. The cache's contract, its trust rules and what it earns are Keel's decision ([Keel ADR 0013](https://github.com/saltbo/keel/blob/master/docs/adr/0013-a-hash-cache-paid-for-by-reporting.md)).

## Decision

**The node that read the bytes reports them, straight to the cloud.** The instance names the address in `task.assign`, and the node computes the hashes in the read that proves or uploads the file, because a second read of a large file costs a small machine more than the download did. A file read only in part is not reported. Reports go past the instance because the cache trusts the key that computed the hashes, and a relayed report would carry the instance's word instead. Hosted and self-hosted nodes follow the same path.

**The instance lends its account by a permit.** The node asks for one over its session when it has something to report and none that lasts, and the instance signs it for that node's key alone. The node never holds the instance's key.

**The node keeps its reports on disk until they are taken.** The cache may put a report off for hours, and nodes restart to update themselves. Reports leave the queue when the cache takes them, when it or the instance refuses them for good, or when the node leaves the instance. The queue holds a thousand and drops the oldest, so that a cache nobody can reach does not fill the disk. No download waits for a report or fails because of one.

**The cloud holds the switch, and the instance a copy of it.** Turning reporting off changes the cloud first and then the copy in `site_settings`. With the copy, an instance that is off sends nothing at all, instead of sending hashes to be refused.

**It is on as soon as the instance has a cloud account.** The cache is empty unless instances report without being asked, so onboarding says before connecting what is sent and what it earns, and the switch is in Admin › Downloads beside the account's other download features. An instance without an account is asked nothing. It is not a metadata source, because it tells nothing about a title and shows nothing to members.

## Consequences

- A report names the torrent and the path of the file inside it. The cloud keeps only a digest of the two, but the request carries them.
- A node that does not know `hashReportsUrl` ignores it, and an instance that does not know permits never sends the address, so either side can be updated first.
- Hashing every file costs a node CPU time on each download, whether or not a drive asked for the hashes.
- Parts that upload side by side are read in order, so that one pass can hash them, and are held in memory while they are sent: at most 128 MiB for each upload.
