# ADR 0014: The instance routes downloads; the cloud decides when a hosted task starts

- Status: accepted
- Date: 2026-12-03
- Amended: 2026-12-16 (each hosted task names its class)
- Note: hosted-download concurrency is the cloud's scheduling by tier, not a `hosted_download.concurrent_tasks` limit (Keel ADR 0009, saltbo/keel#152).

## Context

The instance sent a hosted task straight to its node, which started at once, and a limit on concurrent hosted tasks could only be enforced afterwards, by aborting tasks that had already downloaded part of their bytes. The limit is the account's, and an account spans several instances, so an instance cannot count it. A player that saw its stream aborted retried, and each retry started another download. The instance also held one hosted downloader bound to one node key, so it could not grow past one hosted node.

## Decision

1. **The instance routes each download to one of its downloaders; the cloud decides when a hosted task starts.** A download names its downloader or goes to the first online one in the order the administrator sets. A hosted task waits until the cloud starts it, and the instance keeps no count of hosted capacity. [rule: app/routing-is-the-instances]
2. **A hosted node runs a task only by claiming it from the instance**, which answers with the task or a refusal and records the claiming node on the download. The download's stream reads, pause and cancel go to that node, so one hosted downloader can use several nodes.
3. **A hosted task names its class: `direct` for a download whose spec is `sourceType: 'http'` (music tracks today), `torrent` otherwise.** The cloud counts each account's tasks per class, so a direct download never waits behind torrents. A submit without a class is a torrent, so the order of deploys does not matter.

## Consequences

- A hosted task that cannot run yet waits instead of downloading and being aborted.
- Starting a hosted task takes one more hop, through the node to the instance, and needs the cloud to be reachable.
- The instance gains a routing order in its settings, and the node a download runs on.
