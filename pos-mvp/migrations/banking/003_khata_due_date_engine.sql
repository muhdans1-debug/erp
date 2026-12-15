-- Bank-Grade Khata Due-Date, Billing Cycle & Collections Engine (100% Additive & Zero-Downtime Safe)
-- Uses integer fils arithmetic (1 BHD = 1000 fils) and strict idempotency keys.

CREATE TABLE IF NOT EXISTS KhataPolicyProfile (
  id TEXT PRIMARY KEY,
  tenantId TEXT NOT NULL DEFAULT 'tenant_askar_01',
  name TEXT NOT NULL,
  cycleType TEXT NOT NULL DEFAULT 'SALARY_MONTHLY', -- 'SALARY_MONTHLY' | 'WEEKLY' | 'BIWEEKLY' | 'NET_DAYS'
  paydayDay INTEGER NOT NULL DEFAULT 28,           -- 1..31 for SALARY_MONTHLY, 0..6 for WEEKLY, N for NET_DAYS
  cutoffDays INTEGER NOT NULL DEFAULT 2,           -- Purchases within cutoffDays before payday roll to next cycle
  graceDays INTEGER NOT NULL DEFAULT 3,            -- Grace period after dueDate before SOFT_HOLD
  softHoldAfterDays INTEGER NOT NULL DEFAULT 4,    -- Days past dueDate for SOFT_HOLD
  hardFreezeAfterDays INTEGER NOT NULL DEFAULT 10, -- Days past dueDate for HARD_FROZEN
  maxPtpExtensionsPerCycle INTEGER NOT NULL DEFAULT 1,
  allowAutoLimitBoost INTEGER NOT NULL DEFAULT 1,
  isDefault INTEGER NOT NULL DEFAULT 0,
  createdAt TEXT NOT NULL,
  updatedAt TEXT NOT NULL
);

INSERT OR IGNORE INTO KhataPolicyProfile (
  id, tenantId, name, cycleType, paydayDay, cutoffDays, graceDays,
  softHoldAfterDays, hardFreezeAfterDays, maxPtpExtensionsPerCycle, allowAutoLimitBoost, isDefault, createdAt, updatedAt
) VALUES
  ('policy_monthly_28', 'tenant_askar_01', 'Bahrain Standard Salary (28th)', 'SALARY_MONTHLY', 28, 2, 3, 4, 10, 1, 1, 1, '2026-12-05T00:00:00.000+03:00', '2026-12-05T00:00:00.000+03:00'),
  ('policy_monthly_01', 'tenant_askar_01', 'End-of-Month / 1st Salary', 'SALARY_MONTHLY', 1, 2, 3, 4, 10, 1, 1, 0, '2026-12-05T00:00:00.000+03:00', '2026-12-05T00:00:00.000+03:00'),
  ('policy_weekly_thu', 'tenant_askar_01', 'Weekly Wage Cycle (Thursday)', 'WEEKLY', 4, 0, 2, 3, 7, 1, 1, 0, '2026-12-05T00:00:00.000+03:00', '2026-12-05T00:00:00.000+03:00'),
  ('policy_net30_corp', 'tenant_askar_01', 'Corporate / Camp Net-30', 'NET_DAYS', 30, 0, 5, 6, 15, 2, 1, 0, '2026-12-05T00:00:00.000+03:00', '2026-12-05T00:00:00.000+03:00');

CREATE TABLE IF NOT EXISTS KhataBillingCycle (
  id TEXT PRIMARY KEY,
  tenantId TEXT NOT NULL DEFAULT 'tenant_askar_01',
  customerId TEXT NOT NULL,
  policyProfileId TEXT NOT NULL DEFAULT 'policy_monthly_28',
  subledgerType TEXT NOT NULL DEFAULT 'PERSONAL', -- 'PERSONAL' | 'MESS'
  messId TEXT NOT NULL DEFAULT '',                -- '' for PERSONAL so UNIQUE key never collides on NULL
  cycleKey TEXT NOT NULL,                         -- e.g. '2026-12' or '2026-12-BACKFILL'
  periodStart TEXT NOT NULL,                      -- YYYY-MM-DD (Asia/Bahrain)
  periodEnd TEXT NOT NULL,                        -- YYYY-MM-DD
  dueDate TEXT NOT NULL,                          -- YYYY-MM-DD
  graceUntil TEXT NOT NULL,                       -- YYYY-MM-DD
  openingDueFils INTEGER NOT NULL DEFAULT 0,
  chargesFils INTEGER NOT NULL DEFAULT 0,
  paidFils INTEGER NOT NULL DEFAULT 0,
  remainingFils INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'OPEN_CURRENT',    -- 'OPEN_CURRENT' | 'DUE_SOON' | 'DUE_TODAY' | 'GRACE_WINDOW' | 'PROMISE_TO_PAY' | 'SOFT_HOLD' | 'HARD_FROZEN' | 'SETTLED'
  closedAt TEXT,
  createdAt TEXT NOT NULL,
  updatedAt TEXT NOT NULL,
  UNIQUE(customerId, subledgerType, messId, cycleKey)
);

CREATE INDEX IF NOT EXISTS idx_khata_cycle_due ON KhataBillingCycle(status, dueDate, graceUntil);
CREATE INDEX IF NOT EXISTS idx_khata_cycle_cust ON KhataBillingCycle(customerId, status, periodStart ASC);

CREATE TABLE IF NOT EXISTS KhataPromiseToPay (
  id TEXT PRIMARY KEY,
  tenantId TEXT NOT NULL DEFAULT 'tenant_askar_01',
  customerId TEXT NOT NULL,
  cycleId TEXT NOT NULL,
  promisedAmountFils INTEGER NOT NULL DEFAULT 0,
  promisedUntil TEXT NOT NULL,                    -- YYYY-MM-DD
  reasonCode TEXT NOT NULL DEFAULT 'SALARY_DELAYED',
  grantedByActor TEXT NOT NULL DEFAULT 'MANAGER',
  approvalId TEXT,                                -- Optional link to PendingFinancialApproval.id
  status TEXT NOT NULL DEFAULT 'ACTIVE',          -- 'ACTIVE' | 'FULFILLED' | 'BROKEN' | 'CANCELLED'
  createdAt TEXT NOT NULL,
  resolvedAt TEXT
);

CREATE INDEX IF NOT EXISTS idx_khata_ptp_cust_status ON KhataPromiseToPay(customerId, status, promisedUntil);

CREATE TABLE IF NOT EXISTS KhataCollectionEvent (
  id TEXT PRIMARY KEY,
  tenantId TEXT NOT NULL DEFAULT 'tenant_askar_01',
  customerId TEXT NOT NULL,
  cycleId TEXT,
  eventKey TEXT NOT NULL,                         -- Idempotency lease, e.g. '2026-12:T_MINUS_1'
  channel TEXT NOT NULL DEFAULT 'WHATSAPP',       -- 'WHATSAPP' | 'PWA_PUSH' | 'POS_ALERT'
  status TEXT NOT NULL DEFAULT 'QUEUED',          -- 'QUEUED' | 'SENT' | 'FAILED' | 'SKIPPED'
  providerMessageId TEXT,
  payloadJson TEXT,
  sentAt TEXT NOT NULL,
  UNIQUE(customerId, eventKey, channel)
);

CREATE INDEX IF NOT EXISTS idx_khata_coll_event_sent ON KhataCollectionEvent(customerId, sentAt DESC);

CREATE TABLE IF NOT EXISTS KhataRiskSnapshot (
  customerId TEXT PRIMARY KEY,
  tenantId TEXT NOT NULL DEFAULT 'tenant_askar_01',
  policyProfileId TEXT NOT NULL DEFAULT 'policy_monthly_28',
  totalDebtFils INTEGER NOT NULL DEFAULT 0,
  overdueFils INTEGER NOT NULL DEFAULT 0,
  nextDueDate TEXT,
  graceUntil TEXT,
  ptpUntil TEXT,
  enforcementLevel TEXT NOT NULL DEFAULT 'ALLOW', -- 'ALLOW' | 'REMIND' | 'SOFT_HOLD' | 'HARD_BLOCK'
  lifecycleStatus TEXT NOT NULL DEFAULT 'SETTLED',
  trustScore INTEGER NOT NULL DEFAULT 80,
  mode TEXT NOT NULL DEFAULT 'SHADOW',            -- 'SHADOW' | 'ENFORCED'
  updatedAt TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_khata_risk_tier ON KhataRiskSnapshot(enforcementLevel, overdueFils DESC);
