# Accounts

People sign in to Airtrove's own accounts, built on [Better Auth](https://better-auth.com): an email and password, or a passkey. There is no self-registration. The first visitor of a fresh instance creates its administrator, and the administrator adds everyone else from Admin › Users: either with an initial password the member replaces at their first sign-in, or, on Pro, by an email invite whose link lets the member choose their own password. The product behavior is specified in [`spec/features/auth.feature`](../spec/features/auth.feature) and [`spec/features/users.feature`](../spec/features/users.feature).

`/api` accepts only these accounts' sessions ([ADR 0009](adr/0009-own-accounts-on-better-auth.md)).

## Configuration

| Variable | Meaning |
| --- | --- |
| `PUBLIC_APP_ORIGIN` | Optional. Exact public origin, with no path. It is the cookie and passkey origin, and the passkey relying-party ID is its host name. Unset, it is the origin saved in Admin › Instance, which the first request sets until an administrator changes it. |
| `CRYPTO_SECRET` | The instance secret, at least 32 characters, that the session, credential and download-reference secrets are derived from. `pnpm run deploy` makes one whenever the Worker has none and sets it as a Worker secret; nothing else makes one up, so a Worker without it serves an error naming it. A new one signs everyone out, and the administrator enters the storage and Trakt credentials again. |
| `EMAIL` binding | Cloudflare Email Service. With it and a sender address set in Admin › Instance, a forgotten password is reset through a mailed link that lasts 30 minutes. Without a sender, the reset screen tells people to ask the administrator, who sets a new initial password from Admin › Users. |

`CRYPTO_SECRET` is a Worker secret the deploy sets, and makes again if it is lost ([ADR 0031](adr/0031-the-instance-secret-is-a-worker-secret.md)). `pnpm dev` writes a local one to `.dev.vars` before it starts.

## Sign-in rules

- A failed password sign-in answers "email or password is incorrect" whichever was wrong. After five failures in a row for one email, that email is refused for five minutes, even with the right password.
- Sessions last seven days and are listed, with the device, under Settings › Account, where the user can sign out other devices. Changing or resetting a password signs out the other sessions.
- Adding a passkey requires a session signed in within the last day.
- An account with `must_change_password` set can only choose a new password until it does; the API answers `403 password-change-required`. Accounts an administrator adds or resets get it.

## Migrating an instance from external OIDC

An instance from the external-OIDC era keeps every user ID, so every record a user owns, their Jellyfin app passwords, and their Stremio addon link stay theirs. The users only lack a password, which the operator issues once after the migration.

1. Export the D1 database and keep the export as the rollback point.
2. Before deploying, optionally set `CRYPTO_SECRET` as a Worker secret; without it the deploy makes one and says so. Set the mail sender in Admin › Instance afterwards if wanted. Remove `OIDC_ISSUER`, `OIDC_CLIENT_ID`, `OIDC_CLIENT_SECRET`, `OIDC_TOKEN_ENDPOINT_AUTH_METHOD`, `OIDC_ADMIN_SUBJECTS` and `OIDC_LEGACY_BINDINGS_JSON`, which nothing reads any more.
3. Deploy with `pnpm deploy`, which applies the migrations just before the new Worker goes live; between the two, the old Worker fails against the new schema. The migrations rename `users.oidc_email` to `email` in lowercase, add the account tables, and drop the OIDC sessions and login transactions, which signs everyone out. Emails are lowercased before the unique email index is built, so two users whose emails differ only in case stop the migration; merge or rename one first. Roles stay as they were, so the OIDC-era administrator remains administrator.
4. Issue initial passwords with `pnpm accounts:issue-passwords --remote`. It gives every active user without a password a random initial one, prints each email with its password once, and stores only the hash. Hand them out privately; each user replaces theirs at the first sign-in. A user without an email stops the script; set one with `UPDATE users SET email = '…' WHERE id = '…'` and run it again.
5. Sign in as the administrator, replace the initial password, and add a passkey under Settings › Account.

Between steps 3 and 4 the instance has users but no passwords, so nobody can sign in and the create-administrator screen does not appear. Run step 4 straight after step 3.

To roll back, deploy the previous Worker and restore the export from step 1. Accounts, passwords and passkeys created after the migration are lost.

## Operational checks

1. `GET /auth/session` without a cookie answers `setupRequired: false` on an instance with accounts, and `passwordReset` matches the mail configuration.
2. Sign in, reload, and sign out in a real browser. The session cookie is `__Secure-app.session_token`, Secure, HttpOnly, SameSite=Lax, and Path `/`.
