-- Counter Arrival Durable Queue & Bidirectional Card Freeze Hardening (100% Additive & Safe)

CREATE TABLE IF NOT EXISTS CounterBeaconQueue (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL DEFAULT 'tenant_askar_01',
  store_id TEXT NOT NULL DEFAULT 'store_askar_01',
  customer_id TEXT NOT NULL,
  terminal_id TEXT NOT NULL DEFAULT 'T1',
  customer_json TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'PENDING',
  created_at_ms INTEGER NOT NULL,
  expires_at_ms INTEGER NOT NULL,
  acked_by TEXT,
  acked_at_ms INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_counter_beacon_queue_status_exp
  ON CounterBeaconQueue(status, expires_at_ms DESC, created_at_ms DESC);

CREATE INDEX IF NOT EXISTS idx_counter_beacon_queue_cust
  ON CounterBeaconQueue(customer_id, created_at_ms DESC);

CREATE TABLE IF NOT EXISTS CustomerSecurityAuditLog (
  id TEXT PRIMARY KEY,
  customer_id TEXT NOT NULL,
  action TEXT NOT NULL,
  actor TEXT NOT NULL,
  channel TEXT NOT NULL,
  reason TEXT,
  metadata_json TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_cust_sec_audit_cust_ts
  ON CustomerSecurityAuditLog(customer_id, created_at DESC);

ALTER TABLE Customer ADD COLUMN is_frozen INTEGER NOT NULL DEFAULT 0;
ALTER TABLE Customer ADD COLUMN freeze_reason TEXT;
ALTER TABLE Customer ADD COLUMN frozen_at TEXT;
ALTER TABLE Customer ADD COLUMN freeze_updated_ms INTEGER NOT NULL DEFAULT 0;

UPDATE Customer
SET is_frozen = 1,
    freeze_reason = COALESCE(freeze_reason, 'LEGACY_INACTIVE'),
    freeze_updated_ms = CAST(strftime('%s', 'now') AS INTEGER) * 1000
WHERE (is_active = 0 OR isActive = 0)
  AND is_frozen = 0;

CREATE INDEX IF NOT EXISTS idx_customer_freeze_updated
  ON Customer(freeze_updated_ms DESC, is_frozen);
