# 0047 Acquisition brings a share in for a work, and one order ranks every release

Status: Accepted

## Context

ADR 0046 made a cloud-drive share a release that indexers answer with. The first features built on it
tied a share to a request: its transfer table was `request_share_transfers` with a required request,
the only way to bring a share in by hand was a request's attempts, and the automatic run and the
attempts each chose between transfer, instant copy and node download in their own code. A share found
from a title's page could not be brought in, a season search by hand never asked for shares, and the
search by hand ordered releases by the rules alone while the automatic run put shares a drive can take
first. When no indexer served shares, the search answered with nothing and did not say why.

## Decision

Acquisition brings a share in for a work. `ingestShare` takes the release, the way (transfer, instant
copy or download), the drive and the work's key, and a request only when there is one. The table is
`share_transfers`, and its request is optional. A request's attempts and the automatic run call it,
and so does an administrator bringing in a share found on a title's page, with no request at all.
Requests keeps the policy: its rules, when a request is complete, and what to try next
when an attempt fails. It reads what acquisition holds through acquisition's exports, not its
repositories.

One function, `rankForIngest` in `shared/ingest-plan.ts`, orders accepted releases for a drive: a share
the drive transfers, then a share it copies by digest, then everything that downloads, each group by
the rules. The automatic run and the search by hand both use it, so the first release listed by hand is
the one an automatic search would take.

A share search for a film or a series reaches only indexers that declare `cloudshare`. When none does,
the search fails as unconfigured instead of answering with nothing, and the search by hand says that
shares were not searched, and why.

## Consequences

Shares can be searched and brought in by hand for films and seasons, with or without a request, and a
season share brought in by hand files every episode it holds, as a season torrent does. A change to how
a share is brought in is made once, in acquisition.
