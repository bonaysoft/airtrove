# ADR 0041: Music artwork follows AirMeta

- Status: accepted, extends [ADR 0038](0038-unprefixed-airmeta-ids.md)
- Date: 2026-12-16

## Context

Provider links in an album or artist record can disappear while its identity stays valid. Jellyfin clients also need to know when an image changes at the same address.

## Decision

Use AirMeta's cover or portrait endpoint for the item's catalog identity. Verify the image with HEAD and include the response's content tag in the stored URL as `?v=`. This lets the existing Jellyfin image tag change with the bytes. Preserve a verified URL during normal metadata refreshes.

Track the outcome and next check separately from media edits. Recheck successful reads weekly and missing or unavailable artwork daily. Respect the shared provider cooldown and discard writes when the item changed during a lookup.

## Consequences

The library can adopt replacement images without rescanning files. An outage leaves the previous address in place, even when that address is broken. A resumable backfill visits held albums and artists. Scheduled maintenance also covers saved albums.
