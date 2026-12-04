-- SalonDesk schema v6: pack sizes (e.g. 1 bottle = 1000 ml), service recipes that use up supplies,
-- stock counts, and cost tracking on stock movements.
-- Applied automatically by the Worker (src/db.js). Do not run with `wrangler d1 migrations apply`.

-- stock is kept in base units (ml, g, pieces). pack_size = base units per purchase unit; 1 = no conversion.
-- reorder_level stays in purchase units (e.g. "alert when 2 bottles left").
ALTER TABLE products ADD COLUMN pack_size INTEGER NOT NULL DEFAULT 1 CHECK (pack_size > 0);
ALTER TABLE products ADD COLUMN base_unit TEXT NOT NULL DEFAULT '';

ALTER TABLE stock_movements ADD COLUMN source TEXT NOT NULL DEFAULT '';   -- '' manual | service | sale | count
ALTER TABLE stock_movements ADD COLUMN cost_value REAL;                    -- baht value of the movement at cost
ALTER TABLE stock_movements ADD COLUMN ref_id INTEGER;                     -- stock count id

-- what one unit of a service uses up, in the product's base unit
CREATE TABLE IF NOT EXISTS service_materials (
  tenant_id INTEGER NOT NULL,
  service_id INTEGER NOT NULL REFERENCES services(id),
  product_id INTEGER NOT NULL REFERENCES products(id),
  qty INTEGER NOT NULL CHECK (qty > 0),
  PRIMARY KEY (service_id, product_id)
);
CREATE INDEX IF NOT EXISTS idx_service_materials_tenant ON service_materials(tenant_id);

CREATE TABLE IF NOT EXISTS stock_counts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id INTEGER NOT NULL REFERENCES tenants(id),
  scope TEXT NOT NULL DEFAULT 'all' CHECK (scope IN ('all','retail','supply')),
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','done','cancelled')),
  note TEXT NOT NULL DEFAULT '',
  items_counted INTEGER NOT NULL DEFAULT 0,
  variance_value REAL NOT NULL DEFAULT 0,
  created_by INTEGER,
  finished_by INTEGER,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  finished_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_stock_counts_tenant ON stock_counts(tenant_id, id);
-- only one open count per shop
CREATE UNIQUE INDEX IF NOT EXISTS uq_stock_counts_open ON stock_counts(tenant_id) WHERE status = 'open';

CREATE TABLE IF NOT EXISTS stock_count_items (
  count_id INTEGER NOT NULL REFERENCES stock_counts(id),
  product_id INTEGER NOT NULL REFERENCES products(id),
  expected INTEGER NOT NULL,      -- system stock when the count started (base units)
  counted INTEGER,                -- what staff counted (base units); NULL = not counted yet
  variance INTEGER,               -- counted - system stock at finish
  cost_value REAL,
  PRIMARY KEY (count_id, product_id)
);
