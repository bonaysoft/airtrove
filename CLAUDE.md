# Airtrove — agent guide

Media discovery SPA that saves remote resources into downloaders. Hono API on
Cloudflare Workers (serving the React SPA as static assets) + D1.

## Architecture (the `hono-cf-clean-arch` skill is the full spec)

The server is cut twice and no further
([ADR 0025](docs/adr/0025-modules-call-down-and-publish-up.md)): into modules, each one
independent piece of the business, and inside each module into layers. A
`server/modules/<module>/` holds `domain/` (pure rules), `usecases/` (over its `ports.ts`,
taking `deps` first, typed in `usecases/deps.ts`), `repos/` (the only place drizzle and the
schema are touched), `gateways/` and `providers/` (the only place `fetch` is called) and
`http/` (Hono routes and zod validation, mounted from `http/routes.ts`).

Each module names the modules it uses in `USES` (`.dependency-cruiser.cjs`, which
bstack-lint runs as `app/module-boundaries`). A module calls down: it imports a module it uses through that module's
`index.ts`, which exports only what code outside the module imports, while files inside a
module, its tests included, import each other directly. It
tells a module it does not use by publishing up: `deps.events.publish` sends an event its
publisher declares, and `eventSubscribers` in `composition.ts` is the one list of who handles
it, in the order they run. A subscriber that throws is run again from `jobs`, so each is safe
to run twice. `composition.ts` fills a port only from a module its owner uses or from the
runtime. A repo writes only its module's tables and reads only those of the modules its
module uses, as `server/test-support/table-ownership.test.ts` checks. A module that limits
what it holds passes its own count to platform's `assertWithinLimit`.

The modules, each using only modules listed before it:

- `platform` — the site's settings with Admin › Instance, secrets, jobs, leases, the events,
  the edition's limits and the license, background tasks, and the LiveHub through which each
  module announces changes of its own repositories to open pages.
- `identity` — accounts, members, app passwords and each member's settings.
- `notifications` — each member's inbox, the channels, the event matrix and the deliveries.
- `metadata` — the outside sources of Admin › Metadata (`metadata_sources`), AirMeta and the
  providers read through them, and the reads other modules make of them.
- `storage` — the storages, their ZPan authorization and opening a stored or archived file.
- `library` — the one catalog, the files filed in it, storage scans, subtitles, metadata
  refresh and preferences, and the built-in Jellyfin server's sign-in and storages.
- `shelf` — each member's state on the catalog, apart from the library because the library
  does not need it: marks, play state, song lists, playlists, collections, book
  places and annotations. It deletes a removed member's rows on `member.removed`.
- `acquisition` — indexers, music sources and platforms, downloaders, their nodes and order,
  downloads and their uploads.
- `requests` — the requests with their fulfilment, quotas and each member's request policy.
  `composition.ts` assembles each media kind from the library's, acquisition's and requests'
  faces of it.
- `subscriptions` — follows, outside lists, synced playlists, connected accounts and
  connectors, and the one subscription check.
- `views` — what a screen or a client is shown from several modules, and any question asked
  of several modules, such as which works the sweep may remove. It uses every module, keeps no
  table, and no module imports it. Its routes read; a write goes to the module that owns the
  data.

Outside the modules, `server/` holds only what `OUTSIDE_MODULES` names:

- `kernel/` — errors, HTTP helpers, the request protocol and health-check streaks, and in
  `kernel/domain/` the pure rules several modules share.
- `db/` — the schema and client; `observability/` — tracing; `env.ts`, `config.ts`.
- The Workers entry: `composition.ts` (`createDeps(env)`, which builds each module over D1
  through its `wiring.ts`, the only file besides the API tests allowed to import a
  `wiring.ts`, so that importing a module's `index.ts` does not load drizzle), `app.ts`
  (mounts each module's routes, public ones before the auth middleware), `worker.ts` (fetch,
  scheduled, queues), `job-handlers.ts` and `background-task-actions.ts`, `durable-objects/`,
  `jellyfin.ts` (the airfin-core server, mounted from `worker.ts`), and `openapi/` (the
  document of the whole API).

`shared/` is the API contract imported by both halves: each module's DTOs in
`shared/types/<module>.ts`, the kinds every module names in `shared/types/common.ts`, and
pure helpers. `src/` is the React SPA, not governed by the server layers (see the skill's
lightweight frontend rules), and `src/shared/api/` mirrors the server's routes. Path aliases:
`@/` → `src/`, `@server/` → `server/`, `@shared/` → `shared/`. Use `@server/` to reach another module or the kernel, `./` within a module.

## API cost

Every request spends a self-hosted owner's Workers and D1 usage, and every read of AirMeta
spends a service the instance shares with every other. So a page renders from one to
three API calls composed on the server, and a list never requests details per item.
Airtrove keeps a copy in D1 only of what members hold in their library, scraped when added;
its background refreshers keep failures with a retry time, run one at a time under a D1
lease, are capped per run, and stop while `metadataCooldownUntil` holds. Public metadata
(charts, discographies, artist profiles, covers of items nobody holds, id matching) comes
from one composed AirMeta endpoint per need; Airtrove keeps no copy of it, and public data
AirMeta does not compose yet calls for a new AirMeta endpoint, not a table here. A 429
from AirMeta becomes `MetadataBusyError` (503 `metadata-busy`), never a retry. The reasons
are in [ADR 0020](docs/adr/0020-views-read-what-the-instance-keeps.md) and
[ADR 0021](docs/adr/0021-airmeta-composes-public-metadata.md).

## Outside sources

Airtrove reads no outside metadata service (metadata, artwork, charts, schedules) that
is not listed on Admin › Metadata › Sources, because the administrator must see every
outside service their instance uses. A proxy connection reads an upstream through AirMeta without an instance key.
A direct connection reads the upstream itself, using the instance key when required.
Both connections use the same provider logic. AirMeta always serves composed data
and has its own direct row. List upstreams used only by composed endpoints there.
A source that requires an instance key has a switch and a key setting.
TMDB and fanart.tv stay on while a connection is available.
Sources that need no credentials stay on while available unless they change what titles show.
Bangumi starts off. Douban Book starts on when available. Both have switches.
Image URLs in metadata answers, such as TMDB images,
Cover Art Archive artwork and Open Library covers, need no separate declaration, whether a
browser loads them or Airtrove's server reads them as stored, as for a playlist collage. Declare a
service Airtrove's server calls to reach another host, such as the Douban cover proxy.
Before code reads a new one:

1. Add its provider id to `MetadataProviderId` and map it in `METADATA_PROVIDER_SOURCES`
   (`server/modules/metadata/usecases/addon-state.ts`) to the row that controls it: a primary
   source, or an add-on in `METADATA_ADDON_IDS` with its access (`key`, `optional-key`, `public`, `airmeta`).
2. Give the add-on a row in `ADDON_ROWS` (`src/routes/media-sources.tsx`), its copy in
   `src/i18n.ts`, and a sample in `readMetadataSample`.
3. Read it only through `addonSources` / `enabledAddons`, which honour the switch and
   AirMeta's listing.

`addon-state.test.ts` fails when a use case reads AirMeta's providers directly,
and `metadata-cloud.test.ts` when a provider has no row (spec
`metadata/source-listed-before-use`).

## Gates

CI runs every gate below on each PR. Locally, run only the tests `bstack-lint --affected`
lists for the change, because the full `pnpm test` takes minutes and CI repeats it anyway.

- `pnpm lint` — Biome.
- `bstack-lint` — the bstack handbook's rules and the project's in `spec/rules/`, the
  architecture boundaries among them, over the branch's changes. The pre-commit hook runs
  it (the pinned command is in `.husky/pre-commit`), and so does CI.
- `pnpm typecheck` — tsc (server + web).
- `pnpm test` — vitest `unit` (node) + `api` (workerd + real D1) projects.
- `pnpm build` — vite/Workers build.

`pnpm cf-typegen` regenerates the (gitignored) env types from wrangler.toml +
`.dev.vars.example`; it also runs on install.

## Notes

- Documents for the people who use or deploy Airtrove, which are `README.md`,
  `docs/self-hosting.md` and `docs/download-node.md`, each have a Chinese version beside them
  in `<name>.zh-CN.md`. A change to one changes both, and names the web app's controls as
  `src/i18n.ts` does in that language. Documents for developers are in English only.
- Env type is `Cloudflare.Env` (generated); edit bindings in `wrangler.toml`, not by hand.
- Migrations are generated, never hand-written: edit `server/db/schema.ts`, then
  `pnpm db:generate` (drizzle-kit) emits the diff into `migrations/`. The first file is
  the baseline of ADR 0024, generated from an empty database. CI fails if `schema.ts`
  changed without generating.
- A setting is a key in `shared/settings.ts`, which gives its type: the site's in
  `site_settings`, read through `deps.siteSettings`, and a member's in `user_settings`, read
  through `deps.userSettings`. A new setting adds a key and regenerates the migration (the
  key is in a `CHECK`), never a table. A key listed in `SECRET_SITE_SETTING_KEYS` is stored
  encrypted.
- Verification accounts, local and production: see AGENTS.md.
