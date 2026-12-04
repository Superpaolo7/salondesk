-- SalonDesk schema v2: self-signup, shop logo, inventory.
-- Applied automatically by the Worker (src/db.js). Do not run with `wrangler d1 migrations apply`.

ALTER TABLE tenants ADD COLUMN email TEXT NOT NULL DEFAULT '';
ALTER TABLE tenants ADD COLUMN source TEXT NOT NULL DEFAULT 'admin';
ALTER TABLE tenants ADD COLUMN logo_version INTEGER NOT NULL DEFAULT 0;

-- small binary assets per shop (logo). Images are resized in the browser to <= 512px before upload.
CREATE TABLE IF NOT EXISTS tenant_assets (
  tenant_id INTEGER NOT NULL REFERENCES tenants(id),
  kind TEXT NOT NULL,
  mime TEXT NOT NULL,
  data BLOB NOT NULL,
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (tenant_id, kind)
);

CREATE TABLE IF NOT EXISTS signup_attempts (
  ip TEXT PRIMARY KEY,
  count INTEGER NOT NULL DEFAULT 0,
  window_start TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS products (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id INTEGER NOT NULL REFERENCES tenants(id),
  kind TEXT NOT NULL CHECK (kind IN ('retail','supply')),   -- retail = สินค้าขาย, supply = ของใช้ในร้าน
  sku TEXT NOT NULL DEFAULT '',
  name TEXT NOT NULL,
  brand TEXT NOT NULL DEFAULT '',
  category TEXT NOT NULL DEFAULT '',
  unit TEXT NOT NULL DEFAULT 'ชิ้น',
  cost INTEGER NOT NULL DEFAULT 0 CHECK (cost >= 0),
  price INTEGER NOT NULL DEFAULT 0 CHECK (price >= 0),
  stock INTEGER NOT NULL DEFAULT 0 CHECK (stock >= 0),       -- never negative: a sale that would oversell fails as a whole
  reorder_level INTEGER NOT NULL DEFAULT 0 CHECK (reorder_level >= 0),
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_products_tenant ON products(tenant_id, active, kind);
CREATE UNIQUE INDEX IF NOT EXISTS uq_products_sku ON products(tenant_id, sku) WHERE sku <> '';

CREATE TABLE IF NOT EXISTS stock_movements (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id INTEGER NOT NULL,
  product_id INTEGER NOT NULL REFERENCES products(id),
  type TEXT NOT NULL CHECK (type IN ('open','receive','use','adjust','sale','sale_cancel')),
  qty INTEGER NOT NULL,            -- signed change (+ in, - out)
  balance INTEGER,                 -- stock after this movement (for receive/use/adjust)
  unit_cost INTEGER,
  sale_id INTEGER REFERENCES sales(id),
  note TEXT NOT NULL DEFAULT '',
  created_by INTEGER,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_moves_product ON stock_movements(product_id, id);
CREATE INDEX IF NOT EXISTS idx_moves_tenant ON stock_movements(tenant_id, created_at);

ALTER TABLE sale_items ADD COLUMN product_id INTEGER REFERENCES products(id);
ALTER TABLE sale_items ADD COLUMN item_type TEXT NOT NULL DEFAULT 'service';
