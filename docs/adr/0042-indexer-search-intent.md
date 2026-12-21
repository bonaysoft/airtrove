# 0042 Carry release intent through the indexer gateway

Status: Accepted; its Torznab extension is retired and superseded by [ADR 0051](0051-airtrove-speaks-torznab-newznab-and-anynab.md)

## Context

A song and an album can have identical text. Only the search plan knows which release is wanted, and only the fulfilment rules can decide whether another source is needed.

## Decision

Carry structured intent alongside the existing query. Negotiate routing through capabilities so other Torznab implementations retain their query formats. Automatic searches can stop between groups of sources once the rules accept a release. Manual searches collect all eligible sources.

## Consequences

Gateways do not infer the target from a title or the host name. A client that repeated the same HTTP request without categories could duplicate every search. The server owns compatibility retries and skips them for routing-aware services.
