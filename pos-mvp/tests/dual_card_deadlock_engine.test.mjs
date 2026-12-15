import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { db } from '../db.js';
import { DeadlockResolver } from '../services/deadlockResolver.js';

const API_BASE = (process.env.AUDIT_BASE_URL || 'http://localhost:3000').replace(/\/$/, '');

describe('Engine 7: Dual-Card Mess Room Deadlock & Collision Resolver Test Suite', () => {
  const testMessId = `mess_deadlock_${Date.now()}`;
  const memberAId = `cust_a_${Date.now()}`;
  const memberBId = `cust_b_${Date.now()}`;
  const memberCId = `cust_c_${Date.now()}`;

  before(async () => {
    // Seed test Mess Group
    await db.execute({
      sql: `INSERT INTO MessGroup (id, group_name, tenantId) VALUES (?, 'Deadlock Test Room 888', 'tenant_askar_01')`,
      args: [testMessId]
    });

    // Seed 3 members with intentional ID order inverted
    const members = [
      { id: memberCId, name: 'Charlie Roommate', balance: 0.000, limit: 30.000 },
      { id: memberAId, name: 'Alice Roommate', balance: 0.000, limit: 30.000 },
      { id: memberBId, name: 'Bob Roommate', balance: 0.000, limit: 30.000 }
    ];

    for (const m of members) {
      await db.execute({
        sql: `INSERT INTO Customer (id, name, phone, tenantId, is_active, credit_limit, balance, mess_id)
              VALUES (?, ?, '+97391112233', 'tenant_askar_01', 1, ?, ?, ?)`,
        args: [m.id, m.name, m.limit, m.balance, testMessId]
      });

      await db.execute({
        sql: `INSERT INTO MessMember (id, customer_id, mess_id, is_active) VALUES (?, ?, ?, 1)`,
        args: [`mm_${m.id}`, m.id, testMessId]
      });
    }
  });

  after(async () => {
    // Cleanup
    await db.execute({ sql: `DELETE FROM KhataLedger WHERE mess_id = ?`, args: [testMessId] });
    await db.execute({ sql: `DELETE FROM MessMember WHERE mess_id = ?`, args: [testMessId] });
    for (const id of [memberAId, memberBId, memberCId]) {
      await db.execute({ sql: `DELETE FROM Customer WHERE id = ?`, args: [id] });
    }
    await db.execute({ sql: `DELETE FROM MessGroup WHERE id = ?`, args: [testMessId] });
  });

  it('1. Deterministic Linear Sorting: Guarantees Havender deadlock-free lock order', () => {
    const unordered = [
      { id: 'zeta_99', name: 'Zeta' },
      { id: 'alpha_01', name: 'Alpha' },
      { id: 'beta_42', name: 'Beta' }
    ];

    const sorted = DeadlockResolver.sortMembersDeterministically(unordered);
    assert.equal(sorted[0].id, 'alpha_01');
    assert.equal(sorted[1].id, 'beta_42');
    assert.equal(sorted[2].id, 'zeta_99');

    // Immutability check: original array not mutated
    assert.equal(unordered[0].id, 'zeta_99');
  });

  it('2. Exclusive Mess Mutex: Serializes concurrent access and prevents deadlocks', async () => {
    const mutexKey = `test_room_${Date.now()}`;
    const lock1 = await DeadlockResolver.acquireMessMutex(mutexKey, 'Terminal_1', 1000, 2000);
    assert.equal(lock1.acquired, true, 'Terminal 1 must acquire free lock');

    // Terminal 2 attempts to acquire same room lock with short 100ms timeout
    const lock2 = await DeadlockResolver.acquireMessMutex(mutexKey, 'Terminal_2', 100, 2000);
    assert.equal(lock2.acquired, false, 'Terminal 2 must be blocked while Terminal 1 holds lock');
    assert.equal(lock2.heldBy, 'Terminal_1');

    // Terminal 1 releases lock
    lock1.release();

    // Now Terminal 2 can acquire lock cleanly
    const lock3 = await DeadlockResolver.acquireMessMutex(mutexKey, 'Terminal_2', 500, 2000);
    assert.equal(lock3.acquired, true, 'Terminal 2 acquires lock after release');
    lock3.release();
  });

  it('3. Dual-Card Tap Deduplication: Prevents double-charging room on simultaneous taps', async () => {
    const testCart = [
      { id: 'p_rice_5kg', name: 'Basmati Rice 5kg', price: 4.500, qty: 1 },
      { id: 'p_oil_1l', name: 'Sunflower Oil 1L', price: 1.500, qty: 2 }
    ];
    const totalAmount = 7.500; // 4.5 + 3.0 = 7.500 BD split across 3 members = 2.500 BD each

    const checkoutPayload = {
      messId: testMessId,
      cart: testCart,
      totalAmount,
      shopperName: 'Alice Roommate',
      cashierName: 'Cashier Terminal 1'
    };

    // Simulate two roommates simultaneously tapping NFC cards for the exact same cart
    const [res1, res2] = await Promise.all([
      fetch(`${API_BASE}/api/sales/mess-checkout`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(checkoutPayload)
      }),
      fetch(`${API_BASE}/api/sales/mess-checkout`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...checkoutPayload,
          cashierName: 'Sunmi Mobile POS'
        })
      })
    ]);

    const data1 = await res1.json();
    const data2 = await res2.json();

    assert.equal(data1.success, true);
    assert.equal(data2.success, true);

    // One of them was the primary checkout, the other was the deduplicated companion tap
    const identicalInvoice = data1.invoiceNo === data2.invoiceNo;
    assert.ok(identicalInvoice, `Both taps must share the single invoice (${data1.invoiceNo})`);

    const hasDeduplicationNotice = data1.duplicateTapPrevented === true || data2.duplicateTapPrevented === true;
    assert.ok(hasDeduplicationNotice, 'At least one request must be flagged duplicateTapPrevented: true');

    // Strict Database Invariant: Check that KhataLedger has EXACTLY 3 charge entries (1 per member), NOT 6
    const ledgerRows = await db.execute({
      sql: `SELECT customerId, amount FROM KhataLedger WHERE mess_id = ? AND type = 'CHARGE'`,
      args: [testMessId]
    });

    assert.equal(ledgerRows.rows.length, 3, 'Must only have 3 member ledger rows, single billing preserved');
    for (const row of ledgerRows.rows) {
      assert.equal(Number(row.amount), 2.500, 'Each member must be charged exactly 2.500 BD');
    }

    // Check customer balances: exactly 2.500 BD each
    const custRes = await db.execute({
      sql: `SELECT id, balance FROM Customer WHERE id IN (?, ?, ?)`,
      args: [memberAId, memberBId, memberCId]
    });
    for (const c of custRes.rows) {
      assert.equal(Number(c.balance), 2.500, 'Customer balance must be exactly 2.500 BD (no double debt)');
    }
  });

  it('4. Sequential Second Checkout: Can ring up subsequent distinct purchase without collision', async () => {
    // Ring up a distinct second bill of 3.000 BD (1.000 BD each)
    const distinctCart = [
      { id: 'p_milk_1l', name: 'Fresh Milk 1L', price: 1.000, qty: 3 }
    ];
    const totalAmount = 3.000;

    const res = await fetch(`${API_BASE}/api/sales/mess-checkout`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        messId: testMessId,
        cart: distinctCart,
        totalAmount,
        cashierName: 'Cashier Terminal 1'
      })
    });

    const data = await res.json();
    assert.equal(data.success, true);
    assert.equal(data.duplicateTapPrevented, undefined, 'Distinct bill must not be flagged as duplicate tap');

    // Verify member balances updated from 2.500 to 3.500 BD (2.5 + 1.0)
    const custRes = await db.execute({
      sql: `SELECT id, balance FROM Customer WHERE id IN (?, ?, ?)`,
      args: [memberAId, memberBId, memberCId]
    });
    for (const c of custRes.rows) {
      assert.equal(Number(c.balance), 3.500, 'Customer balance must now be 3.500 BD');
    }
  });
});
