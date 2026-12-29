# Self-hosting Airtrove

**English** · [简体中文](self-hosting.zh-CN.md)

You need a GitHub account, a Cloudflare account, and a cloud drive or S3-compatible bucket for the library. Everything is done in the browser: Cloudflare builds and runs your copy, and its free plan is enough for a household.

## Deploy your fork

1. [Fork the repository](https://github.com/bonaysoft/airtrove/fork) into your GitHub account.
2. Open [Create a Worker](https://dash.cloudflare.com/?to=/:account/workers-and-pages/create), choose **Connect GitHub**, and pick your fork.
3. Clear the **Build command**, set the **Deploy command** to `pnpm run deploy`, and deploy. The first deploy creates the database and queue Airtrove needs and generates the secret that protects your saved credentials.
4. Open the Worker's address as soon as the deploy finishes, and create your account. Whoever does this first becomes the administrator.

To use your own domain, add it to the Worker in the Cloudflare dashboard under **Settings › Domains & Routes**, then save it as the site address in Admin › Instance. Do this before members add passkeys, because a passkey works only on the address it was made on. In mainland China, where `workers.dev` addresses often fail to load, you need a domain of your own.

### Play while downloading

By default a download plays once it is stored. To play films and episodes while they download, open [R2 Object Storage](https://dash.cloudflare.com/?to=/:account/r2/overview) and add the R2 subscription, which costs nothing within its free monthly usage. The next deploy turns the feature on, and Admin › Instance then shows it as on. To deploy right away, retry the latest build on the Worker's **Deployments** page.

## Set up the instance

After you create the administrator account, Airtrove walks you through three steps, of which the last can wait:

1. **Add an indexer**, which is where Airtrove searches for releases. For music, add a music index that speaks Torznab.
2. **Add a storage**, the drive the library lives in. [Connect a cloud drive](#connect-a-cloud-drive) lists what each one asks for.
3. **Set up a downloader.** The simplest is hosted download: connect an account at [cloud.tftt.cc](https://cloud.tftt.cc), which comes with a free monthly allowance. To download on your own computer, NAS or server instead, [run a download node](download-node.md).

If you choose **Set up later** at the third step, you can still scan and play what the drive already holds, and save shares to it. Requests that need a download wait, and continue by themselves once you add a downloader in Admin › Downloads.

With a cloud account connected, your own nodes also report the size and hashes of the files they download to a shared cache, never the files or who asked for them. In return you can look up whether a drive already holds a file. Admin › Site turns this off.

## Add family and friends

Airtrove has no public registration. In Admin › Users, choose **Add member**, set an initial password, and pass it on privately; the member replaces it at their first sign-in. With Pro you can email an invite instead, and the member sets their own password from the link.

When a member forgets their password, set a new initial one in Admin › Users. To let members reset it themselves by email, onboard your sending domain in [Cloudflare Email Service](https://developers.cloudflare.com/email-service/), then set the sender address in Admin › Instance. Notifications by email use the same address.

## Connect a cloud drive

In Admin › Storages, choose **Add storage** and pick your drive. The wizard shows the steps and links for it, tests the connection, and lets you choose the library folder.

| Drive | What you need |
| --- | --- |
| Google Drive, OneDrive | A free OAuth app you create at Google or Microsoft |
| ZPan | Your ZPan sign-in |
| Aliyun Drive | The Aliyun Drive app to scan a code, or your own open platform app |
| Quark, UC, Tianyi Cloud | [CookieCloud](#cookiecloud) |
| 123 Pan, China Mobile Cloud Drive | [CookieCloud](#cookiecloud), or your own open platform app |
| Baidu Netdisk | Tokens from the OpenList authorization page, or your own open platform app |
| 115 | An App ID from the 115 open platform, and the 115 app to scan a code |
| Guangya | A cloud membership, a Client ID, and the Guangya app to scan a code |
| PikPak | Premium, and a personal access token that can read and write files |
| Cloudflare R2, Backblaze B2, AWS S3, Aliyun OSS, Tencent COS, MinIO and other S3-compatible storage | The bucket and an access key that can read and write it |

Some drives have limits of their own:

- **Quark** plays free accounts at 480p; higher quality needs its SVIP membership.
- **UC** gives free accounts only the versions of a film it lets them watch.
- **123 Pan** limits each file to 10 GB when you connect with your own app.
- **China Mobile Cloud Drive**, connected with your own app, gives Airtrove only the app's own folder.

Connecting Aliyun Drive by code or Baidu Netdisk by OpenList passes the sign-in, and each later renewal, through OpenList's service. Use your own open platform app if you do not want that.

Airtrove stores every credential encrypted. When a sign-in expires, reconnect the drive by editing it in Admin › Storages. Before you move a large library, upload and play one small file.

If a drive plays slowly, open its menu in Admin › Storages and choose **Playback line**. **Test all lines** times each way its files can reach the device you are on, and **Switch to this line** changes to the one you select. When every line is equally slow, the drive is probably limiting the account.

### CookieCloud

[CookieCloud](https://github.com/easychen/CookieCloud) is a browser extension and a small server that carry your browser's sign-in to a drive over to Airtrove. The drives marked above connect through it. For Aliyun Drive, 115 and Baidu Netdisk it is optional, and lets Airtrove save files shared on the same drive straight into yours.

1. Install the extension and choose a server. Airtrove runs on Cloudflare, so the server needs an address the internet can reach.
2. Turn on local storage sync in the extension, which Aliyun Drive and 123 Pan need. If you limit which sites it syncs, include the ones you use: `quark.cn`, `uc.cn`, `cloud.189.cn`, `123pan.com`, `yun.139.com`, `alipan.com`, `115.com` or `baidu.com`.
3. Sign in to the drive in that browser, then sync once.
4. In Admin › Storages, open **CookieCloud**, enter the server address, UUID and password, and sync. Then add the drive.

Airtrove decrypts the data itself, so the password never reaches the CookieCloud server, and it keeps only the sign-ins of the drives above. Each drive can be connected this way with one account.

## Update

Open your fork's **Actions** tab and enable workflows once. From then on `Auto Upgrade` checks daily for new minor and patch releases, and Cloudflare deploys them. A major release opens an issue in your fork instead, so that you can read what changes first.

To update by hand, choose **Sync fork** on your fork's GitHub page, or run **Actions › Auto Upgrade**, with `allow_major` checked for a major release.

GitHub does not let the automatic update change workflow files. When a release does, an issue in your fork asks you to sync by hand. To avoid that step, add a token with the `repo` and `workflow` scopes to your fork as the secret `UPGRADE_TOKEN`.

If you run your own download node, [update it](download-node.md#update) as well.

## Editions

**Community** is free and limits how many storages, download nodes, indexers, notification channels and members an instance has. **Plus** is a monthly license that raises those limits. **Pro** is bought once and removes them. It also adds several versions of a title, automatic replacement with a better release, weekly request quotas, machine-translated subtitles and email invites.

Buy either in the cloud account your instance is connected to. It applies at the next sync, with nothing to redeploy. Admin › Site shows your edition, its limits and how much of each you use.

## If everyone is signed out after a deploy

The deploy keeps a generated secret on the Worker, named `CRYPTO_SECRET`. If it is deleted, the next deploy makes a new one. Everyone then signs in again, and the administrator enters the storage and Trakt credentials again. The library and the files are not affected.
