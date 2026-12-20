# 0043 Choose indexers by capability and availability

Status: Accepted

## Context

Manual priority cannot express that a song is best served by a recording catalogue while an album needs a whole release. A media-kind mask saved with each indexer drifts from what the indexer serves, and the administrator cannot see either. An unavailable service can also delay every request across multiple workers.

## Decision

Each indexer gateway produces one capability record, and routing reads nothing else. The record names the kinds the indexer serves in the vocabulary of a search's intent from ADR 0042 (`movie`, `tv`, `album`, `song`, `ebook`, `audiobook`), its reach (specialist, aggregator or public search), whether it reads intents through the `<routing version="1">` extension, its protocols, and whether it serves recordings directly.

- A Torznab endpoint uses its routing extension when that declares kinds, otherwise the kinds its standard search modes and Newznab categories name (2000 films, 5000 series, 3000 audio with 3030 audiobooks, 7000 books).
- Prowlarr serves the union of its enabled torrent indexers' categories and search modes, read from its indexer list.
- A built-in public indexer declares its catalogue in its gateway: YTS films and SubsPlease series as specialists, Knaben and TorrentsCSV every kind as public search.

No indexer is left undeclared: capabilities that cannot be read make the indexer unavailable for that search, never a guess. The Indexers page shows each record, read through the same gateways and cache. Search order follows from the record: direct recordings for songs, routing-aware services and specialists, aggregators, then public search. Compare peers concurrently and stop at an acceptable batch. Manual searches collect every eligible result. A saved priority and media mask lost to this choice, because both had to be kept in step with the indexer by hand.

Persist failure counts and retry times on each connection. After two failures, wait 30 seconds and double subsequent waits up to 30 minutes. A due search or scheduled check claims a 150-second lease by conditional update. During search, discovering capabilities alone cannot clear failures. Release unused leases and treat valid empty responses as successes.

## Consequences

A cold worker may need a capabilities request before choosing a tier. Remotely read records are cached for five minutes per endpoint and credential, so the Indexers page and searches together read each one at most once in that time. A Torznab endpoint without capabilities is not searched. A crashed worker delays recovery until its lease expires. AirIndex handles failures of individual upstream sites separately from Airtrove's connection to the aggregate.
