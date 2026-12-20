# 0049 An administrator's manual search shows a share's page and extraction code

Status: Accepted; it supersedes the clause of [ADR 0046](0046-share-search-protocol.md) that
kept a share's extraction code out of every response

## Context

ADR 0046 called a share's extraction code an internal value, stored for a retry but never logged
or returned in a response, and the search API dropped the share's link with it. So the manual
search dialog showed a torrent's source page but gave an administrator no way to open a share on
its drive, to look at what it holds before bringing it in. A public share link and its extraction
code are published by whoever shared the files, beside the link, for anyone who finds it. They are
not a credential of this instance, and an administrator who runs the search can already bring the
share onto any drive the instance holds.

## Decision

A share in an administrator's manual search result carries its page on its drive and its
extraction code, when it has one. Only administrators can run that search. The dialog offers the page as a link and shows the
code with a button that copies it.

Everywhere else the clause of ADR 0046 stands: neither the link nor the code is logged, and
neither appears in a member's view of a request, in the attempts of a request, in an attempt's
answer, or in any other response.

## Consequences

The manual search result is the one response that may hold an extraction code, so any new way of
returning a search result to members has to drop the link and the code.
The API tests assert the code is in the search result and absent from the request view and the
attempts, so a leak elsewhere fails them.
