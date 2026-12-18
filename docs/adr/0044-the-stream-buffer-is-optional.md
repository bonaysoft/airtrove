# ADR 0044: The stream buffer is optional

- Status: accepted
- Date: 2026-12-17
- Amends: [ADR 0004](0004-one-downloader-and-an-r2-stream-buffer.md), decision 3

## Context

ADR 0004 streams a file still downloading through the R2 bucket `STREAM_BUFFER`. R2 needs a subscription added once in the Cloudflare dashboard, so every new fork had to add it before its first deploy, even when nobody would play a download before it is stored. Adding the binding in the dashboard instead does not last, because `wrangler deploy` replaces a Worker's bindings with its configuration, and every upgrade deploys again.

## Decision

1. **The deploy decides the binding.** `wrangler.toml` keeps declaring `STREAM_BUFFER`. `pnpm run deploy` creates the bucket when the account has R2, and publishes the Worker without the binding when the bucket does not exist. An account without R2 deploys everything else.
2. **The Worker reads the binding.** Without it, nothing offers to play a download before it is stored: the web app, the admin task view and Stremio offer only stored files, the node is not asked for parts, and a piece it sends is refused. Admin › Instance shows whether playing while downloading is on.
3. **Turning it on is enabling R2 and deploying again.** No setting in Airtrove switches it.

## Consequences

- A fork deploys without any R2 step. Playing while downloading appears after R2 is enabled and the next deploy, such as an upgrade.
- The deploy treats any other failure to read the bucket as an error, so an outage cannot silently drop the binding.
