# Self-hosting Airtrove

You need a GitHub account, a Cloudflare account and a cloud drive Airtrove can write to: S3 or anything that speaks it (R2, MinIO and the like), ZPan, Google Drive or OneDrive. Cloudflare builds and deploys your copy, so nothing runs on your machine.

## Deploy your fork

1. [Fork the repository](https://github.com/bonaysoft/airtrove/fork) into your GitHub account.
2. Open [Create a Worker](https://dash.cloudflare.com/?to=/:account/workers-and-pages/create), choose **Connect GitHub**, and pick your fork.
3. Clear the **Build command**, set the **Deploy command** to `pnpm run deploy`, and deploy. The first deploy creates the D1 database and queue, applies migrations, and deploys the Worker.

To play a film or an episode while it downloads, open [R2 Object Storage](https://dash.cloudflare.com/?to=/:account/r2/overview) and add the R2 subscription once, before or after the first deploy. It costs nothing within R2's free monthly usage. The next deploy creates the stream buffer bucket and binds it, and Admin › Instance shows playing while downloading as on. Without R2, a download plays once it is stored.

The first deploy also generates the instance secret and stores it as the Worker secret `CRYPTO_SECRET`. Every session and stored credential is derived from it, and a Worker secret cannot be read back. To keep a copy, choose it yourself: run `wrangler secret put CRYPTO_SECRET` with at least 32 random characters before the first deploy.

## Set up the instance

Open the Worker's address as soon as it is deployed, because whoever visits first creates the administrator account. That visit's address becomes the site's, which Admin › Instance can change.

The onboarding page then takes three steps in order:

1. **Add an indexer**, where releases are searched. For music, add a music index that speaks Torznab as a Torznab indexer for music.
2. **Add a storage**, the cloud drive the library lives in.
3. **Set up a downloader**: connect a cloud account at [cloud.tftt.cc](https://cloud.tftt.cc) to switch on hosted download, which comes with a free monthly allowance, or join a [download node](../downloader/README.md) you run.

Metadata sources and members are set up in Admin once the three steps are done. Password-reset and notification mail goes out through [Cloudflare Email Service](https://developers.cloudflare.com/email-service/): onboard your sending domain, then set the sender address in Admin › Instance. [Accounts](accounts.md) covers account settings.

## Update

Open your fork's **Actions** tab and enable workflows once. The `Auto Upgrade` workflow then checks daily for new minor and patch releases and pushes them to your fork, where Workers Builds deploys them. A major release opens a reminder issue instead, so you can review its breaking changes first.

To update by hand, choose **Sync fork** on your fork's GitHub page, or run **Actions › Auto Upgrade** (check `allow_major` for a major release). GitHub's default token cannot push changes to `.github/workflows/`, so when a release changes them, sync once from the repository page, or add a token with `repo` and `workflow` scopes as the `UPGRADE_TOKEN` secret.

## Editions

Community is free and caps how many storages, download nodes, indexers, notification channels, list links and members an instance holds. Plus is a monthly license that raises those caps. Pro is bought once, lifts them, and adds several versions of a title, automatic replacement with a better release, weekly request quotas, machine-translated subtitles and email invitations. Both are bought in the instance's connected cloud account and apply at its next sync, without a redeploy. Admin › Site shows the edition, its caps and how much of each is used.
