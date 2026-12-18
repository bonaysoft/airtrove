# ADR 0031: The instance secret is a Worker secret the deploy sets

- Status: accepted
- Date: 2026-12-09

## Context

The session, credential encryption and download signing keys derive from the same instance secret. Storing it in D1 would give anyone with a database export both the encrypted credentials and the means to decrypt them.

## Decision

Deployment owns the instance secret and supplies it to the Worker as `CRYPTO_SECRET`. The runtime requires that value and cannot mint a replacement. D1 holds no copy.

## Consequences

Deployments keep it across versions because rotating it invalidates sessions and makes stored credentials unreadable. A Worker that has lost it gets a new one on the next deploy rather than a refusal: signing in again and entering the credentials again cost less than guarding a copy, so nobody is asked to keep one (amended 2026-12-17).
