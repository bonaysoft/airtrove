# Self-hosting Airtrove

You need a GitHub account, a Cloudflare account and a cloud drive or S3-compatible bucket Airtrove can write to. Cloudflare builds and deploys your copy.

## Deploy your fork

1. [Fork the repository](https://github.com/bonaysoft/airtrove/fork) into your GitHub account.
2. Open [Create a Worker](https://dash.cloudflare.com/?to=/:account/workers-and-pages/create), choose **Connect GitHub**, and pick your fork.
3. Clear the **Build command**, set the **Deploy command** to `pnpm run deploy`, and deploy. The first deploy creates the D1 database and queue, applies migrations, and deploys the Worker.

To play a film or an episode while it downloads, open [R2 Object Storage](https://dash.cloudflare.com/?to=/:account/r2/overview) and add the R2 subscription once, before or after the first deploy. It costs nothing within R2's free monthly usage. The next deploy creates the stream buffer bucket and binds it, and Admin › Instance shows playing while downloading as on. Without R2, a download plays once it is stored.

The first deploy also generates the instance secret and stores it as the Worker secret `CRYPTO_SECRET`; there is nothing to keep. If it is ever lost, the next deploy makes a new one: everyone signs in again, and the administrator enters the storage and Trakt credentials again.

## Set up the instance

Open the Worker's address as soon as it is deployed, because whoever visits first creates the administrator account. That visit's address becomes the site's, which Admin › Instance can change.

The onboarding page then takes three steps in order:

1. **Add an indexer**, where releases are searched. For music, add a music index that speaks Torznab as a Torznab indexer for music.
2. **Add a storage**, the cloud drive the library lives in.
3. **Set up a downloader**: connect a cloud account at [cloud.tftt.cc](https://cloud.tftt.cc) to switch on hosted download, which comes with a free monthly allowance, or join a [download node](../downloader/README.md) you run.

Metadata sources and members are set up in Admin once the three steps are done. Password-reset and notification mail goes out through [Cloudflare Email Service](https://developers.cloudflare.com/email-service/): onboard your sending domain, then set the sender address in Admin › Instance. [Accounts](accounts.md) covers account settings.

## Connect a cloud drive

In Admin › Storages, add an account, check the connection and choose a folder for downloads. If you run your own node, update it alongside Airtrove before choosing one of the new drives. Older nodes cannot answer the new file hash challenges. Existing Aliyun Drive and ZPan uploads use their original protocol.

| Drive | What you need |
| --- | --- |
| 115 | An App ID and the 115 app to scan the code |
| Baidu Netdisk | Your app's API Key and Secret Key, then approval in Baidu |
| Aliyun Drive | Authorization through Aliyun Drive |
| Quark, UC, Tianyi Cloud | A current web session cookie for that drive |
| China Mobile Cloud Drive | The Basic authorization value from your session |
| 123Pan, Guangya | The access token from your session |
| PikPak | A personal access token |
| Xunlei | The access token, device ID and captcha token from the same session |

Keep these values private. Enter them only on an instance you trust. When a session expires or you revoke access, edit the storage to renew it. A web session for share access on Aliyun Drive, 115 or Baidu is optional. Ordinary downloads and uploads work without it.

The node checks whether the drive already has the file and uploads any missing data. Baidu parts pass through your instance in chunks of at most 4 MiB. Guangya uploads currently require an Aliyun OSS destination. 123Pan supports 16 MiB and 32 MiB parts. The new drive integrations have been tested against simulated provider responses. Check a small upload and playback with your account before moving a library.

## Update

Open your fork's **Actions** tab and enable workflows once. The `Auto Upgrade` workflow then checks daily for new minor and patch releases and pushes them to your fork, where Workers Builds deploys them. A major release opens a reminder issue instead, so you can review its breaking changes first.

To update by hand, choose **Sync fork** on your fork's GitHub page, or run **Actions › Auto Upgrade** (check `allow_major` for a major release). GitHub's default token cannot push changes to `.github/workflows/`, so when a release changes them, sync once from the repository page, or add a token with `repo` and `workflow` scopes as the `UPGRADE_TOKEN` secret.

## Editions

Community is free and caps how many storages, download nodes, indexers, notification channels, list links and members an instance holds. Plus is a monthly license that raises those caps. Pro is bought once, lifts them, and adds several versions of a title, automatic replacement with a better release, weekly request quotas, machine-translated subtitles and email invitations. Both are bought in the instance's connected cloud account and apply at its next sync, without a redeploy. Admin › Site shows the edition, its caps and how much of each is used.
