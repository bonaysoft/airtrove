# ADR 0038: AirMeta assigns every catalog identity

- Status: accepted, refines [ADR 0036](0036-airmeta-ids-are-the-identity-of-music-and-books.md)
- Date: 2026-12-16

## Context

A prefixed MusicBrainz or Open Library id could be constructed locally. It could also point at an entry AirMeta had already merged into another one. Removing its prefix would still leave the upstream id.

## Decision

Keep the media key wrapper and use the UUIDv7 returned by AirMeta inside it for songs, albums, artists, works and authors. Resolve old addresses as inputs. Keep release ids for editions and upstream ids for provider metadata.

Backfill through AirMeta in batches. Change external ids in place, with the old identities under separate legacy providers. Preserve item ids so files, user state, requests and playlists keep their references. Stop on a conflicting live identity rather than guessing which item owns its files.

## Consequences

An upgrade of an existing library needs AirMeta to resolve its old keys. The conversion can run again after an interruption. A fresh installation has no keys to convert.
