# Backend

The API behind theutahview.com and the apps: one Cloudflare Worker
(`deploy/worker.js`) with a D1 database, KV and R2 storage. It is live
production with real reader data. See `docs/BACKEND.md` for how clients use it.

## Test

```sh
cd backend && npm ci && npm test
```
Runs the real Worker locally with an empty database. Google, Apple, Resend and
Firebase are stand-ins; nothing reaches the live site.

## Deploy

Only after Ryan's OK, from the repo root, in this order:

1. New migrations, one at a time:
   `wrangler d1 execute utv-db --remote --file=backend/migrations/<file>.sql`
2. The Worker: `wrangler deploy --config backend/deploy/wrangler.toml`
3. The website, if `site/` or `functions/` changed (see `CLAUDE.md`).

The migrations hold every change since October 2026. The tables from before
that (stories, users, subscribers, site_config, pages, audit_log) were made by
hand; `test/base-schema.sql` is a reconstruction from the Worker's queries, for
tests only. Save the real one with
`wrangler d1 export utv-db --remote --no-data --output=backend/schema.sql`.

## Accounts

- **Editors** use Google sign-in and the `users` table. A role is tied to the
  Google account that first uses it; granting access again resets that.
- **Readers** use Google, Apple or email and password. Until an email account's
  address is confirmed it works normally but has its own saved list
  (`acct:<id>` in `saved_stories`) and can't reach anything else stored for
  that address.
- Passwords are salted PBKDF2-SHA256 at 100,000 rounds, the most Workers allow.
  Sessions last 30 days, renew while in use and are stored hashed.

## Secrets

Set with `wrangler secret put`, never committed: `RESEND_API_KEY`,
`REPORTS_EMAIL`, `UNSUB_SECRET`, `FCM_SERVICE_ACCOUNT`, `APPLE_TEAM_ID`,
`APPLE_KEY_ID`, `APPLE_PRIVATE_KEY`, `IG_ACCESS_TOKEN`, `IG_USER_ID`.
