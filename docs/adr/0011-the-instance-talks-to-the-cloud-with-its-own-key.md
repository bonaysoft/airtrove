# ADR 0011: The instance talks to the cloud with its own key

- Status: accepted
- Date: 2026-12-02
- Note: hosted-download concurrency is the cloud's scheduling by tier, not a `hosted_download.concurrent_tasks` limit (Keel ADR 0009, saltbo/keel#152).

## Context

Pro and hosted download are bought from the cloud, a service run separately from Airtrove. Every instance talks to the same cloud. Configuring its address per deployment let an instance run with no cloud at all, which then had no Pro and no hosted download and kept a "not set up" state in the API and the admin pages. A second credential between the instance and the cloud, such as an exchanged service token, would be one more secret to store, rotate and leak.

## Decision

1. **The instance's own key is its only credential with the cloud.** The instance registers its key at its first sync, and every call it makes to the cloud carries a DPoP proof by that key and no `Authorization` header. [rule: app/cloud-calls-carry-instance-proof]
2. **The cloud's origin is built into the code.** A deployment configures nothing to reach it; only tests and the e2e stack stand a double in. [rule: app/cloud-origin-is-built-in] [rule: app/outside-origins-are-not-configured]

## Consequences

- An instance holds one credential for everything it buys: its own key.
- Moving the cloud to another address is a code change and a release.
- A local development instance registers with the production cloud.
