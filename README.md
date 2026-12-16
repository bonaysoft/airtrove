<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/brand/airtrove-wordmark-on-dark.svg">
  <img alt="Airtrove" src="docs/brand/airtrove-wordmark-on-light.svg" height="64">
</picture>

### A private media library in the cloud. No NAS: a large cloud drive is enough.

Ask for a film, series, album or book. Airtrove fetches it into your own cloud drive,<br>files it, and plays it in the browser, in any Jellyfin-compatible player, and in Stremio.

[![CI](https://github.com/bonaysoft/airtrove/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/bonaysoft/airtrove/actions/workflows/ci.yml)
[![License: AGPL-3.0](https://img.shields.io/badge/license-AGPL--3.0-blue.svg)](LICENSE)
[![Runs on Cloudflare Workers](https://img.shields.io/badge/runs%20on-Cloudflare%20Workers-F38020?logo=cloudflare&logoColor=white)](https://workers.cloudflare.com)

[Why](#why-airtrove) · [Compared](#compared-with-the-arr-stack-and-holyarrs) · [Features](#features) · [Self-hosting](#self-hosting) · [How it works](#how-it-works) · [Contributing](#contributing)

![Discover](docs/screenshots/discover.jpg)

</div>

## Why Airtrove

Sharing a media library with family and friends usually means a request app, Sonarr, Radarr and Lidarr, a download client, and Plex or Jellyfin, wired together on a NAS or an always-on server with local disks. Airtrove is one app that does all of it, and it needs no hardware of yours: it runs on Cloudflare Workers, downloads on hosted download nodes, and keeps the library in a cloud drive you already pay for.

| 1. Ask | 2. It arrives | 3. Play it anywhere |
| :---: | :---: | :---: |
| [![Title page](docs/screenshots/media-detail.jpg)](docs/screenshots/media-detail.jpg) | [![Downloads](docs/screenshots/downloads.jpg)](docs/screenshots/downloads.jpg) | [![Library](docs/screenshots/library.jpg)](docs/screenshots/library.jpg) |
| A member requests a title; their approval policy decides whether it goes straight through. | A download node picks a release by your rules and uploads it into your drive, filed for media servers. | The browser, Infuse, Swiftfin, any Jellyfin client and Stremio play the same library. |

## Compared with the *arr stack and HolyArrs

[HolyArrs](https://github.com/HolyArrs/HolyArrs) also replaces the *arr stack with one app. The difference is where everything lives: HolyArrs is a Docker container next to your downloader and media server on your own machine, and Airtrove replaces those too and keeps nothing on your machine.

| | The usual stack | HolyArrs | Airtrove |
| --- | --- | --- | --- |
| Apps to run | Seerr, Sonarr, Radarr, Lidarr, Prowlarr, Bazarr, a download client, a media server | HolyArrs, a download client, a media server | Airtrove |
| Runs on | Your server | Your server, as one Docker container | Your Cloudflare account |
| Library lives on | Local disks or a NAS | Local disks or a NAS | S3, R2, MinIO, ZPan, Google Drive or OneDrive |
| Downloads with | qBittorrent, SABnzbd and the like | Your qBittorrent, Transmission, Deluge, rTorrent, aria2, SABnzbd or NZBGet | Hosted download nodes, or a [download node](downloader/README.md) you run with no inbound ports |
| Serves players through | Plex, Jellyfin or Emby | Plex, Jellyfin or Emby, which it notifies | Its own Jellyfin-compatible server, a Stremio addon per member, and a web player |
| Plays while downloading | No | No | Yes, in the browser |
| Media kinds | Films, series, music | Films, series, music | Films, series, music, books |
| Price | Free | Free | Free |

<sub>HolyArrs as its README describes version 1.3.29, December 2026.</sub>

If you already run a NAS with Plex or Jellyfin and want to keep it, HolyArrs fits into that setup. If you would rather run no machine at all, Airtrove is the whole setup.

## Features

**Discover and request.** Films, series and anime come from TMDB, and music and books from AirMeta, which composes MusicBrainz, ListenBrainz, Open Library, Douban and more, with charts, genres, people, artist pages and a calendar of what airs next. A request the member's policy approves is fulfilled without anyone touching it. Following an artist, author or series tells you of new works, or requests them.

**Get it into your drive.** Hosted download nodes fetch each file and upload it straight into your storage with short-lived grants, never holding storage credentials. Torrent search is opt-in: a new instance has no indexer until the administrator adds one. Albums no indexer has can be fetched song by song from an account connected at the music index.

**An organized library.** Everything arrives identified by the title it was requested as and laid out for media servers. Several versions of a title (4K, 1080p) are kept as versions, and identical copies in different storages are one version with several locations. Films get subtitles fetched and fitted to their version, and metadata is refreshed in the background.

**Play anywhere.** Jellyfin-compatible players sign in to the built-in server with an app password and see films, series, music and books. Each member installs their own Stremio addon. In the browser, video and music play and EPUB and PDF books open in place, and a torrent still downloading plays and seeks while the node fetches the pieces you are watching first.

**Private by default.** There is no self-registration: the first visitor creates the administrator, who adds everyone else. Members sign in with an email and password or a passkey. Storage and connector credentials are encrypted at rest. The interface is in English and Simplified Chinese.

## Self-hosting

You need a GitHub account, a Cloudflare account and a cloud drive Airtrove can write to. Cloudflare builds and deploys your copy, so nothing runs on your machine.

### 1. Deploy your fork

1. [Fork this repository](https://github.com/bonaysoft/airtrove/fork) into your GitHub account.
2. In the Cloudflare dashboard, open [R2 Object Storage](https://dash.cloudflare.com/?to=/:account/r2/overview) and add the R2 subscription once. It costs nothing within R2's free monthly usage, and the deploy cannot create its bucket without it.
3. Open [Create a Worker](https://dash.cloudflare.com/?to=/:account/workers-and-pages/create), choose **Connect GitHub**, and pick your fork.
4. Clear the **Build command**, set the **Deploy command** to `pnpm run deploy`, and deploy. The first deploy creates the D1 database, R2 bucket and queue, applies migrations, and deploys the Worker.

No secret is required: the deploy sets the instance secret as the Worker secret `CRYPTO_SECRET`, makes one on a fork's first deploy, and says so in the build log. Keep that value: a Worker secret cannot be read back, and every session and stored credential is derived from it. To choose it yourself, set `CRYPTO_SECRET` of at least 32 random characters with `wrangler secret put CRYPTO_SECRET` before the first deploy.

### 2. Set up the instance

Open the Worker's address as soon as it is deployed, because whoever visits first creates the administrator account. That visit's address becomes the site's, which Admin › Instance can change.

After creating the administrator, follow the onboarding page: connect a cloud account to switch on the official hosted downloader (or join a self-hosted download node), add an indexer, and add a storage. Metadata sources and members are set up in Admin once the three steps are done.

Password-reset and notification mail goes out through [Cloudflare Email Service](https://developers.cloudflare.com/email-service/): onboard your sending domain, then set the sender address in Admin › Instance. [Accounts](docs/accounts.md) covers account settings and upgrading an instance from external OIDC.

### Music index

Music sources are optional. Before adding a key, set `MUSIC_INDEX_URL` in the Worker configuration to the HTTPS origin of an index you trust with your music accounts. Replace the upstream deployment's URL when self-hosting. Set `MUSIC_INDEX_KEY` with `pnpm exec wrangler secret put MUSIC_INDEX_KEY` and deploy. Never put the key in the URL. Without a key no connection or transfer runs.

On upgrade, the next scheduled run transfers existing sources to this origin using a key authorized for imports. It checks the remote account ID before switching each source. If the index already has another account, resolve the mismatch there. The original encrypted data stays in place for rollback to the previous Worker. Changing the origin after a transfer does not send the old credentials again.

In Admin → Music sources, open the index to manage accounts and then connect the desired platforms. Search by song name and choose a recording to request it for the library or download it directly to your device.

### Updating

Open your fork's **Actions** tab and enable workflows once to turn on automatic upgrades: the `Auto Upgrade` workflow checks daily for new minor and patch releases and pushes them to your fork, where Workers Builds deploys the release and applies its migrations. Major releases open a reminder issue instead so you can review breaking changes before upgrading.

To update manually at any time, open your fork on GitHub and choose **Sync fork**, or run **Actions → Auto Upgrade** (with `allow_major` checked for a major release). If a release changes `.github/workflows/`, GitHub's default token cannot push workflow files; sync once from the repository page, or add a PAT with `repo` and `workflow` scopes as the `UPGRADE_TOKEN` secret.

### Editions

Community is free and caps what one instance holds; Plus, a monthly license bought in the cloud, raises those caps, and Pro, bought once, lifts them and adds weekly request quotas, automatic upgrades, several versions of a title, machine-translated subtitles and email invitations. The caps are configuration in the cloud, per edition, which signs them: the instance verifies that signature before it enforces anything, so what an edition allows changes without redeploying the instance.

## How it works

```mermaid
flowchart LR
  subgraph CF["Your Cloudflare account"]
    W["Airtrove Worker<br/>API · web app · Jellyfin server · Stremio addon"]
    D1[("D1")]
    R2[("R2 stream buffer")]
    W --- D1
    W --- R2
  end
  P["Browser · Jellyfin players · Stremio"] --> W
  N["Download node"] -- "outbound WebSocket" --> W
  N -- "direct upload" --> S[("Your cloud drive<br/>S3 · ZPan · Google Drive · OneDrive")]
  P -- "short-lived link" --> S
  W -- "metadata" --> M["AirMeta or TMDB, MusicBrainz, Open Library…"]
```

The control plane is a [Hono](https://hono.dev) app on [Cloudflare Workers](https://workers.cloudflare.com) that serves the React web app, keeps its state in [D1](https://developers.cloudflare.com/d1/), and talks to download nodes through a Durable Object. Archived media plays from a short-lived link to your storage, so its bytes never pass through the Worker. Only a file still downloading is streamed through the Worker, from verified pieces buffered in [R2](https://developers.cloudflare.com/r2/) ([ADR 0004](docs/adr/0004-one-downloader-and-an-r2-stream-buffer.md)).

Public metadata comes through [AirMeta](https://airmeta.tftt.cc), which needs no API key, or straight from each provider with your own key. Every outside service an instance reads is listed, and can be switched, on Admin › Metadata ([ADR 0006](docs/adr/0006-metadata-sources-through-airmeta.md)).

Every instance serves its OpenAPI document at `/api/openapi.json` and a Scalar reference at `/api/docs`, for a signed-in account session ([ADR 0009](docs/adr/0009-own-accounts-on-better-auth.md)).

## Contributing

Issues and pull requests are welcome; a first pull request asks you to sign the [Contributor License Agreement](.github/CLA.md). [CONTRIBUTING.md](CONTRIBUTING.md) covers local development, the architecture's boundaries, the gates every change passes, and the tests. What the product does is specified in [`spec/`](spec/README.md), the architecture decisions are in [`docs/adr/`](docs/adr/), and the visual system is in [DESIGN.md](DESIGN.md).

To report a security issue, follow [SECURITY.md](SECURITY.md) instead of opening an issue.

## Disclaimer

Airtrove ships with no content and no torrent site enabled, and it does not host or proxy media for others. It is meant for personal and household use. You are responsible for what you download and for following the laws and service terms where you live. Running it commercially is at your own risk and liability.

## License

[AGPL-3.0-only](LICENSE). If you run a modified Airtrove for others over a network, you must offer them its source.
