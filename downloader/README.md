# Airtrove Downloader (`downloader`)

An outbound-only download and upload node for [Airtrove](https://github.com/bonaysoft/airtrove).

## Highlights

- **Zero inbound ports**: connects outbound over WSS (`GET /api/downloaders/{downloaderId}/session`), authenticated by a DPoP proof from the node key on every connect, with `ping`/`pong` keepalive and exponential backoff reconnect — works behind home NAS/NAT without port forwarding.
- **Storage credentials stay on the instance.** The node receives short-lived grants for the files it needs to upload.
- **Built-in download engines**: Magnet and Torrent URL downloads run on an embedded BitTorrent engine ([anacrolix/torrent](https://github.com/anacrolix/torrent), including BEP 19 web seeds), and HTTP direct links on a resumable HTTP engine. Both report metadata (`infoHash`, `totalBytes`) and throttled progress, and clean up on `task.cancel` / `task.abort`. No external `aria2c` or other daemon is needed.
- **Streaming while downloading**: when a player waits at a position of a torrent file, Airtrove sends `stream.want`; the agent raises the priority of the pieces from there on and uploads each verified piece to Airtrove's stream buffer as it completes.
- **Optional seeding**: by default a torrent stops and its files are removed as soon as it is archived. Set `SEED_RATIO` and/or `SEED_TIME` to keep seeding until either limit is reached.
- **Airtrove decides the layout.** The node reports the files it fetched to `manifestUrl`. Airtrove chooses the media files and where to put them ([ADR 0005](../docs/adr/0005-the-instance-decides-storage-layout.md)). The node computes the hashes the drive needs and answers any range challenge. It skips files and parts the drive already has.
- **The node uploads the remaining bytes.** It streams file slices, retries failed parts and renews grants at `part-grants`. It follows the order and part size the drive requires. Most grants go directly to storage. For Baidu Netdisk, the instance forwards one part at a time and adds the account token ([ADR 0045](../docs/adr/0045-scoped-drive-uploads.md)).

## Quick Start

A node has its own Ed25519 key, created on first start in `STATE_DIR`, and joins an Airtrove instance with a one-time join code ([ADR 0007](../docs/adr/0007-download-nodes-dial-out-with-their-own-key.md)). Airtrove stores the node's public key, never a secret it issued.

1. In Airtrove, go to **Admin › Downloads**, click **Add node**, and copy the generated command containing `AIRTROVE_URL` and `NODE_TOKEN` (valid once within 24 hours).
2. Start the node with `AIRTROVE_URL` and `NODE_TOKEN`, using [docker-compose.yml](./docker-compose.yml):

```bash
AIRTROVE_URL='https://<your-instance-host>' NODE_TOKEN='akj_...' docker compose up -d
```

A node that is already running joins another instance without a restart:

```bash
docker exec downloader downloader join https://<your-instance-host> akj_...
```

One node can join several instances, one downloader on each: run `downloader join` again with another instance's URL and join code. The node keeps one session per attachment, each reconnecting on its own, and picks up an attachment that `downloader join` saved while it runs. Each attachment has its own working directory under `DOWNLOAD_DIR`, so two instances never share a task or a file, and each task uploads only to the storage of the instance that assigned it.

The node keeps its key and attachments in `STATE_DIR`, so that directory must persist. A node that loses it has to join again with a new code. Joining a downloader again, from this node or another, replaces the key bound to it and closes the old key's session.

## Hosted download

A hosted-download service, such as the cloud's, runs its own nodes and steers them over a channel ([ADR 0014](../docs/adr/0014-two-layer-download-scheduling.md)). Such a node is configured with the service endpoint in `CLOUD_URL` and the token the service issued for it in `NODE_TOKEN`:

```bash
CLOUD_URL=https://cloud.example/v1/hosted-download NODE_TOKEN=... docker compose up -d
```

Over the channel the service has the node join instances with join codes, and the node saves those attachments with source `cloud`. The service decides when each hosted task runs (ADR 0014): it tells the node to start a download, and the node claims that task from the instance over its session. A node runs a cloud attachment's task only as the answer to a claim of its own; a task the instance assigns or resumes unclaimed is refused with `not_claimed`. When the instance refuses a claim, or the node cannot reach it, the node tells the service the task did not run. For these tasks the node reports the bytes it downloaded and uploaded every 15 seconds, once when a task is paused and once when it ends, and the service can abort a task when the account runs out of monthly bytes or loses the service, with the reason `quota_exceeded`, which the instance then shows on the canceled download. Manifests, stream pieces and file bytes still go only to the instance and its storage. A node without `CLOUD_URL` and `NODE_TOKEN` opens no channel and meters nothing.

An instance can pause any node's task: the node stops the transfer and keeps what it downloaded until the task is resumed, when a torrent checks the pieces it kept and fetches only the rest. A self-hosted node's task resumes when its instance says so; a hosted one resumes when the service starts it again. A paused task's data is kept while the node runs, and deleted when the task is canceled or the node stops.

## Environment Variables & Flags

Every environment variable has a matching CLI flag (e.g. `SEED_RATIO` ↔ `--seed-ratio`); a flag overrides its environment variable. Run `downloader --help` or `downloader join --help` for full usage.

| Variable | Flag | Default | Description |
| --- | --- | --- | --- |
| `AIRTROVE_URL` | `--airtrove-url` | — | Self-hosted Airtrove instance URL to join on startup (requires `NODE_TOKEN`; mutually exclusive with `CLOUD_URL`). Skipped if already joined. |
| `CLOUD_URL` | `--cloud-url` | — | Hosted-download service endpoint (requires `NODE_TOKEN`; mutually exclusive with `AIRTROVE_URL`). See [Hosted download](#hosted-download). |
| `NODE_TOKEN` | `--node-token` | — | One-time join code for `AIRTROVE_URL`, or bearer token for `CLOUD_URL`. |
| `STATE_DIR` | `--state-dir` | `/data/state` | Holds the node key (`node.key`, PKCS#8 PEM) and `attachments.json`. Shared with `downloader join`. |
| `DOWNLOAD_DIR` | `--download-dir` | `/data/downloads` | Temporary working directory for active downloads, one subdirectory per attachment (cleaned after upload or cancel). |
| `SEED_RATIO` | `--seed-ratio` | `0` | Keep seeding an archived torrent until it has uploaded this many times its size, e.g. `1.5` (`0`: no ratio limit). |
| `SEED_TIME` | `--seed-time` | `0s` | Keep seeding an archived torrent for this long, e.g. `30m` or `24h` (`0s`: no time limit). |
| `UPLOAD_CONCURRENCY` | `--upload-concurrency` | `4` | Concurrent multipart upload workers. |
| `PART_SIZE_BYTES` | `--part-size-bytes` | `8388608` (8 MiB) | Preferred part size requested when creating upload sessions. |
| `PROGRESS_INTERVAL` | `--progress-interval` | `10s` | Minimum interval between `task.progress` updates. A task whose progress has not changed since its last update sends none. |
| `PING_INTERVAL` | `--ping-interval` | `25s` | WebSocket `ping` keepalive interval. |
| `TORRENT_METADATA_TIMEOUT` | `--torrent-metadata-timeout` | `1h` | Fail a torrent download that receives no metadata within this long. |
| `TORRENT_STALL_TIMEOUT` | `--torrent-stall-timeout` | `6h` | Fail a torrent download that receives no new bytes for this long. |
| `TORRENT_LISTEN_PORT` | `--torrent-listen-port` | `0` | Fixed BitTorrent listen port (`0`: random, as before). Set it to a fixed port when the node's network allows only that port in. |
| `NODE_NAME` | `--node-name` | host name | Display name reported to the instance on join; defaults to the host name. |
| `MAX_CONCURRENT_TASKS` | `--max-concurrent-tasks` | `0` | Most download tasks that run at once across every session; extra tasks wait in a queue and start when a slot frees (`0`: unlimited). |
| `LOG_LEVEL` | `--log-level` | `info` | `debug`, `info`, `warn`, or `error`. Shared with `downloader join`. |

The node is named after its host name, which `docker run --hostname` sets. When an instance refuses the node's session with `401` or `403`, the node drops that attachment and logs it; its other attachments keep running.

Both torrent timeouts count from when the task starts or resumes on this node, so a restart or a pause starts them again, and only while the torrent downloads: storing its files never times out. A torrent that times out fails with an error that says `torrent stalled:` and which limit it hit, and Airtrove then takes another release for the request.

When neither seeding limit is set, the agent does not seed. When one is set, seeding stops at that limit; when both are set, it stops at whichever is reached first. A flag overrides its environment variable. Files of a seeding torrent stay in `DOWNLOAD_DIR` until seeding stops, and are removed when the agent shuts down.

## Building Locally

```bash
cd downloader
go test ./...
docker build -t downloader:local .
```
