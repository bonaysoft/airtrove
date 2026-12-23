# Run a download node

**English** · [简体中文](download-node.zh-CN.md)

A download node fetches releases and saves them to your cloud drive. If you use hosted download, you do not need one. Run your own to download on your own hardware: a computer, NAS or server that stays on. It only makes outbound connections, so it works behind a home router with no port opened, and it never holds your drive's credentials.

## Install

In Airtrove, open Admin › Downloads and choose **Add node**. Pick how to run it, and Airtrove shows a command with your address and a join code already filled in. The code works once, within 24 hours.

- **Docker**: run the command.
- **Docker Compose**: save the text as `docker-compose.yml`, then run `docker compose up -d` in its folder.
- **Synology**: in Container Manager, open **Project › Create**, choose **Create docker-compose.yml**, and paste the text.
- **Run directly**: see [Run without Docker](#run-without-docker).

The node appears in Admin › Downloads once it connects, and you can rename it there.

The node keeps its identity in `/data/state`, inside the `downloader-data` volume the command creates. Keep that volume: a node that loses it has to join again with a new code.

## Update

Admin › Downloads says when a node is out of date and shows the update command. With Docker Compose, run this in the folder of `docker-compose.yml`:

```bash
docker compose pull && docker compose up -d
```

With `docker run`:

```bash
docker pull ghcr.io/bonaysoft/airtrove-agent:latest && docker rm -f downloader && \
  docker run -d --name downloader --restart unless-stopped -v downloader-data:/data ghcr.io/bonaysoft/airtrove-agent:latest
```

If you added settings with `-e`, add them to this command as well. A node running without Docker updates itself.

## Serve more than one instance

One node can download for several Airtrove instances. Add a node in the other instance, then give its address and join code to the running one:

```bash
docker exec downloader downloader join https://<other-instance> <join-code>
```

Each instance's files stay apart, and each download goes only to the storage of the instance that asked for it.

## Settings

The defaults suit most nodes. To change one, set it as an environment variable, under `environment:` in Docker Compose or with `-e` in `docker run`. Without Docker, each one is also a flag, such as `--seed-ratio` for `SEED_RATIO`, and the flag wins.

| Variable | Default | What it does |
| --- | --- | --- |
| `SEED_RATIO` | `0` | Keeps sharing a finished torrent until it has uploaded this many times its size, such as `1.5`. `0` sets no ratio. |
| `SEED_TIME` | `0s` | Keeps sharing a finished torrent for this long, such as `24h`. `0s` sets no time. |
| `MAX_CONCURRENT_TASKS` | `0` | How many downloads run at once; the rest wait. `0` is no limit. |
| `TORRENT_LISTEN_PORT` | `0` | A fixed BitTorrent port, for a network that lets only that port in. `0` picks one at random. |
| `TORRENT_METADATA_TIMEOUT` | `1h` | Gives up on a torrent that has found no file information for this long. |
| `TORRENT_STALL_TIMEOUT` | `6h` | Gives up on a torrent that has received nothing for this long. |
| `UPLOAD_CONCURRENCY` | `4` | How many parts of a file upload at once. |
| `PART_SIZE_BYTES` | `8388608` | The upload part size to ask for, 8 MiB. The drive may require another. |
| `NODE_NAME` | host name | The name the node gives when it joins. |
| `AIRTROVE_URL`, `NODE_TOKEN` | — | The instance to join at startup and its join code. Skipped once the node has joined it. |
| `STATE_DIR` | `/data/state` | Where the node keeps its identity and the instances it joined. |
| `DOWNLOAD_DIR` | `/data/downloads` | Where downloads are kept until they are uploaded. |
| `LOG_LEVEL` | `info` | `debug`, `info`, `warn` or `error`. |
| `PROGRESS_INTERVAL` | `10s` | The shortest time between progress reports. |
| `PING_INTERVAL` | `25s` | How often the node signals that its connection is alive. |
| `AUTO_UPDATE` | `true`, `false` in Docker | Whether the node updates itself. |
| `UPDATE_CHANNEL` | the running version's | `stable`, `edge` (every change) or `nightly` (once a day). |
| `UPDATE_CHECK_INTERVAL` | `1h` | How often it checks for an update. |

By default a torrent stops and its files are removed as soon as they are in your drive. With `SEED_RATIO` or `SEED_TIME` set, sharing goes on until the first limit is reached, and the files take up disk space until then.

When a torrent times out, Airtrove tries another release for the request.

## Run without Docker

On Linux the node also runs as a single program. For an ARM machine, replace `amd64` with `arm64` in both places:

```bash
curl -fsSL https://github.com/bonaysoft/airtrove/releases/download/downloader-edge/downloader-linux-amd64 -o downloader
chmod 0755 downloader
```

This is the `edge` build, which updates with every change. From v1.2.0 on, each [release](https://github.com/bonaysoft/airtrove/releases) also carries the stable build under the same file name.

Then run the **Run directly** command from Admin › Downloads in that folder. The default folders are under `/data`, so as a user who cannot write there, set `STATE_DIR` and `DOWNLOAD_DIR` as well.

The node checks for updates about once an hour, and restarts into a new version when no download or upload is running. If the new version fails to start, it goes back to the previous one. `./downloader update --check` tells you whether there is an update, and `./downloader update` installs it now.

To keep it running with systemd, first create the folders it uses and move the program into place:

```bash
mkdir -p ~/airtrove/bin ~/airtrove/state ~/airtrove/downloads ~/.config/systemd/user
mv downloader ~/airtrove/bin/
```

Then join with that state folder, using the address and an unused join code from Admin › Downloads:

```bash
~/airtrove/bin/downloader join --state-dir ~/airtrove/state https://<your-instance> <join-code>
```

Save this as `~/.config/systemd/user/airtrove-node.service`:

```ini
[Unit]
Description=Airtrove download node

[Service]
Type=exec
Environment=STATE_DIR=%h/airtrove/state
Environment=DOWNLOAD_DIR=%h/airtrove/downloads
ExecStart=%h/airtrove/bin/downloader
Restart=on-failure
RestartSec=5

[Install]
WantedBy=default.target
```

Start it, and let it run while you are signed out:

```bash
systemctl --user enable --now airtrove-node
loginctl enable-linger
```

On a small or shared machine, `Environment=GOMEMLIMIT=128MiB`, `Environment=UPLOAD_CONCURRENCY=2` and `Environment=MAX_CONCURRENT_TASKS=1` keep its use of memory and network low.
