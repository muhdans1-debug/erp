import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { db } from '../db.js';

const API_BASE = (process.env.AUDIT_BASE_URL || 'http://localhost:3000').replace(/\/$/, '');
const MANAGER_PIN = process.env.TEST_MANAGER_PIN || '9999';

describe('Engines 3, 4, & 5 Strict Invariants Test Suite', () => {
  const testCustomerId = `cust_test_eng_${Date.now()}`;
  const testMessId = `mess_test_eng_${Date.now()}`;

  before(async () => {
    await db.execute('PRAGMA busy_timeout = 15000;').catch(() => {});
    // Seed test Mess Group
    await db.execute({
      sql: `INSERT INTO MessGroup (id, group_name, tenantId) VALUES (?, 'Test Suite Room 999', 'tenant_askar_01')`,
      args: [testMessId]
    });

    // Seed test Customer with 30 BHD credit limit
    await db.execute({
      sql: `INSERT INTO Customer (id, name, phone, tenantId, is_active, credit_limit, balance, cash_advance_balance, mess_id)
            VALUES (?, 'Mohammed Test Laborer', '+97399887766', 'tenant_askar_01', 1, 30.000, 0.000, 0.000, ?)`,
      args: [testCustomerId, testMessId]
    });

    // Add as mess member
    await db.execute({
      sql: `INSERT INTO MessMember (id, customer_id, mess_id, is_active) VALUES (?, ?, ?, 1)`,
      args: [`mm_${Date.now()}`, testCustomerId, testMessId]
    });
  });

  after(async () => {
    // Clean up
    await db.execute({ sql: `DELETE FROM KhataLedger WHERE customerId = ?`, args: [testCustomerId] });
    await db.execute({ sql: `DELETE FROM MessMember WHERE customer_id = ?`, args: [testCustomerId] });
    await db.execute({ sql: `DELETE FROM Customer WHERE id = ?`, args: [testCustomerId] });
    await db.execute({ sql: `DELETE FROM MessGroup WHERE id = ?`, args: [testMessId] });
  });

  it('Engine 3 (Liquidity-First Salfah): General settlement amortizes cash advance first', async () => {
    // Setup debts:
    // Cash Advance = 10.000 BD
    // Personal Grocery = 5.000 BD
    // Mess Share = 15.000 BD
    const nowIso = new Date().toISOString();
    await db.execute({
      sql: `UPDATE Customer SET cash_advance_balance = 10.000, balance = 20.000 WHERE id = ?`,
      args: [testCustomerId]
    });
    await db.execute({
      sql: `INSERT INTO KhataLedger (id, customerId, amount, type, reference, timestamp, created_at, tenantId, mess_id, subledger_type)
            VALUES (?, ?, 5.000, 'CHARGE', 'Personal Grocery Purchase', ?, ?, 'tenant_askar_01', NULL, 'PERSONAL')`,
      args: [`tx_p_${Date.now()}`, testCustomerId, nowIso, nowIso]
    });
    await db.execute({
      sql: `INSERT INTO KhataLedger (id, customerId, amount, type, reference, timestamp, created_at, tenantId, mess_id, subledger_type)
            VALUES (?, ?, 15.000, 'CHARGE', 'Room 999 Mess Split', ?, ?, 'tenant_askar_01', ?, 'MESS_SHARE')`,
      args: [`tx_m_${Date.now()}`, testCustomerId, nowIso, nowIso, testMessId]
    });

    // Perform partial settlement of 10.000 BD (general payment)
    const res = await fetch(`${API_BASE}/api/customers/${testCustomerId}/settle`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        amount: 10.000,
        paymentMethod: 'CASH',
        reference: 'Test General Payment 10 BD'
      })
    });
    const data = await res.json();
    assert.equal(data.success, true, `Expected success=true (${res.status}): ${JSON.stringify(data)}`);
    assert.equal(data.salfahPaid, 10.000, 'P1: Entire 10.000 BD must go to clear physical cash advance');
    assert.equal(data.cashAdvanceBalance, 0, 'Cash advance balance must be completely wiped to 0');
    assert.equal(data.personalBalance, 5.000, 'Personal debt must remain untouched at 5.000 BD');
    assert.equal(data.messShare, 15.000, 'Mess share debt must remain untouched at 15.000 BD');
    assert.equal(data.newBalance, 20.000, 'Total collectible debt remaining must be 20.000 BD');
  });

  it('Engine 3 (Full Waterfall): Payment covers Salfah, Personal, Mess, and creates Advance Credit', async () => {
    // Reset and setup debts:
    // Cash Advance = 5.000 BD
    // Personal = 5.000 BD
    // Mess = 5.000 BD (Total Debt = 15.000 BD)
    await db.execute({ sql: `DELETE FROM KhataLedger WHERE customerId = ?`, args: [testCustomerId] });
    const nowIso = new Date().toISOString();
    await db.execute({
      sql: `UPDATE Customer SET cash_advance_balance = 5.000, balance = 10.000 WHERE id = ?`,
      args: [testCustomerId]
    });
    await db.execute({
      sql: `INSERT INTO KhataLedger (id, customerId, amount, type, reference, timestamp, created_at, tenantId, mess_id, subledger_type)
            VALUES (?, ?, 5.000, 'CHARGE', 'Personal Grocery Purchase', ?, ?, 'tenant_askar_01', NULL, 'PERSONAL')`,
      args: [`tx_p2_${Date.now()}`, testCustomerId, nowIso, nowIso]
    });
    await db.execute({
      sql: `INSERT INTO KhataLedger (id, customerId, amount, type, reference, timestamp, created_at, tenantId, mess_id, subledger_type)
            VALUES (?, ?, 5.000, 'CHARGE', 'Room 999 Mess Split', ?, ?, 'tenant_askar_01', ?, 'MESS_SHARE')`,
      args: [`tx_m2_${Date.now()}`, testCustomerId, nowIso, nowIso, testMessId]
    });

    // Pay 20.000 BD (5 BD Salfah + 5 BD Personal + 5 BD Mess + 5 BD Advance Credit)
    const res = await fetch(`${API_BASE}/api/customers/${testCustomerId}/settle`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        amount: 20.000,
        paymentMethod: 'CASH',
        reference: 'Test Overshoot Payment 20 BD'
      })
    });
    const data = await res.json();
    assert.equal(data.success, true, `Expected success=true (${res.status}): ${JSON.stringify(data)}`);
    assert.equal(data.salfahPaid, 5.000, `5.000 BD must clear Salfah: ${JSON.stringify(data)}`);
    assert.equal(data.cashAdvanceBalance, 0, 'Salfah must be 0');
    assert.equal(data.personalBalance, 0, 'Personal debt must be 0');
    assert.equal(data.messShare, 0, 'Mess share must be 0');
    assert.equal(data.advanceCredit, 5.000, 'Surplus 5.000 BD must be credited to Advance Credit');
  });

  it('Engine 4 (Advance Credit Quarantine): Mess splits do not auto-consume personal prepaid money', async () => {
    // Clear all ledger entries for clean test
    await db.execute({ sql: `DELETE FROM KhataLedger WHERE customerId = ?`, args: [testCustomerId] });
    await db.execute({ sql: `UPDATE Customer SET cash_advance_balance = 0, balance = 0 WHERE id = ?`, args: [testCustomerId] });

    // Customer prepays 20.000 BD as advance credit (personal)
    const prepayRes = await fetch(`${API_BASE}/api/customers/${testCustomerId}/settle`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        amount: 20.000,
        target: 'PERSONAL',
        paymentMethod: 'BENEFIT_PAY',
        reference: 'Prepaid Personal Store Credit'
      })
    });
    const prepayData = await prepayRes.json();
    assert.equal(prepayData.success, true, `Expected prepay success=true (${prepayRes.status}): ${JSON.stringify(prepayData)}`);
    assert.equal(prepayData.advanceCredit, 20.000, 'Must have 20.000 BD in quarantined Advance Credit');

    // Simulate communal mess charge of 4.500 BD
    const nowIso = new Date().toISOString();
    await db.execute({
      sql: `INSERT INTO KhataLedger (id, customerId, amount, type, reference, timestamp, created_at, tenantId, mess_id, subledger_type)
            VALUES (?, ?, 4.500, 'CHARGE', 'Communal Groceries Room 999', ?, ?, 'tenant_askar_01', ?, 'MESS_SHARE')`,
      args: [`tx_mess_split_${Date.now()}`, testCustomerId, nowIso, nowIso, testMessId]
    });
    await db.execute({
      sql: `UPDATE Customer SET balance = 4.500 WHERE id = ?`,
      args: [testCustomerId]
    });

    // Fetch statement (passing manager PIN header for authorization)
    const stmtRes = await fetch(`${API_BASE}/api/customers/${testCustomerId}/statement`, {
      headers: { 'x-manager-pin': MANAGER_PIN }
    });
    const stmtData = await stmtRes.json();
    assert.equal(stmtData.wallets.advanceCredit, 20.000, 'Personal advance credit must remain quarantined at 20.000 BD');
    const messWallet = stmtData.wallets.messes.find(m => m.id === testMessId);
    assert.equal(messWallet.memberShare, 4.500, 'Mess share must be 4.500 BD liability');

    // Explicitly apply 4.500 BD advance credit to clear mess debt
    const applyRes = await fetch(`${API_BASE}/api/customers/${testCustomerId}/apply-advance-credit`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        messId: testMessId,
        amount: 4.500
      })
    });
    const applyData = await applyRes.json();
    assert.equal(applyData.success, true);
    assert.equal(applyData.transferredAmount, 4.500);

    // Verify after transfer
    const updatedStmt = await (await fetch(`${API_BASE}/api/customers/${testCustomerId}/statement`, {
      headers: { 'x-manager-pin': MANAGER_PIN }
    })).json();
    assert.equal(updatedStmt.wallets.advanceCredit, 15.500, 'Advance credit is now 15.500 BD (20 - 4.5)');
    const updatedMess = updatedStmt.wallets.messes.find(m => m.id === testMessId);
    assert.equal(updatedMess.memberShare, 0.000, 'Mess share is now completely cleared to 0.000 BD');
  });

  it('Engine 5 (Bounded Baqala Kasr): Auto round-off <= 50 fils without manager PIN', async () => {
    // Clear all ledger entries for clean test
    await db.execute({ sql: `DELETE FROM KhataLedger WHERE customerId = ?`, args: [testCustomerId] });
    await db.execute({ sql: `UPDATE Customer SET cash_advance_balance = 0, balance = 0 WHERE id = ?`, args: [testCustomerId] });

    // Customer owes 10.025 BD
    const nowIso = new Date().toISOString();
    await db.execute({
      sql: `INSERT INTO KhataLedger (id, customerId, amount, type, reference, timestamp, created_at, tenantId, mess_id, subledger_type)
            VALUES (?, ?, 10.025, 'CHARGE', 'Grocery Items', ?, ?, 'tenant_askar_01', NULL, 'PERSONAL')`,
      args: [`tx_kasr_${Date.now()}`, testCustomerId, nowIso, nowIso]
    });
    await db.execute({ sql: `UPDATE Customer SET balance = 10.025 WHERE id = ?`, args: [testCustomerId] });

    // Customer hands two BD 5 notes (10.000 BD) and cashier forgives the 25 fils
    const res = await fetch(`${API_BASE}/api/customers/${testCustomerId}/settle`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        amount: 10.000,
        paymentMethod: 'CASH',
        forgiveGoodwill: true
      })
    });
    const data = await res.json();
    assert.equal(data.success, true, `Expected success=true (${res.status}): ${JSON.stringify(data)}`);
    assert.equal(data.goodwillDiscount, 0.025, `25 fils goodwill forgiven: ${JSON.stringify(data)}`);
    assert.equal(data.newBalance, 0.000, 'Customer balance must land at exact 0.000 BD with 0 drift');

    // Verify KhataLedger has GOODWILL entry
    const ledgerCheck = await db.execute({
      sql: `SELECT * FROM KhataLedger WHERE customerId = ? AND subledger_type = 'GOODWILL'`,
      args: [testCustomerId]
    });
    assert.equal(ledgerCheck.rows.length, 1);
    assert.equal(Number(ledgerCheck.rows[0].amount), -0.025);
  });

  it('Engine 5 (Bounded Baqala Kasr): Goodwill > 50 fils requires Manager PIN', async () => {
    // Setup debt of 10.150 BD (150 fils kasr requested)
    const nowIso = new Date().toISOString();
    await db.execute({
      sql: `INSERT INTO KhataLedger (id, customerId, amount, type, reference, timestamp, created_at, tenantId, mess_id, subledger_type)
            VALUES (?, ?, 10.150, 'CHARGE', 'Grocery Items', ?, ?, 'tenant_askar_01', NULL, 'PERSONAL')`,
      args: [`tx_kasr2_${Date.now()}`, testCustomerId, nowIso, nowIso]
    });
    await db.execute({ sql: `UPDATE Customer SET balance = 10.150 WHERE id = ?`, args: [testCustomerId] });

    // Attempt settlement forgiving 150 fils without manager PIN
    const failRes = await fetch(`${API_BASE}/api/customers/${testCustomerId}/settle`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        amount: 10.000,
        paymentMethod: 'CASH',
        forgiveGoodwill: true
      })
    });
    const failText = await failRes.text();
    assert.equal(failRes.status, 403, `Must reject > 50 fils goodwill discount without Manager PIN (got ${failRes.status}: ${failText})`);

    // Now supply Manager PIN
    const okRes = await fetch(`${API_BASE}/api/customers/${testCustomerId}/settle`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-manager-pin': MANAGER_PIN
      },
      body: JSON.stringify({
        amount: 10.000,
        paymentMethod: 'CASH',
        forgiveGoodwill: true
      })
    });
    const okData = await okRes.json();
    assert.equal(okData.success, true, 'Must succeed when authorized by Manager PIN');
    assert.equal(okData.goodwillDiscount, 0.150);
    assert.equal(okData.newBalance, 0.000);
  });
});
