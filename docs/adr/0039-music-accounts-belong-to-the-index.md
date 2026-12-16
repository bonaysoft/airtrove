# 0039. Music accounts belong to the music index

Status: Accepted

## Context

Music service sessions, playback rights and login flows change independently of the library. A track's platform ID already identifies the recording selected from a playlist. An operator upgrading the instance needs to retain both that identity and a way to roll back.

## Decision

An operator selects one trusted index origin and supplies its bearer key as a Worker secret. The administrator manages service accounts at that index and chooses which sources Airtrove uses. Search returns metadata. A selection is checked against the index again before issuing a local grant or making an ordinary request by platform track ID. The Worker fetches authorized audio without forwarding the bearer key or following redirects.

For an existing source, the Worker imports its decrypted session and optional proxy only if the trusted index lacks that account. The import cannot replace an existing account. After verifying the live external account ID, Airtrove records the origin on the same source. Scheduled runs skip transferred sources, including after an origin change.

## Consequences

Airtrove retains the library, priorities, tagging, storage and matching. Service outages can delay fulfillment. A failed transfer leaves the source unbound and available for retry. The original sealed session and proxy remain for rollback to the previous Worker. A newly connected source has no local session to restore.
