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
| Quark Drive | A Quark Agent application, or both OpenList tokens and the matching App ID and Sign Key. Public registration and large-file playback remain unverified. Membership alone may be insufficient. |
| 115 | An App ID and the 115 app to scan the code |
| Baidu Netdisk | Your app's API Key and Secret Key, then approval in Baidu |
| Aliyun Drive | Authorization through Aliyun Drive |
| 123 Pan | Your open platform Client ID and Client Secret |
| China Mobile Cloud Drive | A [registered WEB application](https://open.yun.139.com/open/index.html#/help-document-new/index?type=API) with App ID, App Key and Secret Key. Approve at China Mobile and return to Airtrove. |
| Guangya | With a cloud membership, choose Become a developer in [TOKEN management](https://www.guangyapan.com/#/app/token). Enter the Client ID and approve in the Guangya app. Any additional device authorization permissions remain unverified. |
| PikPak | A [personal access token](https://mypikpak.com/en-US/help-center/connected_apps/personal_access_tokens) with file permissions. PikPak requires Premium to create one. |

The [OpenList Quark relay](https://github.com/OpenListTeam/OpenList-APIPages/blob/main/src/driver/quarkpan_oa.ts) sends the browser back to OpenList. It does not issue application signing keys. If you have the matching App ID and Sign Key, select Quark Drive on [OpenList](https://api.oplist.org/), approve access, then choose **Import from OpenList** in Airtrove. Paste the Access Token and Refresh Token into their separate fields. Airtrove verifies the account directly with Quark. Renewal sends the refresh token to `api.oplist.org` in a query parameter, which the relay may log. Agent grants never use this relay.

Keep application secrets and personal tokens private. Airtrove stores credentials encrypted. Reconnect the drive if you revoke its grant. Drive setup never needs a browser cookie, a copied HTTP header or a second account for shares.

The node checks whether the drive already has the file and uploads missing data. Baidu parts pass through your instance in chunks of at most 4 MiB. Guangya uploads currently require an Aliyun OSS destination. The 123 Pan V1 upload API limits each file to 10 GB. Its presigned URLs keep the account token off the node.

The new integrations have been tested against simulated provider responses. China Mobile requires a signed developer agreement, IP and authorization URL allowlists, and an existing application folder. The node uploads sequential ranges to that folder. Tianyi is unavailable for new connections. The [application process](https://miniapp.cloud.189.cn/doc/miniapp/introduction/quickstart/register/create.html) requires a verified developer and approval. Its [mini program authorization](https://miniapp.cloud.189.cn/doc/miniapp/develop/server/mp/ecloud/getECloudToken.html) requires a mini program session and [approved server IP addresses](https://miniapp.cloud.189.cn/doc/miniapp/develop/server/tutorial/usage.html). The mini program must call `ok.login` to obtain a temporary code. An ordinary web login cannot supply this code. Airtrove has no published Tianyi mini program and the file driver cannot yet use the resulting grant. Check a small upload and playback with your account before moving a library.

## Update

Open your fork's **Actions** tab and enable workflows once. The `Auto Upgrade` workflow then checks daily for new minor and patch releases and pushes them to your fork, where Workers Builds deploys them. A major release opens a reminder issue instead, so you can review its breaking changes first.

To update by hand, choose **Sync fork** on your fork's GitHub page, or run **Actions › Auto Upgrade** (check `allow_major` for a major release). GitHub's default token cannot push changes to `.github/workflows/`, so when a release changes them, sync once from the repository page, or add a token with `repo` and `workflow` scopes as the `UPGRADE_TOKEN` secret.

## Editions

Community is free and caps how many storages, download nodes, indexers, notification channels, list links and members an instance holds. Plus is a monthly license that raises those caps. Pro is bought once, lifts them, and adds several versions of a title, automatic replacement with a better release, weekly request quotas, machine-translated subtitles and email invitations. Both are bought in the instance's connected cloud account and apply at its next sync, without a redeploy. Admin › Site shows the edition, its caps and how much of each is used.
