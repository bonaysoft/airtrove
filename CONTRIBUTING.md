# Contributing to Airtrove

Thanks for your interest in improving Airtrove. This guide covers everything you need to
develop, test, and submit changes. For a high-level "what and why", see the
[README](README.md).

## Prerequisites

- **Node.js ≥ 24** and **pnpm 10** (the repo pins exact versions via `volta` and
  `packageManager`).
- A Cloudflare account is only needed for deployment, not for local development —
  the dev server runs Workers locally via Wrangler/Miniflare with a local D1.

## Setup

```bash
git clone https://github.com/bonaysoft/airtrove.git
cd airtrove
pnpm install          # also runs `cf-typegen` to generate env types
```

Create a `.dev.vars` by copying `.dev.vars.example` and fill in its secrets.
Security-critical configuration is validated fail-fast. See
[Accounts](docs/accounts.md).

Start the app:

```bash
pnpm dev              # http://localhost:7171
```

`.dev.vars.example` is also the source of binding/var names for `wrangler types`, so
keep its keys in sync when you add a binding.

## Project layout

The server is cut into modules ([ADR 0025](docs/adr/0025-modules-call-down-and-publish-up.md));
[CLAUDE.md](CLAUDE.md#architecture-the-hono-cf-clean-arch-skill-is-the-full-spec) describes
each module and what may live outside them, and bstack-lint enforces it through dependency-cruiser.

## Gates

All of these must pass; CI runs them. Run them locally before opening a PR:

| Command | What it checks |
| --- | --- |
| `pnpm lint` | Biome (lint + format). |
| `bstack-lint` | the bstack handbook's rules, `spec/`, and the rules in `spec/rules/`, the architecture boundaries among them, over what the branch changed; the pre-commit hook runs it, and CI runs it with `--base` set to the PR's base. |
| `pnpm typecheck` | `tsc` for both server and web. |
| `pnpm quality:inventory` | Gherkin/native-test traceability, evidence paths, and static skip/focus audit. |
| `pnpm test` | Vitest `unit`, `web`, `browser` and `api` projects. |
| `pnpm test --project unit --coverage && pnpm exec tsx scripts/check-changed-unit-coverage.ts` | repository baseline regression and 90% changed-executable-line threshold across every task-owned Unit module. |
| `pnpm test:e2e` | the built app in real Chromium, one instance per Playwright worker: first run, sign-in, downloads through a real node, streaming and the reader. |
| `pnpm build` | Vite / Workers production build. |

Quick fixes: `pnpm lint:fix` (Biome autofix) and `pnpm format`.

## Testing

Tests run on three tiers:

- **Unit** — pure node tests (`vitest --project unit`), including
  `pnpm test --project unit --coverage`.
- **API** — run in `workerd` against a real local D1 (`vitest --project api`), so
  routes and repos are exercised end-to-end against SQLite.
- **E2E** — Playwright (`pnpm test:e2e`) drives the built app (SPA + Worker), with
  an instance of its own for each worker; see [AGENTS.md](AGENTS.md).
  `node scripts/e2e-self-hosted-stack.mjs` runs the whole self-hosted pipeline with
  Docker: a local Knaben test source, the `DownloaderHub` Durable Object, a real
  `downloader/` container, a direct multipart upload to MinIO, and SHA-256 verification.

Every suite writes a JUnit report under `reports/`, which is ignored.

`pnpm exec vitest` runs Vitest in watch mode.

## Release verification

Before merging a release-please PR, run the production smoke suite by hand and
paste its per-flow output into a comment on that PR. Merge the release PR only
after every flow passes on production.

```sh
source ~/.config/realmroot/agent-tester.env
SMOKE_EMAIL="$AGENT_TESTER_EMAIL" SMOKE_PASSWORD="$AGENT_TESTER_PASSWORD" pnpm smoke
```

The suite uses Chrome and defaults to `https://airtrove.tftt.cc`. Set
`SMOKE_BASE_URL` to check another deployed instance with the fixtures in
[`smoke/fixtures.ts`](smoke/fixtures.ts). Run one smoke session at a time
with the dedicated administrator account. Keep the fixture's reserved request
and the smoke app password label for the suite. If Chrome is missing, install it
with `pnpm exec playwright install chrome`. The smoke command connects to the
deployed app directly and runs outside CI. The held-film check leaves the shared
account's playback history alone and verifies media playback through the player.

The acquisition check uses the standing copy of *A Trip to the Moon* (1902)
on Google Drive. It downloads the pinned Internet Archive release and replaces
that reserved MP4 at its existing path. Keep the file and release reserved for
smoke. The run verifies that the library still has one copy, plays it, and removes
its temporary download record. If the standing file needs to be restored, archive
the pinned release from the fixtures file to Google Drive once before running
the suite.

### Local browser verification

A fresh local store opens on the create-administrator screen; create one there
and add members from Admin › Users. Passkeys work on `http://localhost`.

## Database & migrations

Migrations are **generated, never hand-written**:

1. Edit `server/db/schema.ts`.
2. Run `pnpm db:generate` (drizzle-kit) to emit the diff into `migrations/`.
3. Apply locally with `pnpm db:migrate:local` (or `:remote` for deployed Workers).

Upgrading an instance from external OIDC has its own runbook in
[Accounts](docs/accounts.md).

`pnpm db:check` validates the schema. CI fails if `schema.ts` changed without
generating a migration. The legacy `0001`–`0010` SQL files predate drizzle-kit and
remain as applied history; `migrations/meta/` is drizzle's baseline snapshot.

## Code generation

- `pnpm cf-typegen` regenerates the (gitignored) `Cloudflare.Env` types from
  `wrangler.toml` + `.dev.vars.example`. It also runs on install. Edit bindings in
  `wrangler.toml`, never the generated types by hand.

## Conventions

- **Commits** follow [Conventional Commits](https://www.conventionalcommits.org/)
  with a scope, e.g. `feat(library): …`, `refactor(server): …`, `test(api): …`,
  `chore(infra): …`. The `husky` pre-commit hook formats staged files with `lint-staged` and runs `bstack-lint`.
- **Style** is enforced by Biome — don't fight the formatter.
- **Design** changes should respect the system documented in [DESIGN.md](DESIGN.md).

## Submitting a pull request

1. Branch off `main`.
2. Make your change with tests where it makes sense.
3. Ensure every gate above passes locally.
4. Open a PR with a clear description of the what and why.
5. Sign the [Contributor License Agreement](.github/CLA.md) when the CLA bot asks, by commenting on the PR. It is signed once and covers every later contribution. You keep the copyright in your work, and the agreement lets the project stay under AGPL-3.0 while it may also be offered under other terms, such as a commercial license.
