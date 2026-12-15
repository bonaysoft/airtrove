# ADR 0034: Each storage layout is defined once, for writing and reading

- Status: accepted
- Date: 2026-12-14

## Context

Airtrove decides where archived files go (ADR 0005). The paths it writes were templated in acquisition, in one planner for films, series and unknown files and another for albums and books, while the library read the same paths back through the airfin-core readers when filing an upload and when scanning a storage. Writing and reading agreed only where a runtime check compared them, which albums and books had and films and series did not, so a change to a name could leave the scan unable to read what a download wrote.

## Decision

1. **The library defines each kind's storage layout once, as a pair: the path a work's file is written at, and the reading of a path back into a work.** The kinds are film, episode, album track, ebook, audiobook and audiobook chapter. Reading uses the airfin-core readers, the same ones a scan uses. [rule: app/one-storage-layout]
2. Acquisition writes paths only through these layouts, and filing and scanning read paths only through them. Every layout has a test that reading a written path gives back the work.

Putting the layouts in airfin-core lost, because the writing convention depends on Airtrove's storage directories and archive policy, and each naming change would wait for a core release. Keeping them in acquisition lost, because the library, which scans, cannot import acquisition.

## Consequences

- A naming change is one edit to one layout and its round-trip test.
- Acquisition builds no path string of its own.
