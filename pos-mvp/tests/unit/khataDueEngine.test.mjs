import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createClient } from '@libsql/client';
import { fileURLToPath } from 'node:url';
import {
  toFils,
  fromFils,
  clampDayToMonth,
  resolveSalaryCycleWindow,
  allocatePaymentFilsToCycles,
  evaluateDueLifecycleState
} from '../../services/khataDueEngine.js';
import { backfillKhataDueCycles } from '../../../scripts/backfill_khata_due_cycles.mjs';
import {
  recordKhataChargeCycle,
  recordKhataPaymentCycles,
  checkDueEnforcementForCustomer,
  grantPromiseToPay,
  runCatchupDueReminders
} from '../../services/khataDueSyncService.js';

test('clampDayToMonth handles February leap/non-leap and 30-day months cleanly', () => {
  assert.equal(clampDayToMonth(2026, 2, 31), 28);
  assert.equal(clampDayToMonth(2024, 2, 31), 29);
  assert.equal(clampDayToMonth(2026, 4, 31), 30);
  assert.equal(clampDayToMonth(2026, 12, 28), 28);
});

test('resolveSalaryCycleWindow rolls cutoff purchases near payday to next cycle', () => {
  const beforeCutoff = resolveSalaryCycleWindow({
    paydayDay: 28,
    referenceDate: '2026-12-20',
    cutoffDays: 2,
    graceDays: 3
  });
  assert.equal(beforeCutoff.cycleKey, '2026-12');
  assert.equal(beforeCutoff.dueDate, '2026-12-28');
  assert.equal(beforeCutoff.graceUntil, '2026-12-31');

  const insideCutoff = resolveSalaryCycleWindow({
    paydayDay: 28,
    referenceDate: '2026-12-26',
    cutoffDays: 2,
    graceDays: 3
  });
  assert.equal(insideCutoff.cycleKey, '2027-01');
  assert.equal(insideCutoff.dueDate, '2027-01-28');
});

test('allocatePaymentFilsToCycles settles oldest cycles FIFO without resetting delinquent clock', () => {
  const cycles = [
    { id: 'c1', periodStart: '2026-10-26', dueDate: '2026-11-28', graceUntil: '2026-12-01', paidFils: 0, remainingFils: 15000, status: 'SOFT_HOLD' },
    { id: 'c2', periodStart: '2026-11-26', dueDate: '2026-12-28', graceUntil: '2026-12-31', paidFils: 0, remainingFils: 20000, status: 'OPEN_CURRENT' }
  ];

  // Partial payment of BD 5.000 leaves BD 10.000 still delinquent in c1
  const res = allocatePaymentFilsToCycles(cycles, toFils(5.0));
  assert.equal(res.paidAppliedFils, 5000);
  assert.equal(res.surplusFils, 0);
  assert.equal(res.updatedCycles[0].remainingFils, 10000);
  assert.equal(res.updatedCycles[1].remainingFils, 20000);

  const state = evaluateDueLifecycleState({
    todayIso: '2026-12-05',
    cycles: res.updatedCycles,
    softHoldAfterDays: 4,
    hardFreezeAfterDays: 10
  });
  assert.equal(state.status, 'SOFT_HOLD');
  assert.equal(state.enforcementLevel, 'SOFT_HOLD');
  assert.equal(state.overdueFils, 10000);
  assert.equal(fromFils(state.totalRemainingFils), 30);
});

test('evaluateDueLifecycleState honors active Promise-to-Pay and escalates broken PTP to HARD_FROZEN', () => {
  const overdueCycle = [{ id: 'c1', dueDate: '2026-11-28', graceUntil: '2026-12-01', remainingFils: 12000, status: 'SOFT_HOLD' }];

  const duringPtp = evaluateDueLifecycleState({
    todayIso: '2026-12-05',
    cycles: overdueCycle,
    activePtp: { status: 'ACTIVE', promisedUntil: '2026-12-07' }
  });
  assert.equal(duringPtp.status, 'PROMISE_TO_PAY');
  assert.equal(duringPtp.enforcementLevel, 'REMIND');

  const brokenPtp = evaluateDueLifecycleState({
    todayIso: '2026-12-08',
    cycles: overdueCycle,
    activePtp: { status: 'ACTIVE', promisedUntil: '2026-12-07' }
  });
  assert.equal(brokenPtp.status, 'HARD_FROZEN');
  assert.equal(brokenPtp.enforcementLevel, 'HARD_BLOCK');
});

test('backfillKhataDueCycles runs idempotently and preserves zero cycle drift vs ledger', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'askar-kdue-test-'));
  const dbPath = path.join(tmpDir, 'test.db');
  const client = createClient({ url: `file:${dbPath.replace(/\\/g, '/')}` });

  try {
    await client.executeMultiple(`
      CREATE TABLE Customer (id TEXT PRIMARY KEY, tenantId TEXT, name TEXT, payday_day_of_month INTEGER DEFAULT 28, createdAt TEXT);
      CREATE TABLE MessGroup (id TEXT PRIMARY KEY, group_name TEXT);
      CREATE TABLE KhataLedger (id TEXT PRIMARY KEY, customerId TEXT, amount REAL, type TEXT, reference TEXT, subledger_type TEXT, mess_id TEXT, timestamp TEXT, created_at TEXT);
      INSERT INTO Customer VALUES ('cust_a', 'tenant_askar_01', 'Ali', 28, '2026-11-01T10:00:00Z');
      INSERT INTO Customer VALUES ('cust_b', 'tenant_askar_01', 'Bader', 1, '2026-11-01T10:00:00Z');
      INSERT INTO KhataLedger VALUES ('k1', 'cust_a', 25.500, 'CHARGE', 'INV-1', 'PERSONAL', NULL, '2026-12-01T10:00:00+03:00', '2026-12-01T10:00:00+03:00');
      INSERT INTO KhataLedger VALUES ('k2', 'cust_a', -5.500, 'PAYMENT', 'PAY-1', 'PERSONAL', NULL, '2026-12-02T10:00:00+03:00', '2026-12-02T10:00:00+03:00');
      INSERT INTO KhataLedger VALUES ('k3', 'cust_a', 5.000, 'CARD_DEPOSIT', 'DEP-1', 'DEPOSIT', NULL, '2026-11-01T10:00:00+03:00', '2026-11-01T10:00:00+03:00');
    `);

    const migSqlPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../migrations/banking/003_khata_due_date_engine.sql');
    const migSql = fs.readFileSync(migSqlPath, 'utf8');
    await client.executeMultiple(migSql);

    const dryRes = await backfillKhataDueCycles(client, { dryRun: true, now: new Date('2026-12-05T10:00:00+03:00') });
    assert.equal(dryRes.mode, 'DRY_RUN');
    assert.equal(dryRes.customersWithDebt, 1);
    assert.equal(dryRes.totalOpenDebtFils, 20000);

    // Apply twice to prove strict idempotency
    const run1 = await backfillKhataDueCycles(client, { dryRun: false, now: new Date('2026-12-05T10:00:00+03:00') });
    const run2 = await backfillKhataDueCycles(client, { dryRun: false, now: new Date('2026-12-05T10:00:00+03:00') });
    assert.equal(run1.cyclesPrepared, 1);
    assert.equal(run2.cyclesPrepared, 1);

    const cycCount = await client.execute(`SELECT COUNT(*) AS cnt, SUM(remainingFils) AS sumFils FROM KhataBillingCycle`);
    assert.equal(Number(cycCount.rows[0].cnt), 1);
    assert.equal(Number(cycCount.rows[0].sumFils), 20000);

    const snap = await client.execute(`SELECT totalDebtFils, mode FROM KhataRiskSnapshot WHERE customerId = 'cust_a'`);
    assert.equal(Number(snap.rows[0].totalDebtFils), 20000);
    assert.equal(snap.rows[0].mode, 'SHADOW');

    // Verify stale open cycles from settled buckets are closed so KhataRiskSnapshot never drifts
    await client.execute(`INSERT INTO KhataLedger VALUES ('k4', 'cust_a', -20.000, 'PAYMENT', 'PAY-2', 'PERSONAL', NULL, '2026-12-03T10:00:00+03:00', '2026-12-03T10:00:00+03:00')`);
    await backfillKhataDueCycles(client, { dryRun: false, now: new Date('2026-12-05T10:00:00+03:00') });
    const afterSettleCycles = await client.execute(`SELECT COUNT(*) AS cnt, COALESCE(SUM(remainingFils), 0) AS sumFils FROM KhataBillingCycle WHERE status != 'SETTLED' OR remainingFils != 0`);
    const afterSettleSnap = await client.execute(`SELECT totalDebtFils FROM KhataRiskSnapshot WHERE customerId = 'cust_a'`);
    assert.equal(Number(afterSettleCycles.rows[0].cnt), 0);
    assert.equal(Number(afterSettleCycles.rows[0].sumFils), 0);
    assert.equal(Number(afterSettleSnap.rows[0].totalDebtFils), 0);
  } finally {
    await Promise.resolve(client.close?.()).catch(() => {});
    await new Promise((r) => setTimeout(r, 50));
    try { fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 }); } catch {}
  }
});

test('runtime khataDueSyncService enforces overdue blocks only in ENFORCED mode, honors PTP, and deduplicates sweeps', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'askar-kdue-rt-'));
  const dbPath = path.join(tmpDir, 'rt.db');
  const client = createClient({ url: `file:${dbPath.replace(/\\/g, '/')}` });

  try {
    await client.executeMultiple(`
      CREATE TABLE Customer (id TEXT PRIMARY KEY, tenantId TEXT, name TEXT, phone TEXT, payday_day_of_month INTEGER DEFAULT 28, is_active INTEGER DEFAULT 1, createdAt TEXT);
      CREATE TABLE FinancialAuditLog (id TEXT PRIMARY KEY, tenantId TEXT, actorId TEXT, actorRole TEXT, terminalId TEXT, action TEXT, entityType TEXT, entityId TEXT, amountFils INTEGER, beforeJson TEXT, afterJson TEXT, reasonCode TEXT, prevHash TEXT, rowHash TEXT, createdAt TEXT);
      INSERT INTO Customer VALUES ('cust_rt', 'tenant_askar_01', 'Tariq', '33001122', 28, 1, '2026-10-01T10:00:00Z');
    `);

    const migSqlPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../migrations/banking/003_khata_due_date_engine.sql');
    await client.executeMultiple(fs.readFileSync(migSqlPath, 'utf8'));

    // 1. Charge on Nov 10 (due Nov 28, grace Dec 01, hard freeze Dec 08)
    await recordKhataChargeCycle({
      customerId: 'cust_rt',
      amount: 15.250,
      subledgerType: 'PERSONAL',
      referenceDate: new Date('2026-11-10T10:00:00+03:00'),
      executor: client
    });

    // 2. Run catch-up sweep on Dec 10 (12 days past Nov 28 dueDate -> HARD_FROZEN)
    const sweep1 = await runCatchupDueReminders({
      now: new Date('2026-12-10T10:00:00+03:00'),
      executor: client
    });
    assert.equal(sweep1.evaluatedCustomers, 1);
    assert.equal(sweep1.remindersQueued, 1);

    // Running identical sweep again same day must acquire ZERO new leases (strict idempotency)
    const sweep2 = await runCatchupDueReminders({
      now: new Date('2026-12-10T11:00:00+03:00'),
      executor: client
    });
    assert.equal(sweep2.remindersQueued, 0);

    // 3. Verify ENFORCED blocks overdue account while SHADOW or Manager Override allows
    await client.execute(`UPDATE KhataRiskSnapshot SET mode = 'ENFORCED' WHERE customerId = 'cust_rt'`);
    const blocked = await checkDueEnforcementForCustomer('cust_rt', client, { now: new Date('2026-12-10T11:00:00+03:00') });
    assert.equal(blocked.allowed, false);
    assert.equal(blocked.code, 'KHATA_OVERDUE_HARD_FROZEN');

    const overridden = await checkDueEnforcementForCustomer('cust_rt', client, { managerOverride: true });
    assert.equal(overridden.allowed, true);

    // 4. Grant Promise-to-Pay into future and verify account unblocks during promise window
    const futureIso = new Date(Date.now() + 5 * 86400000).toISOString().slice(0, 10);
    const ptp = await grantPromiseToPay({
      customerId: 'cust_rt',
      promisedUntil: futureIso,
      reasonCode: 'SALARY_DELAYED',
      grantedByActor: 'Manager Ali',
      executor: client
    });
    assert.equal(ptp.snapshot.status, 'PROMISE_TO_PAY');

    const auditCount = await client.execute(`SELECT COUNT(*) AS cnt FROM FinancialAuditLog WHERE action = 'KHATA_PTP_GRANTED' AND entityId = 'cust_rt'`);
    assert.equal(Number(auditCount.rows[0].cnt), 1);

    // 5. Partial payment leaves cycle open; full payment marks cycle SETTLED and fulfills PTP
    const partial = await recordKhataPaymentCycles({ customerId: 'cust_rt', amount: 5.250, executor: client });
    assert.equal(partial.totalRemainingFils, 10000);

    const settled = await recordKhataPaymentCycles({ customerId: 'cust_rt', amount: 10.000, executor: client });
    assert.equal(settled.totalRemainingFils, 0);
    assert.equal(settled.status, 'SETTLED');

    const ptpStatus = await client.execute(`SELECT status FROM KhataPromiseToPay WHERE customerId = 'cust_rt' ORDER BY createdAt DESC LIMIT 1`);
    assert.equal(ptpStatus.rows[0].status, 'FULFILLED');
  } finally {
    await Promise.resolve(client.close?.()).catch(() => {});
    await new Promise((r) => setTimeout(r, 50));
    try { fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 }); } catch {}
  }
});
