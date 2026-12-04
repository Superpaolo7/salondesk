-- SalonDesk schema v5: per-shop look & feel (preset, accent colour, font, corner style) stored as JSON.
-- Applied automatically by the Worker (src/db.js). Do not run with `wrangler d1 migrations apply`.
ALTER TABLE tenants ADD COLUMN theme TEXT NOT NULL DEFAULT '';
