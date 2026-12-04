-- SalonDesk schema v1 (multi-tenant). All business tables carry tenant_id.
-- Dates are stored as Gregorian (ค.ศ.) ISO strings; the UI shows พ.ศ.

CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS tenants (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  slug TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  phone TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','suspended')),
  plan TEXT NOT NULL DEFAULT 'basic',
  sale_seq INTEGER NOT NULL DEFAULT 0,
  customer_seq INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id INTEGER NOT NULL REFERENCES tenants(id),
  username TEXT NOT NULL,
  display_name TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('owner','staff')),
  password_hash TEXT NOT NULL,
  password_salt TEXT NOT NULL,
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (tenant_id, username)
);

CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id),
  tenant_id INTEGER NOT NULL REFERENCES tenants(id),
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);

CREATE TABLE IF NOT EXISTS login_attempts (
  tenant_id INTEGER NOT NULL,
  username TEXT NOT NULL,
  fails INTEGER NOT NULL DEFAULT 0,
  locked_until TEXT,
  PRIMARY KEY (tenant_id, username)
);

CREATE TABLE IF NOT EXISTS staff (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id INTEGER NOT NULL REFERENCES tenants(id),
  name TEXT NOT NULL,
  role_title TEXT NOT NULL DEFAULT '',
  phone TEXT NOT NULL DEFAULT '',
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_staff_tenant ON staff(tenant_id, active);

CREATE TABLE IF NOT EXISTS services (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id INTEGER NOT NULL REFERENCES tenants(id),
  category TEXT NOT NULL DEFAULT 'ทั่วไป',
  name TEXT NOT NULL,
  price_mode TEXT NOT NULL DEFAULT 'fixed' CHECK (price_mode IN ('fixed','range')),
  price_min INTEGER NOT NULL CHECK (price_min >= 0),
  price_max INTEGER NOT NULL,
  duration_min INTEGER NOT NULL CHECK (duration_min > 0),
  active INTEGER NOT NULL DEFAULT 1,
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  CHECK (price_max >= price_min)
);
CREATE INDEX IF NOT EXISTS idx_services_tenant ON services(tenant_id, active);

CREATE TABLE IF NOT EXISTS customers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id INTEGER NOT NULL REFERENCES tenants(id),
  code TEXT NOT NULL,
  full_name TEXT NOT NULL,
  phone TEXT NOT NULL DEFAULT '',
  birthday TEXT,               -- YYYY-MM-DD, ค.ศ. only (validated in API)
  note TEXT NOT NULL DEFAULT '',
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (tenant_id, code)
);
CREATE INDEX IF NOT EXISTS idx_customers_tenant ON customers(tenant_id, active);
CREATE UNIQUE INDEX IF NOT EXISTS uq_customers_phone
  ON customers(tenant_id, phone) WHERE phone <> '' AND active = 1;

CREATE TABLE IF NOT EXISTS appointments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id INTEGER NOT NULL REFERENCES tenants(id),
  customer_id INTEGER NOT NULL REFERENCES customers(id),
  staff_id INTEGER REFERENCES staff(id),
  appt_date TEXT NOT NULL,     -- YYYY-MM-DD
  start_time TEXT NOT NULL,    -- HH:MM (required: no more "--:--")
  end_time TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'confirmed'
    CHECK (status IN ('confirmed','arrived','completed','cancelled','no_show')),
  note TEXT NOT NULL DEFAULT '',
  created_by INTEGER,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  CHECK (length(start_time) = 5 AND length(end_time) = 5 AND end_time > start_time)
);
CREATE INDEX IF NOT EXISTS idx_appt_tenant_date ON appointments(tenant_id, appt_date);
CREATE INDEX IF NOT EXISTS idx_appt_customer ON appointments(customer_id);

CREATE TABLE IF NOT EXISTS appointment_services (
  appointment_id INTEGER NOT NULL REFERENCES appointments(id),
  service_id INTEGER NOT NULL REFERENCES services(id),
  PRIMARY KEY (appointment_id, service_id)
);

CREATE TABLE IF NOT EXISTS sales (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id INTEGER NOT NULL REFERENCES tenants(id),
  sale_number TEXT NOT NULL,
  customer_id INTEGER REFERENCES customers(id),
  is_walkin INTEGER NOT NULL DEFAULT 0,
  appointment_id INTEGER REFERENCES appointments(id),
  subtotal INTEGER NOT NULL,
  item_discount INTEGER NOT NULL DEFAULT 0,
  bill_discount INTEGER NOT NULL DEFAULT 0,
  total INTEGER NOT NULL CHECK (total >= 0),
  payment_method TEXT NOT NULL CHECK (payment_method IN ('cash','transfer','card')),
  status TEXT NOT NULL DEFAULT 'completed' CHECK (status IN ('completed','cancelled')),
  note TEXT NOT NULL DEFAULT '',
  cancel_reason TEXT,
  created_by INTEGER,
  cancelled_by INTEGER,
  idempotency_key TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  cancelled_at TEXT,
  -- a bill must belong to a customer, or be explicitly marked walk-in
  CHECK (customer_id IS NOT NULL OR is_walkin = 1),
  -- walk-in bills cannot be attached to an appointment (appointments always have a customer)
  CHECK (NOT (is_walkin = 1 AND appointment_id IS NOT NULL)),
  UNIQUE (tenant_id, sale_number)
);
CREATE INDEX IF NOT EXISTS idx_sales_tenant_date ON sales(tenant_id, created_at);
CREATE INDEX IF NOT EXISTS idx_sales_customer ON sales(customer_id, status);
-- one live bill per appointment
CREATE UNIQUE INDEX IF NOT EXISTS uq_sales_appointment
  ON sales(tenant_id, appointment_id) WHERE appointment_id IS NOT NULL AND status = 'completed';
CREATE UNIQUE INDEX IF NOT EXISTS uq_sales_idem
  ON sales(tenant_id, idempotency_key) WHERE idempotency_key IS NOT NULL;

CREATE TABLE IF NOT EXISTS sale_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id INTEGER NOT NULL,
  sale_id INTEGER NOT NULL REFERENCES sales(id),
  service_id INTEGER REFERENCES services(id),
  name TEXT NOT NULL,
  unit_price INTEGER NOT NULL CHECK (unit_price >= 0),
  qty INTEGER NOT NULL DEFAULT 1 CHECK (qty > 0),
  discount INTEGER NOT NULL DEFAULT 0 CHECK (discount >= 0),
  line_total INTEGER NOT NULL CHECK (line_total >= 0),
  staff_id INTEGER REFERENCES staff(id)
);
CREATE INDEX IF NOT EXISTS idx_sale_items_sale ON sale_items(sale_id);

CREATE TABLE IF NOT EXISTS audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id INTEGER,
  user_id INTEGER,
  action TEXT NOT NULL,
  detail TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_audit_tenant ON audit_log(tenant_id, created_at);

INSERT OR IGNORE INTO meta(key, value) VALUES ('schema_version', '1');
