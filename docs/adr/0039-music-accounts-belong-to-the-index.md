# 0039. Music accounts belong to the music index

Status: Accepted

## Context

Music service sessions, playback rights and login flows change independently of the library. A track's platform ID already identifies the recording selected from a playlist. An operator upgrading the instance needs to retain both that identity and a way to roll back.

## Decision

An operator selects one trusted index origin and supplies its bearer key as a Worker secret. The administrator manages service accounts at that index and chooses which sources Airtrove uses. Search returns metadata. A selection is checked against the index again before issuing a local grant or making an ordinary request by platform track ID. The Worker fetches authorized audio without forwarding the bearer key or following redirects.

Airtrove keeps no music service session or proxy. A source records the account the index holds and the origin it was connected at, and it is used only while that origin is the configured one. Accounts that existed before this decision were transferred once by the release that introduced it. That transfer and the sealed sessions it kept for rollback were removed after every source had moved.

## Consequences

Airtrove retains the library, priorities, tagging, storage and matching. Service outages can delay fulfillment. Changing the origin leaves each source unusable until it is connected again at the new index. Rolling back to a Worker from before the index is no longer possible.
