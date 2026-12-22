# 0048 An instant copy is the outcome of known digests, not a way to bring a share in

Status: Accepted

## Context

ADR 0047 gave `ingestShare` three ways to bring a share in: a transfer, an instant copy and a node
download. An instant copy was offered only when the target drive asked for exactly one whole-file
digest and the share's drive listed exactly that one (`reusesShareDigest`). A UC share lists no
digest, yet UC answers its file's real md5 when asked for the file, so a 123 target that asks only
for an md5 could take it and was never offered it. A Quark share lists an md5 that is not the md5 of
the content, and nothing said so. Downloading a share through the node needed a Worker proxy or ran
at the throttled speed of a free account, for a cost that bought little. A refusal by the target,
such as 123 refusing a 34.7 GB file, was thrown as a drive error and handled apart from a miss.

## Decision

An instant copy is what happens when the known whole-file digests of a file cover what the target
drive asks for. A share file carries `digests`, a set. Each drive's gateway declares, in
`shareDigests`, the algorithms its shares give that are the content's own; Quark declares none. A
gateway whose listing lacks them reads them on demand (`readShareDigests`), as UC does through
`file/download` under the same share token as its listing. The solver (`instantFromDigests`) says a
copy may be tried when every whole-file algorithm the target needs to find the content is known, and
never for a target that also asks for evidence computed from parts of the file (part digests, prefix
digests or a range proof), which only the node can compute after it downloads. An algorithm the target
asks a node for only to check the saved file, as Guangya does with gcid, is marked `confirmOnly` and is
not needed for a copy. A target's refusal is answered as a refusal, an outcome beside a hit and a miss.

Bringing a release in has three actions, and a candidate has exactly one on a given drive: a share
of the drive's own provider is transferred, a share of another drive whose known digests satisfy
the solver is copied, and a torrent or file is downloaded by a node, which tries an instant copy with
the real file before it uploads. `rankForIngest` ranks candidate and action together, transfers,
then instant copies, then downloads, each tier by the rules. The automatic run takes that table top
down, and a failed item gives way to the next item of the table. A manual ingest takes only the
release and drive the administrator picked; its action follows from them, so the request names no
method. A share is never downloaded from a cloud drive.

## Consequences

UC shares reach 123. Adding a new source of known digests, such as a hash cache (#803), adds to what
is known without changing the solver. The node no longer downloads several files of one task over
HTTP, and the Worker no longer proxies a share's file to a node. A share that only a download could
have brought in is left out of the search and the ranking.
