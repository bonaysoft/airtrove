# 0058 A stalled drive is dialed again over a socket

Status: Accepted

## Context

UC and Quark stream films from a CDN under `*.drive.uc.cn` and `*.drive.quark.cn`. Its DNS answer rotates every 60 seconds through groups of eight addresses, and some groups never accept a connection from Cloudflare. A read that lands on one hangs for 40 seconds and fails with `522`.

Measured on 2026-12-22 from Workers:

| Way to read again | Result |
| --- | --- |
| `fetch` again after 4 s, up to 4 times | 15 of 25 stalled reads never got through, because the name keeps its dead group |
| Another query string, or `cache: 'no-store'` | the same |
| A new link from the drive | the same host for each of 9 films |
| `fetch` from another region | 15 to 29% stall in each of four regions |
| A socket to the same host name | 14 of 19 stalled reads got through |
| A socket to one of the addresses | no TLS answer, because the server name is not sent |

## Decision

**A read of this CDN that has not answered in 3 seconds is also dialed over sockets.** `stored-file-proxy.ts` keeps the first request waiting and opens sockets to the same host name, once as written and once in upper case, because each spelling gets a DNS answer of its own. The first answer wins. This left 4 of 200 reads unanswered where 37 had stalled, and a slow answer is never thrown away.

**A read is given up after 15 seconds with a `504`.**

**Only this CDN is dialed.** Other drives answer `fetch`, and a socket needs an HTTP client of our own, `socket-request.ts`, which reads one answer to one `GET`.

## Consequences

- About one read in fifty still fails, after 15 seconds instead of 40, and the next one usually succeeds.
- Jellyfin clients are covered too: airfin-core 1.14.0 lets the host fetch a proxied film, and Airtrove hands it to this proxy.
