-- December 2026 backend fixes, part 1 of 2: new columns and tables.
-- Additive: the Worker that is live today keeps working after it. Run once,
-- BEFORE deploying the new Worker.

-- 1 once the address is proven (emailed link, Apple sign-in, password reset).
ALTER TABLE accounts ADD COLUMN email_verified INTEGER NOT NULL DEFAULT 0;
-- The Google account a role belongs to; filled in at its first sign-in.
ALTER TABLE users ADD COLUMN google_sub TEXT;

-- Single-use links for confirming an address or resetting a password.
CREATE TABLE IF NOT EXISTS account_tokens (
  token_hash TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  kind       TEXT NOT NULL,               -- 'verify' | 'reset'
  newsletter INTEGER NOT NULL DEFAULT 0,  -- join the newsletter on confirming
  expires_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_account_tokens_account ON account_tokens (account_id);

-- Counters behind the limits on sign-ups, logins, reports and so on.
CREATE TABLE IF NOT EXISTS rate_limits (
  key      TEXT PRIMARY KEY,              -- SHA-256 of what is being counted
  count    INTEGER NOT NULL,
  reset_at INTEGER NOT NULL               -- unix seconds
);

-- One newsletter a month, with a row for each recipient.
CREATE TABLE IF NOT EXISTS newsletter_runs (
  month        TEXT PRIMARY KEY,          -- 'YYYY-MM'
  subject      TEXT NOT NULL,
  html         TEXT NOT NULL,
  started_at   TEXT DEFAULT (datetime('now')),
  locked_until INTEGER NOT NULL DEFAULT 0,
  done_at      TEXT
);
CREATE TABLE IF NOT EXISTS newsletter_sends (
  month  TEXT NOT NULL,
  email  TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending', -- 'pending' | 'sent' | 'failed'
  PRIMARY KEY (month, email)
);
