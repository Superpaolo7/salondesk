-- SalonDesk schema v8: per-shop home-screen app icon (PNG stored in tenant_assets kind='icon').
-- Applied automatically by the Worker (src/db.js). Do not run with `wrangler d1 migrations apply`.
ALTER TABLE tenants ADD COLUMN icon_version INTEGER NOT NULL DEFAULT 0;
ALTER TABLE tenants ADD COLUMN icon_sig TEXT NOT NULL DEFAULT '';
