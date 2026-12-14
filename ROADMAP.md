# Airtrove Roadmap

This roadmap says what each version delivers. What Airtrove is for, and what it deliberately does not do, is in [PRODUCT.md](PRODUCT.md). What actually shipped in each release is in the [releases](https://github.com/bonaysoft/airtrove/releases).

## Release plan

A minor version is released on the 1st and the 16th of each month (UTC) with what `main` holds by then, and its fixes ship as weekly patch releases until the next one. The instance at airtrove.tftt.cc runs `main`, so this schedule is for self-hosted instances, which the `Auto Upgrade` workflow keeps on the latest minor and patch. Only the version in progress has a number, and its issues are in that version's milestone. Below it the plan is a queue in priority order: **Next** is what the coming versions take from, top first, and **Later** has no date. An item gets a version when it is taken into the release in progress. What did not make a release moves to the next one.

| Version | Focus | What it delivers |
|---------|-------|------------------|
| v1.0 · In progress | **First release** | Requests fulfilled by download nodes into your cloud drive, an organized library of films, series, anime, music and books, and playback in the browser, Jellyfin clients and Stremio |
| Next | **Audiobooks in players** | Audiobooks through Jellyfin and Audiobookshelf clients ([#212](https://github.com/bonaysoft/airtrove/issues/212)) |
| Later | **Trakt** | Scrobble what a member watches to Trakt ([#485](https://github.com/bonaysoft/airtrove/issues/485)) |
| Later | **Fanart.tv artwork** | Fanart.tv artwork for titles, once a plugin can take a configured key ([#484](https://github.com/bonaysoft/airtrove/issues/484)) |
