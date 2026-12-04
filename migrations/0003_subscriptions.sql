-- SalonDesk schema v3: subscriptions (trial + paid period), plans, payments.
-- Applied automatically by the Worker (src/db.js). Do not run with `wrangler d1 migrations apply`.

ALTER TABLE tenants ADD COLUMN trial_ends_at TEXT;   -- UTC 'YYYY-MM-DD HH:MM:SS'
ALTER TABLE tenants ADD COLUMN paid_until TEXT;      -- UTC 'YYYY-MM-DD HH:MM:SS'

-- shops that existed before billing get 30 days so nobody is locked out by the upgrade
UPDATE tenants SET trial_ends_at = datetime('now', '+30 days') WHERE trial_ends_at IS NULL;

CREATE TABLE IF NOT EXISTS plans (
  code TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  price INTEGER NOT NULL CHECK (price >= 20),   -- baht; TrueMoney via Opn needs at least 20 THB
  days INTEGER NOT NULL CHECK (days > 0),
  active INTEGER NOT NULL DEFAULT 1,
  sort_order INTEGER NOT NULL DEFAULT 0
);
INSERT OR IGNORE INTO plans(code,name,price,days,sort_order) VALUES ('monthly','รายเดือน',390,30,1);
INSERT OR IGNORE INTO plans(code,name,price,days,sort_order) VALUES ('yearly','รายปี (คุ้มกว่า 2 เดือน)',3900,365,2);

CREATE TABLE IF NOT EXISTS platform_settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
INSERT OR IGNORE INTO platform_settings(key,value) VALUES ('trial_days','14');

CREATE TABLE IF NOT EXISTS payments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id INTEGER NOT NULL REFERENCES tenants(id),
  plan_code TEXT,
  plan_name TEXT NOT NULL,
  amount INTEGER NOT NULL,             -- baht
  days INTEGER NOT NULL,
  provider TEXT NOT NULL,              -- omise | mock | manual
  method TEXT NOT NULL DEFAULT 'truemoney',
  charge_id TEXT,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','successful','failed','expired')),
  applied INTEGER NOT NULL DEFAULT 0,  -- 1 once the paid days were added to the shop (guards double-extension)
  period_start TEXT,
  period_end TEXT,
  failure_message TEXT,
  note TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  paid_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_payments_tenant ON payments(tenant_id, id);
CREATE UNIQUE INDEX IF NOT EXISTS uq_payments_charge ON payments(provider, charge_id) WHERE charge_id IS NOT NULL;
