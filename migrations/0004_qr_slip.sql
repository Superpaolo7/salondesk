-- SalonDesk schema v4: pay by scanning the platform owner's PromptPay / TrueMoney QR + slip verification.
-- Applied automatically by the Worker (src/db.js). Do not run with `wrangler d1 migrations apply`.

ALTER TABLE payments ADD COLUMN slip_status TEXT;      -- NULL | verified | review | approved | rejected
ALTER TABLE payments ADD COLUMN slip_ref TEXT;         -- bank/TrueMoney transaction reference from the slip
ALTER TABLE payments ADD COLUMN slip_amount INTEGER;   -- satang read from the slip
ALTER TABLE payments ADD COLUMN slip_note TEXT;
-- one slip can only ever pay once
CREATE UNIQUE INDEX IF NOT EXISTS uq_payments_slip_ref ON payments(slip_ref) WHERE slip_ref IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_payments_review ON payments(slip_status);

CREATE TABLE IF NOT EXISTS payment_slips (
  payment_id INTEGER PRIMARY KEY REFERENCES payments(id),
  mime TEXT NOT NULL,
  data BLOB NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

INSERT OR IGNORE INTO platform_settings(key,value) VALUES ('qr_enabled','0');
INSERT OR IGNORE INTO platform_settings(key,value) VALUES ('qr_payload','');
INSERT OR IGNORE INTO platform_settings(key,value) VALUES ('qr_name','');
INSERT OR IGNORE INTO platform_settings(key,value) VALUES ('qr_receiver_match','');
