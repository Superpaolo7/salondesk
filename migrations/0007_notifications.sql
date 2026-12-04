-- SalonDesk schema v7: in-app notification centre + LINE Messaging API (shop owners & customers).
-- Applied automatically by the Worker (src/db.js). Do not run with `wrangler d1 migrations apply`.

CREATE TABLE IF NOT EXISTS notifications (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id INTEGER NOT NULL,            -- 0 = platform admin
  kind TEXT NOT NULL,
  title TEXT NOT NULL,
  body TEXT NOT NULL DEFAULT '',
  link TEXT NOT NULL DEFAULT '',
  dedupe_key TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  read_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_notifications_tenant ON notifications(tenant_id, id);
CREATE UNIQUE INDEX IF NOT EXISTS uq_notifications_dedupe ON notifications(tenant_id, dedupe_key) WHERE dedupe_key IS NOT NULL;

-- one LINE Official Account per shop (tenant_id 0 = platform owner's own OA)
CREATE TABLE IF NOT EXISTS line_channels (
  tenant_id INTEGER PRIMARY KEY,
  secret_enc TEXT NOT NULL,              -- channel secret, AES-GCM encrypted
  token_enc TEXT NOT NULL,               -- channel access token, AES-GCM encrypted
  basic_id TEXT NOT NULL DEFAULT '',     -- e.g. @123abcde (for add-friend / chat links)
  bot_name TEXT NOT NULL DEFAULT '',
  prefs TEXT NOT NULL DEFAULT '{}',
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- LINE users who get owner/staff alerts for a shop
CREATE TABLE IF NOT EXISTS line_recipients (
  tenant_id INTEGER NOT NULL,
  line_user_id TEXT NOT NULL,
  user_id INTEGER,                       -- app user who linked it
  display_name TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (tenant_id, line_user_id)
);

ALTER TABLE customers ADD COLUMN line_user_id TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS uq_customers_line ON customers(tenant_id, line_user_id) WHERE line_user_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS line_link_codes (
  code TEXT PRIMARY KEY,
  tenant_id INTEGER NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('owner','customer')),
  ref_id INTEGER,                        -- user id (owner) or customer id
  expires_at TEXT NOT NULL,
  used_at TEXT
);

-- every LINE message we try to send; dedupe_key makes reminders go out once
CREATE TABLE IF NOT EXISTS line_messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id INTEGER NOT NULL,
  kind TEXT NOT NULL,
  to_id TEXT NOT NULL,
  dedupe_key TEXT,
  status TEXT NOT NULL DEFAULT 'sent' CHECK (status IN ('sent','failed')),
  error TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_line_messages_tenant ON line_messages(tenant_id, created_at);
CREATE UNIQUE INDEX IF NOT EXISTS uq_line_messages_dedupe ON line_messages(tenant_id, dedupe_key, to_id) WHERE dedupe_key IS NOT NULL;
