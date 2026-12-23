# 运行下载节点

[English](download-node.md) · **简体中文**

下载节点负责下载资源，再存进你的网盘。如果你用的是官方托管下载，就不需要它。想用自己的设备下载，可以在一台长期开机的电脑、NAS 或服务器上运行一个节点。节点只主动向外连接，放在家里的路由器后面也能用，不用开放端口。它也拿不到你的网盘账号凭据。

## 安装

在 Airtrove 里打开「管理 › 下载」，点「添加节点」，选择运行方式。Airtrove 会给出一段命令，里面已经填好了你的网址和加入码。加入码 24 小时内有效，只能用一次。

- **Docker**：直接运行这段命令。
- **Docker Compose**：把内容保存为 `docker-compose.yml`，在它所在的目录运行 `docker compose up -d`。
- **群晖**：在 Container Manager 里打开「项目 › 新增」，选择「创建 docker-compose.yml」，粘贴内容。
- **直接运行**：见[不用 Docker 运行](#不用-docker-运行)。

节点连上后，会出现在「管理 › 下载」里，名字可以在那里修改。

节点的身份信息保存在 `/data/state`，位于命令创建的 `downloader-data` 数据卷里。请不要删除这个数据卷，否则节点需要用新的加入码重新加入。

## 更新

节点版本过旧时，「管理 › 下载」会提示，并给出更新命令。如果用的是 Docker Compose，在 `docker-compose.yml` 所在的目录运行：

```bash
docker compose pull && docker compose up -d
```

如果用的是 `docker run`：

```bash
docker pull ghcr.io/bonaysoft/airtrove-agent:latest && docker rm -f downloader && \
  docker run -d --name downloader --restart unless-stopped -v downloader-data:/data ghcr.io/bonaysoft/airtrove-agent:latest
```

如果你之前用 `-e` 加过设置，这条命令里也要加上。不用 Docker 运行的节点会自动更新。

## 同时服务多个实例

一个节点可以给多个 Airtrove 实例下载。先在另一个实例里添加节点，再把它的网址和加入码交给正在运行的节点：

```bash
docker exec downloader downloader join https://<另一个实例的网址> <加入码>
```

各实例的文件互相分开，下载好的内容只会存进发起请求的那个实例的网盘。

## 设置

多数情况下用默认值就好。需要修改时，用环境变量设置：Docker Compose 写在 `environment:` 下面，`docker run` 用 `-e`。不用 Docker 时，也可以用同名的命令行参数，例如 `SEED_RATIO` 对应 `--seed-ratio`；两者都设置时，以命令行参数为准。

| 变量 | 默认值 | 作用 |
| --- | --- | --- |
| `SEED_RATIO` | `0` | 种子下载完后继续做种，直到上传量达到文件大小的这个倍数，例如 `1.5`。`0` 表示不按倍数做种。 |
| `SEED_TIME` | `0s` | 种子下载完后继续做种的时长，例如 `24h`。`0s` 表示不按时长做种。 |
| `MAX_CONCURRENT_TASKS` | `0` | 同时进行的下载数，其余的排队。`0` 表示不限。 |
| `TORRENT_LISTEN_PORT` | `0` | 固定的 BitTorrent 端口，适合只放行某个端口的网络。`0` 表示随机。 |
| `TORRENT_METADATA_TIMEOUT` | `1h` | 种子超过这个时长还没获取到文件信息，就放弃。 |
| `TORRENT_STALL_TIMEOUT` | `6h` | 种子超过这个时长没有下载到任何数据，就放弃。 |
| `UPLOAD_CONCURRENCY` | `4` | 上传一个文件时，同时上传的分片数。 |
| `PART_SIZE_BYTES` | `8388608` | 希望使用的上传分片大小，默认 8 MiB。网盘有要求时以网盘为准。 |
| `NODE_NAME` | 主机名 | 节点加入时使用的名字。 |
| `AIRTROVE_URL`、`NODE_TOKEN` | — | 启动时要加入的实例网址和加入码。已经加入过就会跳过。 |
| `STATE_DIR` | `/data/state` | 保存节点身份和已加入实例的目录。 |
| `DOWNLOAD_DIR` | `/data/downloads` | 存放下载文件的目录，上传完成前文件都在这里。 |
| `LOG_LEVEL` | `info` | 日志级别：`debug`、`info`、`warn` 或 `error`。 |
| `PROGRESS_INTERVAL` | `10s` | 两次进度上报之间的最短间隔。 |
| `PING_INTERVAL` | `25s` | 发送连接保活信号的间隔。 |
| `AUTO_UPDATE` | `true`，Docker 中为 `false` | 节点是否自动更新。 |
| `UPDATE_CHANNEL` | 与当前版本一致 | 更新渠道：`stable`（稳定版）、`edge`（每次改动都发布）或 `nightly`（每天一次）。 |
| `UPDATE_CHECK_INTERVAL` | `1h` | 检查更新的间隔。 |

默认情况下，文件存进网盘后，种子就会停止，本地文件也会删除。设置了 `SEED_RATIO` 或 `SEED_TIME` 后，节点会继续做种，先达到哪个限制就在哪时停止，在那之前文件会一直占用磁盘空间。

种子超时后，Airtrove 会为这个请求换一个资源再试。

## 不用 Docker 运行

在 Linux 上，节点也可以作为单个程序直接运行。ARM 设备请把下面的 `amd64` 换成 `arm64`：

```bash
curl -fsSL https://github.com/bonaysoft/airtrove/releases/download/downloader-edge/downloader-linux-amd64 -o downloader
chmod 0755 downloader
```

这是 `edge` 版，每次改动都会更新。从 v1.2.0 起，每个[正式版本](https://github.com/bonaysoft/airtrove/releases)也会附带同名的稳定版程序。

然后在同一目录运行「管理 › 下载」里「直接运行」给出的命令。默认目录在 `/data` 下，如果当前用户没有写入权限，还要设置 `STATE_DIR` 和 `DOWNLOAD_DIR`。

节点大约每小时检查一次更新，等没有下载和上传时再重启到新版本。新版本启动失败时，会自动退回上一个版本。运行 `./downloader update --check` 可以查看有没有更新，运行 `./downloader update` 可以立即更新。

想用 systemd 让它一直在后台运行，先建好目录，把程序放进去：

```bash
mkdir -p ~/airtrove/bin ~/airtrove/state ~/airtrove/downloads ~/.config/systemd/user
mv downloader ~/airtrove/bin/
```

再用「管理 › 下载」里的网址和一个还没用过的加入码加入实例：

```bash
~/airtrove/bin/downloader join --state-dir ~/airtrove/state https://<你的实例网址> <加入码>
```

把下面的内容保存为 `~/.config/systemd/user/airtrove-node.service`：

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

启动它，并让它在你退出登录后继续运行：

```bash
systemctl --user enable --now airtrove-node
loginctl enable-linger
```

在配置较低或多人共用的机器上，可以加上 `Environment=GOMEMLIMIT=128MiB`、`Environment=UPLOAD_CONCURRENCY=2` 和 `Environment=MAX_CONCURRENT_TASKS=1`，减少内存和网络占用。
