import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { db } from '../db.js';
import { FifoEngine } from '../services/fifoEngine.js';

describe('Engine 6: FIFO Invoice Settlement & Debt Aging Invariant Test Suite', () => {
  const testCustomerId = `cust_test_fifo_${Date.now()}`;
  const now = Date.now();
  const dayMs = 24 * 60 * 60 * 1000;

  const date45DaysAgo = new Date(now - 45 * dayMs).toISOString();
  const date15DaysAgo = new Date(now - 15 * dayMs).toISOString();
  const date5DaysAgo = new Date(now - 5 * dayMs).toISOString();
  const date70DaysAgo = new Date(now - 70 * dayMs).toISOString();

  const inv1Id = `inv1_${Date.now()}`;
  const inv2Id = `inv2_${Date.now()}`;
  const inv3Id = `inv3_${Date.now()}`;

  before(async () => {
    // Seed test customer
    await db.execute({
      sql: `INSERT INTO Customer (id, name, phone, tenantId, is_active, credit_limit, balance, cash_advance_balance)
            VALUES (?, 'FIFO Test Customer', '+97398765432', 'tenant_askar_01', 1, 50.000, 30.000, 0.000)`,
      args: [testCustomerId]
    });

    // Seed 3 chronological invoices
    // Inv 1: 45 days ago -> 10.000 BD (WARNING bucket: 31-60 days)
    await db.execute({
      sql: `INSERT INTO KhataLedger (id, customerId, amount, type, reference, timestamp, created_at, tenantId, subledger_type)
            VALUES (?, ?, 10.000, 'CHARGE', 'Old Invoice 45d (INV-001)', ?, ?, 'tenant_askar_01', 'PERSONAL')`,
      args: [inv1Id, testCustomerId, date45DaysAgo, date45DaysAgo]
    });

    // Inv 2: 15 days ago -> 10.000 BD (CURRENT bucket: 0-30 days)
    await db.execute({
      sql: `INSERT INTO KhataLedger (id, customerId, amount, type, reference, timestamp, created_at, tenantId, subledger_type)
            VALUES (?, ?, 10.000, 'CHARGE', 'Mid Invoice 15d (INV-002)', ?, ?, 'tenant_askar_01', 'PERSONAL')`,
      args: [inv2Id, testCustomerId, date15DaysAgo, date15DaysAgo]
    });

    // Inv 3: 5 days ago -> 10.000 BD (CURRENT bucket: 0-30 days)
    await db.execute({
      sql: `INSERT INTO KhataLedger (id, customerId, amount, type, reference, timestamp, created_at, tenantId, subledger_type)
            VALUES (?, ?, 10.000, 'CHARGE', 'Recent Invoice 5d (INV-003)', ?, ?, 'tenant_askar_01', 'PERSONAL')`,
      args: [inv3Id, testCustomerId, date5DaysAgo, date5DaysAgo]
    });
  });

  after(async () => {
    // Cleanup
    await db.execute({ sql: `DELETE FROM KhataLedger WHERE customerId = ?`, args: [testCustomerId] });
    await db.execute({ sql: `DELETE FROM Customer WHERE id = ?`, args: [testCustomerId] });
  });

  it('1. FIFO Chronological Aging: Correctly assigns invoices to 3-tier aging buckets', async () => {
    const fifo = await FifoEngine.computeCustomerFifo(testCustomerId, {}, db);

    assert.equal(fifo.totalCharged, 30.000, 'Total charged must be 30.000 BD');
    assert.equal(fifo.totalPaid, 0.000, 'Total paid must be 0.000 BD');
    assert.equal(fifo.totalOpen, 30.000, 'Total open debt must be 30.000 BD');
    assert.equal(fifo.openInvoicesCount, 3, 'Must have 3 open invoices');

    // Aging Buckets:
    // Current (0-30d): Inv 2 (10) + Inv 3 (10) = 20.000 BD
    // Warning (31-60d): Inv 1 (10) = 10.000 BD
    // Delinquent (61+d): 0.000 BD
    assert.equal(fifo.aging.current, 20.000, 'Current bucket must be 20.000 BD');
    assert.equal(fifo.aging.warning, 10.000, 'Warning bucket must be 10.000 BD');
    assert.equal(fifo.aging.delinquent, 0.000, 'Delinquent bucket must be 0.000 BD');
    assert.equal(fifo.agingRisk, 'WARNING', 'Account with 45-day debt must be tagged WARNING');
    assert.ok(fifo.maxDebtAgeDays >= 44, 'Max debt age must be at least 44 days');
    assert.equal(fifo.oldestUnpaidDate, date45DaysAgo, 'Oldest unpaid date must match Inv 1');
  });

  it('2. FIFO Amortization: Settling 15.000 BD clears oldest invoice first, partially clears second, leaves third intact', async () => {
    // Match 15 BD payment against open invoices
    const preFifo = await FifoEngine.computeCustomerFifo(testCustomerId, { onlyOpen: true }, db);
    const match = FifoEngine.matchPaymentToInvoices(preFifo.invoices, 15.000);

    assert.equal(match.settledInvoices.length, 2, 'Two invoices are affected by 15 BD payment');
    assert.equal(match.settledInvoices[0].id, inv1Id, 'Inv 1 must be settled first');
    assert.equal(match.settledInvoices[0].settledAmount, 10.000, 'Inv 1 fully settled for 10 BD');
    assert.equal(match.settledInvoices[0].newStatus, 'PAID', 'Inv 1 status becomes PAID');

    assert.equal(match.settledInvoices[1].id, inv2Id, 'Inv 2 partially settled next');
    assert.equal(match.settledInvoices[1].settledAmount, 5.000, 'Inv 2 partially settled for 5 BD');
    assert.equal(match.settledInvoices[1].remainingOpen, 5.000, 'Inv 2 retains 5 BD open');
    assert.equal(match.settledInvoices[1].newStatus, 'PARTIAL', 'Inv 2 status becomes PARTIAL');

    // Now insert the actual payment of -15.000 BD into KhataLedger
    const payId = `pay_${Date.now()}`;
    const payTime = new Date().toISOString();
    await db.execute({
      sql: `INSERT INTO KhataLedger (id, customerId, amount, type, reference, timestamp, created_at, tenantId, subledger_type)
            VALUES (?, ?, -15.000, 'PAYMENT', 'Cash Settlement 15 BD', ?, ?, 'tenant_askar_01', 'PERSONAL')`,
      args: [payId, testCustomerId, payTime, payTime]
    });
    await db.execute({
      sql: `UPDATE Customer SET balance = 15.000 WHERE id = ?`,
      args: [testCustomerId]
    });

    // Recompute customer FIFO state
    const postFifo = await FifoEngine.computeCustomerFifo(testCustomerId, {}, db);
    assert.equal(postFifo.totalOpen, 15.000, 'Total open debt must now be 15.000 BD');
    assert.equal(postFifo.openInvoicesCount, 2, 'Must have 2 remaining open invoices (1 partial, 1 unpaid)');

    // Since Inv 1 (45d) was PAID, remaining open invoices are Inv 2 (15d, 5 BD) and Inv 3 (5d, 10 BD)
    // Warning debt is now 0.000 BD!
    assert.equal(postFifo.aging.warning, 0.000, 'Warning debt cleared after FIFO settlement');
    assert.equal(postFifo.aging.current, 15.000, 'All remaining debt is in Current bucket (15 BD)');
    assert.equal(postFifo.agingRisk, 'HEALTHY', 'Risk status de-escalates to HEALTHY');
    assert.equal(postFifo.oldestUnpaidDate, date15DaysAgo, 'Oldest unpaid date is now Inv 2');
  });

  it('3. Critical Escalation: Invoices older than 60 days trigger DELINQUENT bucket and CRITICAL risk', async () => {
    const inv4Id = `inv4_${Date.now()}`;
    await db.execute({
      sql: `INSERT INTO KhataLedger (id, customerId, amount, type, reference, timestamp, created_at, tenantId, subledger_type)
            VALUES (?, ?, 5.000, 'CHARGE', 'Ancient Invoice 70d (INV-004)', ?, ?, 'tenant_askar_01', 'PERSONAL')`,
      args: [inv4Id, testCustomerId, date70DaysAgo, date70DaysAgo]
    });

    // Recompute FIFO: because Inv 4 has the earliest timestamp (70 days ago), FIFO reapplies payments
    // Charges: Inv 4 (5 BD @ 70d), Inv 1 (10 BD @ 45d), Inv 2 (10 BD @ 15d), Inv 3 (10 BD @ 5d) = 35 BD
    // Payments: 15 BD
    // FIFO applies 15 BD: 5 BD clears Inv 4, 10 BD clears Inv 1.
    // That means Inv 4 and Inv 1 are cleared!
    const fifo = await FifoEngine.computeCustomerFifo(testCustomerId, {}, db);
    assert.equal(fifo.totalCharged, 35.000);
    assert.equal(fifo.totalPaid, 15.000);
    assert.equal(fifo.netBalance, 20.000);

    // Let's test adding a 70d invoice with enough charge to exceed past payments
    const inv5Id = `inv5_${Date.now()}`;
    await db.execute({
      sql: `INSERT INTO KhataLedger (id, customerId, amount, type, reference, timestamp, created_at, tenantId, subledger_type)
            VALUES (?, ?, 20.000, 'CHARGE', 'Overdue Debt 70d (INV-005)', ?, ?, 'tenant_askar_01', 'PERSONAL')`,
      args: [inv5Id, testCustomerId, date70DaysAgo, date70DaysAgo]
    });

    // Total 70d charges = 25 BD. Payments = 15 BD.
    // 10 BD of 70d debt remains open!
    const criticalFifo = await FifoEngine.computeCustomerFifo(testCustomerId, {}, db);
    assert.ok(criticalFifo.aging.delinquent >= 10.000, 'Delinquent bucket must be >= 10.000 BD');
    assert.equal(criticalFifo.agingRisk, 'CRITICAL', 'Aging risk must be escalated to CRITICAL');
    assert.ok(criticalFifo.maxDebtAgeDays >= 69, 'Max debt age must be >= 69 days');
  });

  it('4. Whole-Store Debt Aging Radar: Zero-Drift Invariant across all customers', async () => {
    const report = await FifoEngine.computeStoreDebtAgingReport(db);

    assert.ok(report.customersCount > 0, 'Store must have active customers');
    assert.ok(report.totalReceivables >= 0, 'Total receivables must be non-negative');

    const bucketSum = Math.round((report.bucketCurrent + report.bucketWarning + report.bucketDelinquent) * 1000) / 1000;
    assert.equal(
      bucketSum,
      report.totalReceivables,
      `Strict Invariant: bucketCurrent (${report.bucketCurrent}) + bucketWarning (${report.bucketWarning}) + bucketDelinquent (${report.bucketDelinquent}) must equal totalReceivables (${report.totalReceivables})`
    );
  });
});
