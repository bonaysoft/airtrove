# ADR 0035: A node reports what a file contains, and Airtrove identifies by it first

- Status: accepted
- Date: 2026-12-14

## Context

A node reported each downloaded file by its path and size only (ADR 0005), so Airtrove identified an album's tracks from folder and file names. Release names vary without limit, and every new pattern of edition notes, disc folders or credits turned whole downloads into refusals, as on 2026-12-14. The files themselves usually say what they are: audio files carry album, artist, disc, track and title tags and a duration.

## Decision

1. **A node reads the tags and duration of each file it fetched, by the file's content and not its name, and reports them with the file.** It still chooses and names no file, as ADR 0005 requires. [rule: app/node-applies-no-layout]
2. **Airtrove identifies a file by its tags first, its duration next, and its names last.** Where the tags identify the work and the track they decide, also against the names; where they do not, the names decide.
3. The fields are optional, so a node and a server of different releases still archive against each other.

Reading tags on the server lost, because the Worker never holds the bytes; asking for tags only after names failed lost, because it keeps names as the first judge.

## Consequences

- A release is identified the same whatever its folders are called, as long as its files are tagged.
- A release whose tags are missing, partial or placeholders keeps the name rules, and a refusal names each file and its reason.
