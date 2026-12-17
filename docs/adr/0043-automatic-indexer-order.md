# 0043 Choose indexers by capability and availability

Status: Accepted

## Context

Manual priority cannot express that a song is best served by a recording catalogue while an album needs a whole release. An unavailable service can also delay every request across multiple workers.

## Decision

Use the intent from ADR 0042 and advertised kinds in preference to saved media masks. Keep legacy masks for services without declarations. Try direct recordings for songs, routing-aware services and matching specialist integrations, legacy aggregators, then public search. Compare peers concurrently and stop at an acceptable batch. Manual searches collect eligible results. Keep legacy fields readable while removing both choices from setup.

Persist failure counts and retry times on each connection. After two failures, wait 30 seconds and double subsequent waits up to 30 minutes. A due search or scheduled check claims a 150-second lease by conditional update. During search, discovering capabilities alone cannot clear failures. Release unused leases and treat valid empty responses as successes.

## Consequences

A cold worker may need a capabilities request before choosing a tier. Cache declarations for five minutes per endpoint and credential. A crashed worker delays recovery until its lease expires. AirIndex handles failures of individual upstream sites separately from AirTrove's connection to the aggregate.
