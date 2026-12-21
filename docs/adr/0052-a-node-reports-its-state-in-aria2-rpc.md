# 0052 A node reports its state in aria2's JSON-RPC

Status: Accepted; amends the message format of [ADR 0007](0007-download-nodes-dial-out-with-their-own-key.md)

## Context

A node and the instance, and a hosted node and the cloud, spoke two hand-written JSON protocols over the WebSockets the node dials. Each side declared its messages separately, in Go structs and a TypeScript union, with no shared schema, no protocol version and no validation of inbound frames, so they drifted: the node's capabilities and a failure's reason were sent and dropped, and the node handled a `task.resume` the instance never sent. The protocols carried what scheduling and billing needed and little else. A node reported bytes and speed, never peers, seeds, connections, the progress of each file or its own totals, so neither the instance's task pages nor the cloud's node operators could see what a task was doing.

Every downloader the operator might know already describes this state the same way. aria2's JSON-RPC answers `aria2.tellStatus` with a download's status, lengths, speeds, connections, seeders, pieces and files, `aria2.getPeers` with its peers and `aria2.getGlobalStat` with the totals, and announces starts, pauses, stops, completions and errors as notifications. Front ends such as AriaNg read it without any page of ours.

## Decision

1. **A node answers aria2's JSON-RPC 2.0 for what it is doing.** It implements the read methods: `aria2.tellStatus`, `tellActive`, `tellWaiting`, `tellStopped`, `getFiles`, `getPeers`, `getServers`, `getUris`, `getOption`, `getGlobalOption`, `getGlobalStat`, `getVersion`, `getSessionInfo`, and `system.multicall`, `system.listMethods`, `system.listNotifications`, and sends aria2's `onDownload*` notifications. A download's gid is derived from its download id, so it is stable across reconnects and nodes.
2. **The RPC runs over the WebSockets a node already dials**, beside the existing messages: a frame with `"jsonrpc": "2.0"` is an RPC frame, one with `type` an existing message. On an instance's channel a node answers only for that instance's downloads; on the cloud's channel it answers for every download it runs.
3. **A node changes no state through the RPC.** Every other aria2 method, and every write such as `addUri`, `pause`, `remove` or `changeOption`, is refused with a JSON-RPC error. A download is started, paused and canceled by its instance, which owns its state, through the existing messages.
4. **Pushed progress takes the shape of `tellStatus`.** A node pushes each download's progress as an `airtrove.onDownloadProgress` notification whose params are a `tellStatus` subset, adding connections, seeders and a failure code to what it reported before. For one release it also sends the old `task.progress`, and the instance accepts both, so nodes and instances of adjacent releases work together; the release after drops `task.progress`.
5. **One schema declares every message of both channels**, and the Go and TypeScript types are generated from it. Each side validates an inbound frame against it and drops one that fails, and each hello carries a `protocolVersion`.

aria2's own server was rejected because it listens on a port, which a node must not open (ADR 0007), and it cannot claim tasks, stream a byte range first or upload to storage under a task-scoped grant. qBittorrent's Web API was rejected because it is polled over HTTP and covers torrents only. Keeping our own status messages was rejected because it would keep a format no existing front end reads.

## Consequences

- The instance's task pages read peers, files and connections from the node through `DownloaderHub` when a task's detail is open, and the node cards show the node's totals. The pages keep their own views, since only they know the work, indexer and storage behind a download.
- The cloud can show a hosted node's downloads in AriaNg by relaying its RPC, without pages of its own.
- What the RPC returns lives in the node's memory. The instance still stores each download's latest snapshot; a history of attempts is a separate, later decision.
- Messages with no aria2 counterpart, such as `task.assign`, `task.claim`, `stream.want` and the upload calls, keep their format.
