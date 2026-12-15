# ADR 0016: MusicBrainz is the identity of music

- Status: superseded by [ADR 0036](0036-airmeta-ids-are-the-identity-of-music-and-books.md)
- Date: 2026-12-04

## Context

Providers assign different identifiers to the same recordings. Storing those identifiers as library identities splits a recording across sources, while matching by display name can merge unrelated works.

## Decision

MusicBrainz supplies the canonical identities of artists, albums and recordings across import, acquisition and the library. AirMeta resolves provider identifiers. Connectors import references and leave downloads to acquisition.

## Consequences

An unmatched source identifier remains specific to its provider until AirMeta resolves it. Changing the canonical catalogue requires reconciling existing library and playlist references.
