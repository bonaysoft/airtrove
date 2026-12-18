<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/brand/airtrove-wordmark-on-dark.svg">
  <img alt="Airtrove" src="docs/brand/airtrove-wordmark-on-light.svg" height="64">
</picture>

### Build your treasure trove in the air.

Airtrove is the media server that needs no server: one app that does the work of nine,<br>from finding a title to playing it, for everyone in your family.

[![Release](https://img.shields.io/github/v/release/bonaysoft/airtrove?sort=semver)](https://github.com/bonaysoft/airtrove/releases)
[![CI](https://img.shields.io/github/actions/workflow/status/bonaysoft/airtrove/ci.yml?branch=main&label=CI)](https://github.com/bonaysoft/airtrove/actions/workflows/ci.yml)
[![License: AGPL-3.0](https://img.shields.io/badge/license-AGPL--3.0-blue)](LICENSE)
[![Runs on Cloudflare Workers](https://img.shields.io/badge/runs%20on-Cloudflare%20Workers-F38020?logo=cloudflare&logoColor=white)](https://workers.cloudflare.com)
[![GitHub stars](https://img.shields.io/github/stars/bonaysoft/airtrove?style=flat&logo=github)](https://github.com/bonaysoft/airtrove/stargazers)

**English** · [简体中文](README.zh-CN.md)

![Discover](docs/screenshots/discover.jpg)

</div>

## Why Airtrove

A home media server is great for the person who built it. Sharing it with family and friends is where it gets hard. It sits behind your home internet, so it is only as reliable as your connection. To reach it from outside, you either expose it to the internet, which you may not want to or cannot do without a public IP, or you set up Tailscale or ZeroTier and ask everyone to turn on a VPN on their phone before they press play. And you keep all of it running yourself: the box, the disks, Sonarr and Radarr, a download client, and Plex or Jellyfin.

Airtrove is designed so that none of this reaches the people you share it with. It is serverless: it runs on Cloudflare Workers in your own Cloudflare account, where the free plan is enough, so it has a public HTTPS address, Cloudflare's security in front of it, and Cloudflare's uptime behind it, with no box at home and no port opened. The library lives in your cloud drive, and download nodes fill it from outside. For your family, Airtrove is just a website and an app they sign in to, like any other service on the internet.

## Highlights

- **No hardware, no running costs.** No NAS, no disks, no open ports. Airtrove runs on Cloudflare's free plan and keeps your library in a cloud drive or bucket you choose.
- **Ask, and it arrives.** Pick a title and request it. Once it is approved, Airtrove picks a good release, downloads it into your drive, and files it, with no one touching it.
- **A Jellyfin server built in.** No Plex, Jellyfin or Emby to install next to it. Airtrove itself speaks Jellyfin, so Infuse, Swiftfin and every Jellyfin app sign in and play your library.
- **A Stremio addon for every member.** Each member installs their own addon and finds the library right inside Stremio, on any device it runs on.
- **Play before it finishes.** A film still downloading already plays in the browser, and you can skip ahead.
- **Everything in one place.** Films, series, anime, music and books, with charts, a release calendar, and alerts when an artist or author you follow has something new.
- **Made for family and friends.** Invite-only, with each member's requests approved by a rule you set for them.

| 1. Ask | 2. It arrives | 3. Play it anywhere |
| :---: | :---: | :---: |
| [![Title page](docs/screenshots/media-detail.jpg)](docs/screenshots/media-detail.jpg) | [![Downloads](docs/screenshots/downloads.jpg)](docs/screenshots/downloads.jpg) | [![Library](docs/screenshots/library.jpg)](docs/screenshots/library.jpg) |

## How it works

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/diagrams/how-it-works-dark.svg">
  <img alt="Members request a title from Airtrove on your Cloudflare account. A download node saves it to your cloud drive, where members can stream it." src="docs/diagrams/how-it-works-light.svg">
</picture>

Airtrove runs on Cloudflare Workers in your own account. When someone requests a title, a download node fetches it and saves it to your drive. If the drive recognizes the file by its hashes, the node can skip the upload. You can use the hosted node with its free monthly allowance or [run a node yourself](downloader/README.md).

| | The usual setup | Airtrove |
| --- | --- | --- |
| What you run | Seerr, Sonarr, Radarr, Lidarr, Readarr, Bazarr, Prowlarr, a download client | Airtrove |
| Media server | Plex, Jellyfin or Emby, installed and kept separately | Built in, and works with Jellyfin apps |
| Where it runs | A server or NAS at home | Your Cloudflare account |
| Where the library lives | Local disks | Your cloud drive |
| Plays while downloading | No | Yes, in the browser |

## What it costs

A home server costs money before it plays anything: the NAS or mini PC, and above all the hard drives, which are the biggest part of the bill and cost more today than they used to. Airtrove's only cost is the cloud drive plan you may already pay for.

| | A home server | Airtrove |
| --- | --- | --- |
| Hardware | A NAS or mini PC, bought up front | None |
| Storage | Hard drives, bought up front, and again when they fill up or fail | A cloud drive plan; more space is a plan change |
| Running it | Electricity, around the clock | Cloudflare's free plan |
| Access from outside | A VPN or tunnel you set up for everyone | Included |

## Get started

1. Fork this repository and deploy it to Cloudflare Workers, as [Self-hosting](docs/self-hosting.md) walks through.
2. Open the new site. The first visitor becomes the administrator.
3. Follow the setup: add where to search, which drive to use, and how to download.
4. Add your family and friends as members.

[Self-hosting](docs/self-hosting.md) also covers updates and [editions](docs/self-hosting.md#editions). The free Community edition is enough for a household; Plus and Pro are there when you want more.

## Why not HolyArrs?

[HolyArrs](https://github.com/HolyArrs/HolyArrs) starts from the same idea: one app instead of Sonarr, Radarr, Lidarr, Bazarr, Prowlarr and Seerr. The difference is architecture. HolyArrs is the classic home-server design made simpler: one container that sits on your machine, beside your download client and your media server, and works on your disks. Airtrove is built for the cloud from the start, so none of those parts live with you.

| | HolyArrs | Airtrove |
| --- | --- | --- |
| Where the app runs | A Docker container on your NAS or server | Serverless, on your Cloudflare account |
| Where the library lives | Disks on that machine or your network | Your cloud drive |
| How files arrive | A download client on your machine writes to local disk, then it is imported | A download node fetches the files and saves them to your drive using only outbound connections |
| How you play | Through a separate media server you run | Served by Airtrove itself, to Jellyfin apps, Stremio and the browser |
| What you keep running | The machine, its disks, the download client, the media server | Nothing, with hosted download |

**Choose HolyArrs** if you already own a NAS or home server, keep your media on its disks, and are happy with the media server you run there.

**Choose Airtrove** if you do not want any hardware or a separate media server to look after, and want your family and friends to use it like any other online service, with no VPN and nothing to set up on their side.

## FAQ

<details>
<summary><b>Can I run it in Docker on my own VPS or NAS?</b></summary>

Not yet, but the design allows it. What Airtrove takes from Cloudflare, a database, a queue, object storage and long-lived connections, all have self-hosted equivalents, so a container image could run the same app on your own VPS or NAS. Until one is published, Airtrove deploys to Cloudflare Workers.

</details>
<details>
<summary><b>Do I need a paid Cloudflare plan?</b></summary>

No. The free plan runs Airtrove for a household.

</details>
<details>
<summary><b>Do I need to run a download node?</b></summary>

No. Connect a cloud account at [cloud.tftt.cc](https://cloud.tftt.cc) and hosted download is switched on, with a free monthly allowance. If you would rather download on your own machine, run a [download node](downloader/README.md) on anything with an internet connection, without opening a port.

</details>
<details>
<summary><b>Which cloud drives can hold the library?</b></summary>

Google Drive, OneDrive, ZPan, Aliyun Drive, Quark, 115, Baidu Netdisk, 123Pan, China Mobile Cloud Drive, PikPak and Guangya. You can also use S3 or a compatible service such as Cloudflare R2 or MinIO. UC and Tianyi Cloud are pending authorization support. See [drive setup and limits](docs/self-hosting.md#connect-a-cloud-drive).

</details>
<details>
<summary><b>My drive already has films and music in it. Can Airtrove use them?</b></summary>

Yes. A storage scan reads what the drive holds, identifies it, and files it in the library.

</details>
<details>
<summary><b>Why can't I find a film, series or album?</b></summary>

Airtrove has two kinds of sources, and it helps to know which one is missing. What you can browse and search, the titles, covers, cast and track lists, comes from metadata services such as TMDB and MusicBrainz, which Admin › Metadata lists. They describe what exists, not where to get it. If a title does not show up in search, those services do not know it yet, or the source that covers it is switched off.

Where a requested title is fetched from is up to the indexers the administrator adds, and Airtrove ships with none. A title you can find but that never arrives means none of your indexers lists a release that passes your rules. The request is not lost: it waits and is searched again, and an administrator can pick a release by hand. Airtrove does not supply, recommend or endorse any source. Which ones you add, and what you have the right to download, is up to you.

</details>
<details>
<summary><b>Which apps can my family watch on?</b></summary>

Any app that signs in to a Jellyfin server, such as Infuse, Swiftfin and the Jellyfin apps, plus Stremio and the browser.

</details>
<details>
<summary><b>Does my media pass through someone else's servers?</b></summary>

Your download node handles the files it fetches. A hosted node uses short-lived grants to upload them and never gets your account credentials. You can [run your own node](downloader/README.md) to keep downloads on your hardware. Most uploads go straight to storage. For Baidu Netdisk, your instance forwards the missing parts so the access token stays on the instance. During playback, the player streams from the drive directly when possible. Your instance streams files that require account credentials.

</details>
<details>
<summary><b>How do I update?</b></summary>

Your fork updates itself once you enable its GitHub Actions. [Self-hosting](docs/self-hosting.md#update) has the details.

</details>

## Contributing

Issues and pull requests are welcome. Start with [CONTRIBUTING.md](CONTRIBUTING.md). To report a security issue, follow [SECURITY.md](SECURITY.md).

## Disclaimer

Airtrove ships with no content and no torrent site enabled, and it does not host or proxy media for others. It is meant for personal and household use. You are responsible for what you download and for following the laws and service terms where you live. Running it commercially is at your own risk and liability.

## License

[AGPL-3.0-only](LICENSE). If you run a modified Airtrove for others over a network, you must offer them its source.
