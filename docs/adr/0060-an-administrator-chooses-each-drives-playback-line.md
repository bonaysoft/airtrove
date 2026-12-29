# 0060 An administrator chooses each drive's playback line

- Status: accepted
- Date: 2026-12-28
- Amends: [ADR 0004](0004-one-downloader-and-an-r2-stream-buffer.md), decision 4

## Context

Files on most cloud drives play through the Worker nearest the viewer. How fast that is depends on where the drive's servers are, how they send, and what the account is allowed. From Toronto on 2026-12-28, one connection read Google Drive at over 50 MB/s and PikPak at 0.24 MB/s. PikPak's servers answered in Singapore, about 220 ms from the Worker and 4 ms from a Durable Object placed there.

Distance on a map does not predict the best place to read from. Cloudflare in Hong Kong took longer to reach Quark than Cloudflare in Tokyo, and a free Quark account was held at 98 KB/s from everywhere.

## Decision

1. **Each drive has a playback line, which an administrator chooses**: directly from the drive, through Airtrove as before, or through Airtrove from one of the Cloudflare regions that Durable Objects can be placed in. Through Airtrove is the default. S3, ZPan and OneDrive always play directly and have no choice.
2. **A line through a region reads the file in the `DriveRelay` Durable Object named for that region**, which passes the read on unchanged and stores nothing. One class serves every drive and region.
3. **A drive plays directly only when its links carry no sign-in.** A link that needs a cookie, a token or a certain header is never handed to a player.
4. **Lines are compared from the administrator's browser**, by reading the start of the largest library file on the drive along each line, five lines at a time. That times the whole way to the viewer, including a limit the drive puts on the account.

Reading one file over several connections lost, because the free plan allows 50 subrequests for each request and a film needs hundreds of parts. Choosing the line automatically was put off until the lines have been used by hand.

## Consequences

- A playing file keeps its region's object awake. All reads in one region share that object, so a region costs at most about 11,000 GB-s a day, out of the 13,000 the whole Cloudflare account has on the free plan. Two regions in constant use would exceed it.
- A location hint is a best effort. `apac-se` was placed in Singapore once and in Hong Kong another time, and an object stays where it was first placed.
- Lines timed together share the administrator's connection, so their speeds compare the lines with each other and can be lower than one line reaches alone.
- One line serves every viewer of a drive, wherever they are.
- A directly played link can be used by anyone who has it until it expires.
- Every read of a file that plays through Airtrove looks up its storage's line in D1, so a new line applies to the next read.
