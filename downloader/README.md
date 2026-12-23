# Airtrove Downloader (`downloader`)

An outbound-only download and upload node for [Airtrove](https://github.com/bonaysoft/airtrove).

## Highlights

- **Zero inbound ports**: connects outbound over WSS (`GET /api/downloaders/{downloaderId}/session`), authenticated by a DPoP proof from the node key on every connect, with `ping`/`pong` keepalive and exponential backoff reconnect — works behind home NAS/NAT without port forwarding.
- **Storage credentials stay on the instance.** The node receives short-lived grants for the files it needs to upload.
- **Built-in download engines**: Magnet and Torrent URL downloads run on an embedded BitTorrent engine ([anacrolix/torrent](https://github.com/anacrolix/torrent), including BEP 19 web seeds), and HTTP direct links on a resumable HTTP engine. Both report metadata (`infoHash`, `totalBytes`) and throttled progress, and clean up on `task.cancel` / `task.abort`.
- **Streaming while downloading**: when a player waits at a position of a torrent file, Airtrove sends `stream.want`; the agent raises the priority of the pieces from there on and uploads each verified piece to Airtrove's stream buffer as it completes.
- **Airtrove decides the layout.** The node reports the files it fetched to `manifestUrl`. Airtrove chooses the media files and where to put them ([ADR 0005](../docs/adr/0005-the-instance-decides-storage-layout.md)). The node computes the hashes the drive needs and answers any range challenge. It skips files and parts the drive already has.
- **The node uploads the remaining bytes.** It streams file slices, retries failed parts and renews grants at `part-grants`. It follows the order and part size the drive requires. Most grants go directly to storage. For Baidu Netdisk, the instance forwards one part at a time and adds the account token ([ADR 0045](../docs/adr/0045-scoped-drive-uploads.md)).

## Joining an instance

The [download node guide](../docs/download-node.md) covers installing, updating and configuring a node.

A node has its own Ed25519 key, created on first start as `node.key` in `STATE_DIR`, and joins an instance with a one-time join code ([ADR 0007](../docs/adr/0007-download-nodes-dial-out-with-their-own-key.md)). The instances it joined are in `attachments.json` beside the key. Airtrove stores the node's public key, never a secret it issued. The node keeps one session per attachment, each reconnecting on its own, and picks up an attachment that `downloader join` saved while it runs. Each attachment has its own working directory under `DOWNLOAD_DIR`, so two instances never share a task or a file.

Joining a downloader again, from this node or another, replaces the key bound to it and closes the old key's session, and a node that joins an instance again as a new downloader deletes what the old one left under `DOWNLOAD_DIR`, also after a kill, except that a torrent still seeding goes at its limit. When an instance refuses the node's session with `401` or `403`, the node drops that attachment, deletes what it left under `DOWNLOAD_DIR` and logs it; its other attachments keep running.

## Hosted download

A hosted-download service, such as the cloud's, runs its own nodes and steers them over a channel ([ADR 0014](../docs/adr/0014-two-layer-download-scheduling.md)). Such a node is configured with the service endpoint in `CLOUD_URL` and the token the service issued for it in `NODE_TOKEN`:

```bash
CLOUD_URL=https://cloud.example/v1/hosted-download NODE_TOKEN=... docker compose up -d
```

Over the channel the service has the node join instances with join codes, and the node saves those attachments with source `cloud`. The service decides when each hosted task runs (ADR 0014): it tells the node to start a download, and the node claims that task from the instance over its session. A node runs a cloud attachment's task only as the answer to a claim of its own; a task the instance assigns or resumes unclaimed is refused with `not_claimed`. When the instance refuses a claim, or the node cannot reach it, the node tells the service the task did not run. For these tasks the node reports the bytes it downloaded and uploaded every 15 seconds, once when a task is paused and once when it ends, and the service can abort a task when the account runs out of monthly bytes or loses the service, with the reason `quota_exceeded`, which the instance then shows on the canceled download. Manifests, stream pieces and file bytes still go only to the instance and its storage. A node without `CLOUD_URL` and `NODE_TOKEN` opens no channel and meters nothing.

An instance can pause any node's task: the node stops the transfer and keeps what it downloaded until the task is resumed, when a torrent checks the pieces it kept and fetches only the rest. A self-hosted node's task resumes when its instance says so; a hosted one resumes when the service starts it again. A paused task's data is kept while the node runs, and deleted when the task is canceled or the node stops. A node that was killed keeps the data; after it starts again, the task can resume from it, and canceling or aborting the task deletes it. Detaching an instance, or an instance refusing the node, deletes everything that instance left on the node, also after a kill; a torrent of that instance still seeding keeps seeding until its limit and then goes.

## Hash reports

When the instance has a cloud account and reporting is on, the node sends the size and hashes of each file it read in full, and the torrent and path the file came from, to the cloud's hash cache ([ADR 0054](../docs/adr/0054-nodes-report-hashes-to-the-cloud-themselves.md)). It therefore needs outbound HTTPS to the cloud as well as to the instance. Reports the cache cannot take yet wait in `hash-reports` under `STATE_DIR`.

## Timeouts, seeding and updates

Both torrent timeouts count from when the task starts or resumes on this node, so a restart or a pause starts them again, and only while the torrent downloads: storing its files never times out. A torrent that times out fails with an error that says `torrent stalled:` and which limit it hit, and Airtrove then takes another release for the request.

Files of a seeding torrent stay in `DOWNLOAD_DIR` until seeding stops, and are removed when the agent shuts down; when its instance is detached or refuses the node, the rest of that attachment goes at once and the seeding torrent's files go when seeding stops.

Release binaries are attached to each GitHub release, and edge and nightly ones to the rolling prerelease tags `downloader-edge` and `downloader-nightly`. Each channel carries a `manifest.json` the binary reads to update itself. It infers its channel from its version (`+edge.`, `+nightly.`, otherwise stable), downloads a newer build to `<exe>.new`, verifies its size and SHA-256, smoke-tests `--version`, keeps the running binary as `<exe>.old`, and swaps it in once no download or upload is running. It returns to `<exe>.old` if the new build fails to come up healthy three times.

## Building Locally

```bash
cd downloader
go test ./...
docker build -t downloader:local .
```
