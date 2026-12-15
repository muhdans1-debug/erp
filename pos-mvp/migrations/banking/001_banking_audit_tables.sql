-- Bank-Grade Financial Foundation Tables (100% Additive & Zero-Downtime Safe)
-- Adds immutable financial audit trail, accounting period cutover locks, and maker-checker queue.

CREATE TABLE IF NOT EXISTS FinancialAuditLog (
  id TEXT PRIMARY KEY,
  tenantId TEXT NOT NULL DEFAULT 'tenant_askar_01',
  actorId TEXT NOT NULL,
  actorRole TEXT NOT NULL DEFAULT 'MANAGER',
  terminalId TEXT DEFAULT 'T1',
  action TEXT NOT NULL,
  entityType TEXT NOT NULL,
  entityId TEXT NOT NULL,
  amountFils INTEGER DEFAULT 0,
  beforeJson TEXT,
  afterJson TEXT,
  reasonCode TEXT,
  prevHash TEXT,
  rowHash TEXT,
  createdAt TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_fin_audit_entity ON FinancialAuditLog(entityType, entityId);
CREATE INDEX IF NOT EXISTS idx_fin_audit_created ON FinancialAuditLog(createdAt DESC);

CREATE TABLE IF NOT EXISTS AccountingPeriodLock (
  id TEXT PRIMARY KEY,
  tenantId TEXT NOT NULL DEFAULT 'tenant_askar_01',
  periodType TEXT NOT NULL, -- 'DAY' | 'MONTH' | 'VAT_QUARTER'
  periodKey TEXT NOT NULL,  -- e.g. '2026-12-05' | '2026-12' | '2026-Q4'
  status TEXT NOT NULL DEFAULT 'LOCKED',
  closingHash TEXT,
  totalSalesFils INTEGER DEFAULT 0,
  netProfitFils INTEGER DEFAULT 0,
  lockedBy TEXT NOT NULL,
  lockedAt TEXT NOT NULL,
  UNIQUE(tenantId, periodType, periodKey)
);

CREATE TABLE IF NOT EXISTS PendingFinancialApproval (
  id TEXT PRIMARY KEY,
  tenantId TEXT NOT NULL DEFAULT 'tenant_askar_01',
  actionType TEXT NOT NULL,
  targetEntityType TEXT NOT NULL,
  targetEntityId TEXT NOT NULL,
  requestedAmountFils INTEGER DEFAULT 0,
  payloadJson TEXT NOT NULL,
  reason TEXT,
  requestedBy TEXT NOT NULL,
  requestedTerminal TEXT DEFAULT 'T1',
  status TEXT NOT NULL DEFAULT 'PENDING', -- 'PENDING' | 'APPROVED' | 'REJECTED' | 'EXPIRED'
  approvedBy TEXT,
  resolvedAt TEXT,
  createdAt TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_fin_approval_status ON PendingFinancialApproval(status, createdAt DESC);
