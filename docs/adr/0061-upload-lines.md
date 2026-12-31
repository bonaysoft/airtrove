# 0061 A download node measures the upload line for a drive

- Status: accepted
- Date: 2026-12-30

## Context

From Toronto, three direct 4 MiB PUTs to Aliyun Drive in Beijing timed out after 60 seconds each. The same parts through Hong Kong took 2.66 to 3.85 seconds. UC accepted a direct PUT in 3.50 seconds while two attempts through Hong Kong timed out. The best route depends on both ends. A player measures a different path.

## Decision

An administrator chooses one upload line per Aliyun Drive, Quark or UC storage, independently of playback. Direct is the default. An upload keeps its line for its lifetime, including renewed grants. Other providers keep their existing transfer protocols.

For a relayed part the instance seals the provider's signed PUT destination, headers, line and part scope into a short-lived grant. The node sends the bytes to the existing part endpoint. The Worker streams them to the drive itself or via the same regional DriveRelay object that serves playback (ADR 0060). The provider still controls part order, completion and resumption. The node never supplies the relay destination.

A capable node times one 4 MiB PUT per line, in sequence, on an independent temporary upload. The instance creates and cancels it, including on failure. It sends a fresh random seed so both sides can reproduce the bytes for drive digests. A regional object's trace supplies the observed airport code outside the timed interval. A location hint cannot promise a city. Quark's open API connection lacks cancellation, so only its CookieCloud connection offers measurements.

## Consequences

Existing nodes can use a selected line. Measuring requires a node advertising upload_test. A complete comparison sends up to 40 MiB and can wake every regional object. The administrator decides whether to switch. A timeout alone cannot establish whether the drive accepted a part, so retries stay on the chosen line.

## Amendment — ordered regional uploads

Aliyun Drive requires ordered writes. On long routes, waiting for each drive acknowledgement before sending the next part leaves the node idle. For multipart regional uploads with parts up to 8 MiB the node uses its existing parallel mode. A separate DriveRelay instance per region and provider session accepts a window of four parts and sends them in order. The region remains a placement hint. A playback trace need not describe the upload object's exact location.

The relay owns the ordering cursor and drive receipts until the session expires. It never persists file bytes. A resumed manifest can advance the cursor from the drive's confirmed prefix. A retry can recover a lost acknowledgement. A shared playback object would couple unrelated files' memory budgets, and staging in R2 would add a second storage lifecycle. Direct and larger uploads retain the node's sequential mode.
