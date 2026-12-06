-- Migration 0001: initial MHS Cards schema.
-- Additive only. Production migrations must never drop or rewrite customer data
-- (enforced in CI by scripts/check-config.mjs).

CREATE TABLE IF NOT EXISTS orders (
  id                   INTEGER PRIMARY KEY AUTOINCREMENT,
  order_number         TEXT    NOT NULL UNIQUE,
  idempotency_key      TEXT    NOT NULL UNIQUE,
  fingerprint          TEXT    NOT NULL,
  status               TEXT    NOT NULL DEFAULT 'new'
                       CHECK (status IN ('new','confirmed','in_production','shipped','delivered','cancelled')),
  customer_name        TEXT    NOT NULL,
  email                TEXT    NOT NULL,
  whatsapp             TEXT    NOT NULL,
  city                 TEXT    NOT NULL,
  delivery_address     TEXT    NOT NULL,
  package              TEXT    NOT NULL CHECK (package IN ('1','5','10','20','50','custom')),
  package_label        TEXT    NOT NULL,
  quantity             INTEGER NOT NULL CHECK (quantity >= 1),
  total_pkr            INTEGER NOT NULL CHECK (total_pkr >= 0),
  nfc_url              TEXT,
  design_details       TEXT,
  payment_method       TEXT    NOT NULL DEFAULT 'cod' CHECK (payment_method = 'cod'),
  payment_status       TEXT    NOT NULL DEFAULT 'pending'
                       CHECK (payment_status IN ('pending','collected','refused')),
  cod_amount_collected INTEGER CHECK (cod_amount_collected IS NULL OR cod_amount_collected >= 0),
  cod_collected_at     TEXT,
  ip_hash              TEXT,
  user_agent           TEXT,
  created_at           TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at           TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE INDEX IF NOT EXISTS idx_orders_created_at     ON orders (created_at);
CREATE INDEX IF NOT EXISTS idx_orders_status         ON orders (status, created_at);
CREATE INDEX IF NOT EXISTS idx_orders_payment_status ON orders (payment_status, created_at);
CREATE INDEX IF NOT EXISTS idx_orders_fingerprint    ON orders (fingerprint, created_at);
CREATE INDEX IF NOT EXISTS idx_orders_whatsapp       ON orders (whatsapp);

-- Uploaded design files. The bytes live as private files in ImageKit; only the
-- storage reference is stored here.
CREATE TABLE IF NOT EXISTS order_files (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  order_id       INTEGER NOT NULL REFERENCES orders(id),
  storage        TEXT    NOT NULL DEFAULT 'imagekit',
  storage_key    TEXT    NOT NULL UNIQUE,
  storage_id     TEXT,
  original_name  TEXT    NOT NULL,
  content_type   TEXT    NOT NULL,
  size_bytes     INTEGER NOT NULL CHECK (size_bytes > 0),
  created_at     TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS idx_order_files_order ON order_files (order_id);

-- Audit trail of status and payment changes.
CREATE TABLE IF NOT EXISTS order_events (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  order_id    INTEGER NOT NULL REFERENCES orders(id),
  actor       TEXT    NOT NULL,
  event_type  TEXT    NOT NULL,
  from_value  TEXT,
  to_value    TEXT,
  created_at  TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS idx_order_events_order ON order_events (order_id, id);

-- Internal admin notes (never shown to customers).
CREATE TABLE IF NOT EXISTS order_notes (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  order_id    INTEGER NOT NULL REFERENCES orders(id),
  author      TEXT    NOT NULL,
  body        TEXT    NOT NULL,
  created_at  TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS idx_order_notes_order ON order_notes (order_id, id);

-- Fixed-window rate-limit counters keyed by a hash of the client IP.
CREATE TABLE IF NOT EXISTS rate_limits (
  key           TEXT    PRIMARY KEY,
  window_start  INTEGER NOT NULL,
  count         INTEGER NOT NULL
);
