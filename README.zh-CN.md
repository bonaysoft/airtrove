<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/brand/airtrove-wordmark-on-dark.svg">
  <img alt="Airtrove" src="docs/brand/airtrove-wordmark-on-light.svg" height="64">
</picture>

### 打造你的空中宝藏

Airtrove 是一个不需要服务器的媒体服务器：一个应用顶九个，<br>从找片、下载到播放，家人朋友打开就能看。

[![Release](https://img.shields.io/github/v/release/bonaysoft/airtrove?sort=semver)](https://github.com/bonaysoft/airtrove/releases)
[![CI](https://img.shields.io/github/actions/workflow/status/bonaysoft/airtrove/ci.yml?branch=main&label=CI)](https://github.com/bonaysoft/airtrove/actions/workflows/ci.yml)
[![License: AGPL-3.0](https://img.shields.io/badge/license-AGPL--3.0-blue)](LICENSE)
[![Runs on Cloudflare Workers](https://img.shields.io/badge/runs%20on-Cloudflare%20Workers-F38020?logo=cloudflare&logoColor=white)](https://workers.cloudflare.com)
[![GitHub stars](https://img.shields.io/github/stars/bonaysoft/airtrove?style=flat&logo=github)](https://github.com/bonaysoft/airtrove/stargazers)

[English](README.md) · **简体中文**

![发现页](docs/screenshots/discover.jpg)

</div>

## 为什么做 Airtrove

自己搭的家庭影音服务器，自己用着很顺手，可一旦要分享给家人朋友，麻烦就来了。服务器放在家里，家里网络一出问题，大家就都看不了。想在外面访问，要么把它暴露到公网，可你未必愿意，没有公网 IP 的话更是无从谈起；要么折腾 Tailscale、ZeroTier，让每个人在手机上先连 VPN 才能点播放。更别说这一整套都得你自己维护：机器、硬盘、Sonarr、Radarr、下载器，还有 Plex 或 Jellyfin。

Airtrove 要做的，就是不让这些麻烦落到家人朋友头上。它采用 Serverless 架构，跑在你自己 Cloudflare 账号的 Workers 上，免费套餐就够用。公网 HTTPS 地址、Cloudflare 的安全防护和稳定性都是现成的，家里不用放机器，也不用开端口。片库放在你的网盘里，下载节点从外部把文件存进去。对家人来说，Airtrove 就是一个网站、一个 App，登录就能看，和平时用的任何互联网服务没什么两样。

## 亮点

- **不用买硬件，也没有运行成本。** 不用 NAS，不用买硬盘，不用开端口。Airtrove 跑在 Cloudflare 的免费套餐上，片库放在你选的网盘或对象存储里。
- **想看什么，点一下就来。** 找到想看的，提个请求就行。审批通过后，Airtrove 会自动挑一个合适的资源，下载到你的网盘并整理好，全程不用人管。
- **自带 Jellyfin 服务。** 不用另外装 Plex、Jellyfin 或 Emby。Airtrove 本身就兼容 Jellyfin 协议，Infuse、Swiftfin 和各种 Jellyfin 客户端登录就能播。
- **每个成员一个 Stremio 插件。** 每人装上自己的插件，在 Stremio 里就能直接看片库，手边哪台设备装了 Stremio 都能看。
- **边下边播。** 还在下载的电影，浏览器里已经能播了，进度也能随意拖。
- **想看的都在一个库里。** 电影、剧集、动画、音乐、图书全都有，还有排行榜和播出日历；关注的歌手或作者出了新作品，会第一时间告诉你。
- **为家人朋友而设计。** 只能受邀加入，每个人提的请求怎么审批，由你给每个人单独定规则。

| 1. 提请求 | 2. 自动入库 | 3. 随处播放 |
| :---: | :---: | :---: |
| [![作品页](docs/screenshots/media-detail.jpg)](docs/screenshots/media-detail.jpg) | [![下载](docs/screenshots/downloads.jpg)](docs/screenshots/downloads.jpg) | [![片库](docs/screenshots/library.jpg)](docs/screenshots/library.jpg) |

## 工作原理

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/diagrams/how-it-works-dark.zh-CN.svg">
  <img alt="成员向 Airtrove 请求作品，下载节点把文件存进你的网盘，成员从片库里播放。" src="docs/diagrams/how-it-works-light.zh-CN.svg">
</picture>

Airtrove 跑在你自己账号的 Cloudflare Workers 上。有人请求一部作品时，下载节点会下载文件，再上传到你的网盘。如果网盘根据文件摘要确认可以秒传，节点就不用再上传文件内容。你可以用官方托管的下载节点，每月有免费额度，也可以[自己跑一个节点](docs/download-node.zh-CN.md)。

| | 常见方案 | Airtrove |
| --- | --- | --- |
| 要跑的东西 | Seerr、Sonarr、Radarr、Lidarr、Readarr、Bazarr、Prowlarr、下载器 | 只有 Airtrove |
| 媒体服务器 | Plex、Jellyfin 或 Emby，单独安装和维护 | 内置，Jellyfin 客户端直接用 |
| 跑在哪儿 | 家里的服务器或 NAS | 你的 Cloudflare 账号 |
| 片库存在哪儿 | 本地硬盘 | 你的网盘 |
| 边下边播 | 不支持 | 支持，在浏览器里 |

## 要花多少钱

家庭服务器还没开始放片子，钱就先花出去了：NAS 或小主机得买，大头更是硬盘，而且硬盘现在比前几年贵了不少。用 Airtrove，唯一的开销就是网盘会员，很多人本来就在交。

| | 家庭服务器 | Airtrove |
| --- | --- | --- |
| 硬件 | NAS 或小主机，一次性买断 | 不需要 |
| 存储 | 硬盘，得先买，满了或坏了还得再买 | 网盘会员，空间不够升级套餐就行 |
| 运行 | 24 小时开机的电费 | Cloudflare 免费套餐 |
| 外网访问 | 自己给每个人配 VPN 或内网穿透 | 开箱即用 |

## 快速开始

1. Fork 本仓库，按[部署指南](docs/self-hosting.zh-CN.md)部署到 Cloudflare Workers。
2. 打开部署好的网站，第一个访问的人会成为管理员。
3. 跟着引导完成设置：添加搜索来源、选好网盘、配置下载方式。
4. 把家人朋友加为成员。

[部署指南](docs/self-hosting.zh-CN.md)里还介绍了如何升级，以及[各个版本](docs/self-hosting.zh-CN.md#版本区别)的区别。免费的社区版一家人用足够了；想要更多，可以选 Plus 或 Pro。

## 为什么不用 HolyArrs？

[HolyArrs](https://github.com/HolyArrs/HolyArrs) 的出发点和我们一样：用一个应用替代 Sonarr、Radarr、Lidarr、Bazarr、Prowlarr 和 Seerr。区别在架构上。HolyArrs 是把传统家庭服务器方案做得更简单：一个容器跑在你的机器上，旁边是你的下载器和媒体服务器，文件都存在你的硬盘里。Airtrove 从一开始就是为云设计的，这些东西都不用放在你身边。

| | HolyArrs | Airtrove |
| --- | --- | --- |
| 应用跑在哪儿 | NAS 或服务器上的 Docker 容器 | Serverless，跑在你的 Cloudflare 账号上 |
| 片库存在哪儿 | 本机硬盘或局域网存储 | 你的网盘 |
| 文件怎么进来 | 本机下载器先下到本地硬盘，再导入片库 | 下载节点下载后存到网盘，只需出站连接，不用开端口 |
| 怎么播放 | 通过你另外维护的媒体服务器 | Airtrove 自己提供，Jellyfin 客户端、Stremio、浏览器都能播 |
| 你要维护什么 | 机器、硬盘、下载器、媒体服务器 | 什么都不用（使用托管下载时） |

**适合选 HolyArrs：** 你已经有 NAS 或家用服务器，片子就存在它的硬盘里，现在的媒体服务器也用得挺满意。

**适合选 Airtrove：** 你不想维护任何硬件，也不想单独养一个媒体服务器；希望家人朋友像用普通网络服务一样用它，不用连 VPN，也不用做任何设置。

## 常见问题

<details>
<summary><b>能用 Docker 部署到自己的 VPS 或 NAS 上吗？</b></summary>

目前还不行，但架构上完全可以。Airtrove 用到的 Cloudflare 能力，也就是数据库、队列、对象存储和长连接，都有能自己部署的替代品，所以只要出一个容器镜像，同一套应用就能跑在你自己的 VPS 或 NAS 上。在镜像发布之前，Airtrove 只能部署到 Cloudflare Workers。

</details>
<details>
<summary><b>需要付费的 Cloudflare 套餐吗？</b></summary>

不需要，免费套餐就够一家人用。

</details>
<details>
<summary><b>一定要自己跑下载节点吗？</b></summary>

不用。在 [cloud.tftt.cc](https://cloud.tftt.cc) 连接云账号，就会开通托管下载，每月有免费额度。如果更想用自己的机器下载，也可以在任意一台能上网的机器上跑一个[下载节点](docs/download-node.zh-CN.md)，不用开端口。

</details>
<details>
<summary><b>支持哪些网盘？</b></summary>

支持夸克网盘、UC 网盘、115 网盘、阿里云盘、百度网盘、123 云盘、天翼云盘、移动云盘、PikPak、光鸭云盘，以及 Google Drive、OneDrive、ZPan 和兼容 S3 的对象存储（如 Cloudflare R2、MinIO）。[部署指南](docs/self-hosting.zh-CN.md#连接网盘)列出了各网盘的授权方式和限制。

</details>
<details>
<summary><b>网盘里已经有电影和音乐了，Airtrove 能直接用吗？</b></summary>

能。扫描一下存储，Airtrove 就会识别网盘里已有的文件，整理进片库。

</details>
<details>
<summary><b>为什么搜不到某部电影、剧集或专辑？</b></summary>

Airtrove 的来源分两类，先弄清是哪一类出了问题。你能浏览和搜索到的内容，比如片名、封面、演员、曲目，来自 TMDB、MusicBrainz 这类元数据服务，在「管理 › 元数据」里能看到全部来源。它们只告诉你「有什么」，不管「去哪儿拿」。如果搜索里根本找不到某部作品，说明这些服务还没收录它，或者覆盖它的来源被关掉了。

请求的作品从哪儿获取，取决于管理员添加的索引器，而 Airtrove 默认一个都不带。能搜到却迟迟不入库，说明你添加的索引器里没有符合规则的资源。请求不会丢：它会一直等着，定期重新搜索，管理员也可以手动挑选资源。Airtrove 不提供、不推荐、也不为任何来源背书。添加哪些来源、你是否有权下载相应内容，都由你自己负责。

</details>
<details>
<summary><b>家人能用哪些 App 看？</b></summary>

所有能登录 Jellyfin 服务器的 App，比如 Infuse、Swiftfin 和 Jellyfin 官方客户端，另外还有 Stremio 和浏览器。

</details>
<details>
<summary><b>我的片子会经过别人的服务器吗？</b></summary>

下载时，文件会经过负责下载的节点。托管节点只拿到短期上传授权，拿不到你的网盘账号凭据。你也可以[自己跑一个节点](docs/download-node.zh-CN.md)，让文件只在自己的设备上下载。大多数网盘支持节点直传。上传到百度网盘时，实例会转发需要补传的分片，这样百度的访问令牌就能留在实例上。播放时，播放器优先从网盘直接拉流。网盘要求携带账号凭据时，由你的实例转发。

</details>
<details>
<summary><b>怎么升级？</b></summary>

在你 fork 出来的仓库里启用 GitHub Actions，之后它会自动升级。详见[部署指南](docs/self-hosting.zh-CN.md#升级)。

</details>

## 参与贡献

欢迎提 Issue 和 Pull Request，开始前可以先看看 [CONTRIBUTING.md](CONTRIBUTING.md)。发现安全问题，请按 [SECURITY.md](SECURITY.md) 的方式报告，不要直接开 Issue。

## 免责声明

Airtrove 本身不包含任何内容，也没有默认启用任何种子站点，更不为他人托管或代理媒体。它仅供个人和家庭使用。你下载了什么、是否遵守所在地的法律和各项服务条款，都由你自己负责。用于商业用途的风险和责任，由你自行承担。

## 许可证

[AGPL-3.0-only](LICENSE)。如果你修改了 Airtrove 并通过网络提供给他人使用，就必须向他们提供修改后的源代码。
